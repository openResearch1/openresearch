import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { glob } from "glob"

import type { RemoteServerConfig } from "../remote-server"

type Entry = { value: string; at: string }

type Config = {
  host: string
  port: number
  username: string
  password?: string
  passphrase?: string
  files: string[]
  agent?: string
  identities: boolean
  methods: string[]
  timeout: number
  interval: number
  count: number
  compress?: boolean
  jumps: string[]
  proxy?: string
  file?: string
}

// Deliberately a strict, single-pass subset, not full OpenSSH emulation. No
// system config, canonicalization, Match exec, certificates, security keys,
// algorithm overrides except compression, known_hosts verification, environment
// expansion, or implicit command execution. Presentation/forwarding options
// (the callers clear forwards) are ignored. TCPKeepAlive retains the client's
// existing transport policy. Other unsupported active directives fail closed.
const ignored = new Set([
  "loglevel",
  "logverbose",
  "syslogfacility",
  "visualhostkey",
  "fingerprinthash",
  "requesttty",
  "escapechar",
  "localforward",
  "remoteforward",
  "dynamicforward",
  "clearallforwardings",
  "exitonforwardfailure",
  "gatewayports",
  "permitremoteopen",
  "forwardagent",
  "forwardx11",
  "forwardx11trusted",
  "forwardx11timeout",
  "xauthlocation",
  "streamlocalbindmask",
  "streamlocalbindunlink",
])

const flags = new Set([
  "compression",
  "tcpkeepalive",
  "identitiesonly",
  "passwordauthentication",
  "pubkeyauthentication",
  "kbdinteractiveauthentication",
])
const strings = new Set(["hostname", "user", "identityfile", "identityagent", "proxyjump", "proxycommand"])
const methods = ["publickey", "keyboard-interactive", "password"]

// Accept only explicit disables compatible with the existing permissive client.
// In particular accept-new is NOT disabled checking: it must reject changed keys.
const legacy: Record<string, RegExp> = {
  addkeystoagent: /^(no|false)$/i,
  stricthostkeychecking: /^(no|off|false)$/i,
  userknownhostsfile: /^(none|nul|\/dev\/null)$/i,
  globalknownhostsfile: /^(none|nul|\/dev\/null)$/i,
}

function fail(at: string, message: string): never {
  throw new Error(`Windows SSH config ${at}: ${message}`)
}

function words(input: string, at: string) {
  const args: string[] = []
  let word = ""
  let quote = ""
  let started = false
  let end = input.length
  for (let i = 0; i < input.length; i++) {
    const char = input[i]
    // Do not interpret ordinary Windows path separators (including UNC \\).
    if (char === "\\" && (input[i + 1] === quote || (!quote && /[\s#"']/.test(input[i + 1] ?? "")))) {
      word += input[++i]
      started = true
      continue
    }
    if (quote) {
      if (char === quote) quote = ""
      else word += char
      continue
    }
    if (char === "#") {
      end = i
      break
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started) args.push(word)
      word = ""
      started = false
      continue
    }
    word += char
    started = true
  }
  if (quote) fail(at, "unterminated quote")
  if (started) args.push(word)
  if (!args.length || args.some((arg) => !arg)) fail(at, "missing or empty argument")
  return { args, raw: input.slice(0, end).trim() }
}

function matches(value: string, patterns: string[], insensitive = false) {
  const list = patterns.map((pattern) => {
    const negative = pattern.startsWith("!")
    const regex = (negative ? pattern.slice(1) : pattern)
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")
    return { negative, match: new RegExp(`^${regex}$`, insensitive ? "i" : "").test(value) }
  })
  return !list.some((item) => item.negative && item.match) && list.some((item) => !item.negative && item.match)
}

function integer(value: string, at: string, min = 0, max = 2_147_483_647) {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) fail(at, `invalid integer: ${value}`)
  return Number(value)
}

function duration(value: string, at: string) {
  if (value.toLowerCase() === "none") return 0
  if (!/^\d+(?:[smhdw]\d+)*[smhdw]?$/i.test(value)) fail(at, `invalid time: ${value}`)
  const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }
  const seconds = Array.from(value.matchAll(/(\d+)([smhdw]?)/gi)).reduce(
    (sum, part) => sum + Number(part[1]) * (units[part[2].toLowerCase()] ?? 1),
    0,
  )
  return integer(String(seconds * 1000), at)
}

/**
 * Resolve connection options for the Windows library backend only. The caller
 * owns agent discovery, key loading, proxy execution and jump recursion.
 * Defaults: 20s handshake timeout, disabled keepalive, 3 missed keepalives.
 * Explicit IdentityFiles remain candidates even if absent; only existing
 * id_rsa/id_ecdsa/id_ed25519 files are discovered by default. Relative identity
 * paths remain relative to cwd, unlike Include paths (relative to ~/.ssh).
 * `file` is the root config, not the Include that supplied ProxyJump. No current
 * RemoteServerConfig field supplies a passphrase; do not infer it from password.
 * `compress` is undefined unless configured; the caller maps true to delayed
 * zlib preference and false to none via ssh2's algorithms.compress option.
 * Accepting disabled known-hosts settings does not implement host verification.
 */
export async function resolve(server: RemoteServerConfig, opts?: { home?: string }): Promise<Config> {
  const home = opts?.home ?? (process.env.OPENCODE_TEST_HOME || os.homedir())
  const local = os.userInfo().username
  const original = server.mode === "direct" ? server.address : server.host_alias
  const cfg: Record<string, Entry | undefined> = {}
  const identities: Entry[] = []
  if (!original || /[\s\0]/.test(original)) fail("server", "invalid host")
  if (server.user !== undefined) {
    if (!server.user || /[\r\n\0]/.test(server.user)) fail("server", "invalid user")
    cfg.user = { value: server.user, at: "server user" }
  }
  if (server.mode === "direct") {
    integer(String(server.port), "server port", 1, 65535)
    cfg.port = { value: String(server.port), at: "server port" }
  }

  function expand(value: string, at: string, host = original, tilde = false) {
    const tokens: Record<string, string> = {
      d: home,
      h: host,
      p: cfg.port?.value ?? "22",
      r: cfg.user?.value ?? local,
      n: original,
      "%": "%",
    }
    if (tilde && value.includes("${")) fail(at, "environment expansion is unsupported")
    if (tilde && value.startsWith("~") && !/^~(?:[/\\]|$)/.test(value)) {
      fail(at, "named-user tilde expansion is unsupported")
    }
    const prefix = tilde && value.startsWith("~")
    const result = (prefix ? value.slice(1) : value).replace(/%(.?)/g, (_, token: string) => {
      if (!Object.hasOwn(tokens, token)) fail(at, `unsupported token %${token}`)
      return tokens[token]
    })
    return prefix ? home + result : result
  }

  function hostname() {
    return cfg.hostname ? expand(cfg.hostname.value, cfg.hostname.at) : original
  }

  const explicit = server.mode === "ssh_config" ? server.ssh_config_path : undefined
  const file = path.resolve(
    explicit === undefined ? path.join(home, ".ssh", "config") : expand(explicit, "-F", original, true),
  )
  let visits = 0

  async function read(file: string, enabled: boolean, stack: string[], at: string, optional = false): Promise<boolean> {
    if (stack.length >= 16) fail(at, "Include depth limit (16) exceeded")
    if (++visits > 256) fail(at, "Include file limit (256) exceeded")
    const real = await fs.realpath(file).catch((err: NodeJS.ErrnoException) => {
      if (optional && err.code === "ENOENT") return
      fail(at, `cannot read ${file}: ${err.message}`)
    })
    if (!real) return false
    if (stack.includes(real)) fail(at, `recursive Include: ${file}`)
    const input = await Bun.file(real)
      .text()
      .catch((err: Error) => fail(at, `cannot read ${file}: ${err.message}`))
    if (input.length > 1_048_576) fail(at, `config file exceeds 1 MiB: ${file}`)
    let active = enabled
    for (const [index, line] of input
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .entries()) {
      if (/^\s*(?:#|$)/.test(line)) continue
      const at = `${file}:${index + 1}`
      if (line.includes("\0")) fail(at, "NUL in config")
      const parts = /^\s*([^\s=]+)(?:\s*=\s*|\s+)?(.*)$/.exec(line)
      if (!parts) fail(at, "invalid directive")
      const name = parts[1].toLowerCase()
      const key = name === "challengeresponseauthentication" ? "kbdinteractiveauthentication" : name
      const parsed = words(parts[2], `${at} (${parts[1]})`)
      const args = parsed.args
      if (key === "host") {
        active = enabled && matches(original, args, true)
        continue
      }
      if (key === "match") {
        const results: boolean[] = []
        for (let i = 0; i < args.length; i++) {
          const pair = args[i].split("=")
          const negative = pair[0].startsWith("!")
          const condition = (negative ? pair[0].slice(1) : pair[0]).toLowerCase()
          if (condition === "all") {
            if (args.length !== 1 || pair.length !== 1) fail(at, "Match all must appear alone")
            results.push(!negative)
            continue
          }
          const values: Record<string, string> = {
            host: hostname(),
            originalhost: original,
            user: cfg.user?.value ?? local,
            localuser: local,
          }
          if (!Object.hasOwn(values, condition)) fail(at, `unsupported Match condition: ${condition} (never executed)`)
          const value = pair.length === 1 ? args[++i] : pair.slice(1).join("=")
          if (!value || value.split(",").some((part) => !part || part === "!"))
            fail(at, `missing Match ${condition} pattern`)
          const match = matches(
            values[condition],
            value.split(","),
            condition === "host" || condition === "originalhost",
          )
          results.push(negative ? !match : match)
        }
        active = enabled && results.every(Boolean)
        continue
      }
      if (key === "include") {
        for (const arg of args) {
          const pattern = expand(arg, at, hostname(), true)
          const files = await glob(pattern, {
            cwd: path.join(home, ".ssh"),
            absolute: true,
            windowsPathsNoEscape: process.platform === "win32",
            noglobstar: true,
            nobrace: true,
            noext: true,
          }).catch((err: Error) => fail(at, `cannot expand Include: ${err.message}`))
          // Includes inherit activation but cannot change the containing scope.
          for (const child of files.sort()) await read(child, active, [...stack, real], at)
        }
        continue
      }
      if (!active || ignored.has(key)) continue
      const location = `${at} (${parts[1]})`
      if (args.length !== 1 && key !== "proxycommand") fail(location, "expected one argument")
      const value = args[0]
      if (flags.has(key)) {
        if (!/^(yes|no|true|false)$/i.test(value)) fail(location, `unsupported boolean: ${value}`)
      } else if (key === "port") integer(value, location, 1, 65535)
      else if (key === "connecttimeout" || key === "serveraliveinterval") duration(value, location)
      else if (key === "serveralivecountmax") integer(value, location)
      else if (key === "preferredauthentications") {
        for (const method of value.split(",")) {
          if (!methods.includes(method)) fail(location, `unsupported authentication method: ${method || "(empty)"}`)
        }
      } else if (!strings.has(key) && !Object.hasOwn(legacy, key)) fail(location, `unsupported directive: ${parts[1]}`)

      const entry = { value: key === "proxycommand" ? parsed.raw : value, at: location }
      if (key === "identityfile") {
        identities.push(entry)
        continue
      }
      if ((key === "proxyjump" || key === "proxycommand") && (cfg.proxyjump || cfg.proxycommand)) continue
      cfg[key] ??= entry
    }
    return true
  }

  const loaded = await read(file, true, [], file, explicit === undefined)
  for (const [key, allowed] of Object.entries(legacy)) {
    const entry = cfg[key]
    if (!entry || allowed.test(entry.value)) continue
    fail(
      entry.at,
      `unsupported directive: ${key} ${entry.value}; ${key === "addkeystoagent" ? "adding keys to agents" : "known_hosts verification"} is not implemented`,
    )
  }
  const host = hostname()
  if (!host || /[\s\0]/.test(host)) fail(cfg.hostname?.at ?? "server", "invalid HostName")
  const paths = identities.length
    ? identities
        .filter((entry) => entry.value.toLowerCase() !== "none")
        .map((entry) => expand(entry.value, entry.at, host, true))
    : (
        await Promise.all(
          ["id_rsa", "id_ecdsa", "id_ed25519"].map(async (name) => {
            const file = path.join(home, ".ssh", name)
            return (await Bun.file(file).exists()) ? file : undefined
          }),
        )
      ).filter((file): file is string => file !== undefined)
  const agent = cfg.identityagent && expand(cfg.identityagent.value, cfg.identityagent.at, host, true)
  if (agent?.startsWith("$") || agent === "SSH_AUTH_SOCK") {
    fail(cfg.identityagent!.at, "environment-based IdentityAgent is unsupported; use a path, pageant, or none")
  }
  const jumps =
    !cfg.proxyjump || cfg.proxyjump.value.toLowerCase() === "none"
      ? []
      : expand(cfg.proxyjump.value, cfg.proxyjump.at, host).split(",")
  for (const jump of jumps) {
    const match = /^(?:[^@\s/:]+@)?(?:\[[^\]\s]+\]|[^@\s/:\[\]]+)(?::(\d+))?$/.exec(jump)
    if (!match || jump.toLowerCase() === "none") fail(cfg.proxyjump!.at, `invalid ProxyJump target: ${jump}`)
    if (match[1]) integer(match[1], cfg.proxyjump!.at, 1, 65535)
  }
  const enabled = (key: string) => !/^(no|false)$/i.test(cfg[key]?.value ?? "yes")
  const preferred = cfg.preferredauthentications?.value.split(",") ?? methods
  const authentication: Record<string, string> = {
    publickey: "pubkeyauthentication",
    password: "passwordauthentication",
    "keyboard-interactive": "kbdinteractiveauthentication",
  }
  return {
    host,
    port: Number(cfg.port?.value ?? 22),
    username: cfg.user?.value ?? local,
    password: server.password,
    passphrase: undefined,
    files: [...new Set(paths)],
    agent: agent && /^(none|pageant)$/i.test(agent) ? agent.toLowerCase() : agent,
    identities: /^(yes|true)$/i.test(cfg.identitiesonly?.value ?? "no"),
    methods: [...new Set(preferred)].filter((method) => enabled(authentication[method])),
    timeout: cfg.connecttimeout ? duration(cfg.connecttimeout.value, cfg.connecttimeout.at) : 20_000,
    interval: cfg.serveraliveinterval ? duration(cfg.serveraliveinterval.value, cfg.serveraliveinterval.at) : 0,
    count: Number(cfg.serveralivecountmax?.value ?? 3),
    compress: cfg.compression ? enabled("compression") : undefined,
    jumps,
    proxy:
      cfg.proxycommand && cfg.proxycommand.value.toLowerCase() !== "none"
        ? expand(cfg.proxycommand.value, cfg.proxycommand.at, host)
        : undefined,
    file: loaded ? file : undefined,
  }
}
