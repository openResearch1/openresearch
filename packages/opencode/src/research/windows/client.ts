import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import { createConnection, Socket } from "node:net"
import { Duplex } from "node:stream"

import { Client, OpenSSHAgent, PageantAgent, utils, type AnyAuthMethod, type ClientChannel } from "ssh2"

import { which } from "../../util/which"
import type { RemoteServerConfig } from "../remote-server"
import { resolve } from "./config"

type Options = { signal?: AbortSignal; timeout?: number; home?: string; interval?: number; count?: number }

// ProxyCommand is user-owned configuration, not a remote command. Do not pass
// expanded host/user values through an implicit local shell. Explicit shells
// (e.g. powershell.exe -Command ...) remain available when needed.
export function argumentsForProxy(command: string) {
  const args: string[] = []
  let value = ""
  let quote = ""
  let started = false
  for (let i = 0; i < command.length; i++) {
    const char = command[i]
    if (char === "\0" || char === "\n" || char === "\r") throw new Error("Invalid ProxyCommand")
    if (char === "\\" && command[i + 1] === quote && quote) {
      value += command[++i]
      continue
    }
    if (quote) {
      if (char === quote) quote = ""
      else value += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started) args.push(value)
      started = false
      value = ""
      continue
    }
    if (/[|&;<>`]/.test(char)) throw new Error("ProxyCommand shell operators require an explicit shell executable")
    started = true
    value += char
  }
  if (quote) throw new Error("Unterminated ProxyCommand quote")
  if (started) args.push(value)
  if (!args[0]) throw new Error("Empty ProxyCommand")
  return args
}

function agent(path: string, signal: AbortSignal) {
  if (path === "pageant" && process.platform !== "win32") {
    throw new Error("Pageant is unavailable on this platform; use an OpenSSH agent instead")
  }
  const source = path === "pageant" ? new PageantAgent(path) : new OpenSSHAgent(path)
  const stream = source.getStream.bind(source)
  // ssh2's agent API has no cancellation. Own the socket from creation, including
  // connection and signing, so an unresponsive agent cannot outlive its caller.
  source.getStream = (done) => {
    if (signal.aborted) return done(signal.reason)
    let socket: Duplex | undefined = path === "pageant" ? undefined : new Socket()
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
    }
    const fail = (err: Error) => {
      cleanup()
      socket?.destroy(err)
      if (settled) return
      settled = true
      done(err)
    }
    const abort = () => fail(signal.reason)
    const timer = setTimeout(() => fail(new Error("SSH agent did not respond")), 3000)
    signal.addEventListener("abort", abort, { once: true })
    const ready = (err?: Error | null, channel?: Duplex) => {
      if (err || !channel) return fail(err ?? new Error("SSH agent unavailable"))
      if (settled) return channel.destroy()
      socket = channel
      if (!(channel instanceof Socket)) {
        channel.on("error", fail)
        channel.once("close", cleanup)
      }
      settled = true
      done(null, channel)
    }
    if (socket instanceof Socket) {
      socket.on("error", fail)
      socket.once("close", cleanup)
      socket.once("connect", () => ready(null, socket))
      socket.connect(path)
      return
    }
    stream(ready)
  }
  return source
}

async function authentication(cfg: Awaited<ReturnType<typeof resolve>>, signal: AbortSignal) {
  signal.throwIfAborted()
  const keys = await Promise.all(
    (cfg.methods.includes("publickey") ? cfg.files : []).map(async (file) => {
      const data = await fs.readFile(file, { signal }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return
        throw new Error(`Cannot read SSH identity: ${file}`, { cause: err })
      })
      if (!data) return
      const parsed = utils.parseKey(data, cfg.passphrase)
      if (parsed instanceof Error) {
        // An encrypted identity can still select its unlocked agent key.
        const publickey = await fs.readFile(`${file}.pub`, { signal }).catch((err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return
          throw new Error(`Cannot read SSH public identity: ${file}.pub`, { cause: err })
        })
        const key = publickey && utils.parseKey(publickey)
        return { file, error: parsed, key: key && !(key instanceof Error) ? key : undefined }
      }
      return { file, key: Array.isArray(parsed) ? parsed[0] : parsed }
    }),
  )
  signal.throwIfAborted()
  const candidates =
    !cfg.methods.includes("publickey") || cfg.agent === "none"
      ? []
      : cfg.agent
        ? [cfg.agent]
        : [
            process.env.SSH_AUTH_SOCK,
            ...(process.platform === "win32" ? ["\\\\.\\pipe\\openssh-ssh-agent"] : []),
          ].filter((value): value is string => Boolean(value))
  const identities: AnyAuthMethod[] = []
  let failure: Error | undefined
  for (const path of candidates) {
    signal.throwIfAborted()
    const found = await new Promise<AnyAuthMethod[]>((resolve, reject) => {
      const source = agent(path, signal)
      source.getIdentities((err, list) => {
        if (err) return reject(new Error(`SSH agent unavailable: ${err.message}`))
        const allowed = (list ?? [])
          .flatMap((entry) => {
            const value = "pubKey" in entry ? entry.pubKey : entry
            const key = utils.parseKey("pubKey" in value ? value.pubKey : value)
            return key instanceof Error ? [] : [key]
          })
          .filter(
            (key) => !cfg.identities || keys.some((entry) => entry?.key?.getPublicSSH().equals(key.getPublicSSH())),
          )
        // Restrict even the agent's key enumeration under IdentitiesOnly.
        source.getIdentities = (done) => done(null, allowed)
        resolve(allowed.length ? [{ type: "agent", username: cfg.username, agent: source }] : [])
      })
    }).catch((err: Error) => {
      signal.throwIfAborted()
      if (cfg.agent) failure = err
      return []
    })
    identities.push(...found)
    if (found.length) break
  }
  signal.throwIfAborted()
  const methods: AnyAuthMethod[] = cfg.methods.flatMap((method): AnyAuthMethod[] => {
    if (method === "publickey") {
      return [
        ...keys.flatMap((entry): AnyAuthMethod[] =>
          entry?.key?.isPrivateKey() ? [{ type: "publickey", username: cfg.username, key: entry.key }] : [],
        ),
        ...identities,
      ]
    }
    if (method === "password" && cfg.password !== undefined) {
      return [{ type: "password", username: cfg.username, password: cfg.password }]
    }
    if (method === "keyboard-interactive" && cfg.password !== undefined) {
      return [
        {
          type: "keyboard-interactive",
          username: cfg.username,
          prompt(_name, _instructions, _language, prompts, finish) {
            // Never reuse a login password as a one-time code or arbitrary challenge.
            if (prompts.length === 1 && !prompts[0].echo && /^\s*password\s*:\s*$/i.test(prompts[0].prompt)) {
              finish([cfg.password!])
              return
            }
            finish(prompts.map(() => ""))
          },
        },
      ]
    }
    return []
  })
  if (!methods.length) {
    if (keys.some((entry) => entry?.error)) {
      throw new Error(
        "SSH identity is encrypted or unsupported; unlock it in an OpenSSH agent or configure a password",
        {
          cause: failure,
        },
      )
    }
    if (failure) throw failure
    throw new Error("No usable SSH credentials: configure a password, IdentityFile, or OpenSSH agent")
  }
  return methods
}

export async function connect(server: RemoteServerConfig, opts: Options = {}) {
  opts.signal?.throwIfAborted()
  const started = Date.now()
  let deadline = started + (opts.timeout ?? 20_000)
  const controller = new AbortController()
  const resources: (() => void)[] = []
  const close = (reason = new Error("SSH connection closed")) => {
    if (controller.signal.aborted) return
    controller.abort(reason)
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", abort)
    for (const stop of resources.splice(0).reverse()) stop()
  }
  const abort = () => close(opts.signal?.reason)
  opts.signal?.addEventListener("abort", abort, { once: true })
  // Bound initial config resolution, then replace the fallback with the root's
  // configured deadline. An explicit zero disables only the config deadline.
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => close(new Error("SSH connection timed out")),
    opts.timeout ?? 20_000,
  )
  const pending = Promise.withResolvers<never>()
  controller.signal.addEventListener("abort", () => pending.reject(controller.signal.reason), { once: true })

  async function open(
    cfg: Awaited<ReturnType<typeof resolve>>,
    previous?: Client,
    ancestors: string[] = [],
  ): Promise<Client> {
    controller.signal.throwIfAborted()
    const id = `${cfg.username}@${cfg.host}:${cfg.port}`
    if (ancestors.includes(id) || ancestors.length >= 16)
      throw new Error("ProxyJump cycle or maximum hop count exceeded")
    let route = [...ancestors, id]
    if (!previous && cfg.jumps.length) {
      for (const jump of cfg.jumps) {
        const parts = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(jump)!
        const target = await resolve(
          {
            mode: "ssh_config",
            host_alias: parts[2].replace(/^\[|\]$/g, ""),
            ssh_config_path: cfg.file,
            ...(parts[1] ? { user: parts[1] } : {}),
          },
          { home: opts.home },
        )
        controller.signal.throwIfAborted()
        if (parts[3]) target.port = Number(parts[3])
        previous = await open(target, previous, route)
        route = [...route, `${target.username}@${target.host}:${target.port}`]
      }
    }
    // Each transport gets its own ConnectTimeout, but never a fresh operation
    // budget. Include forwarding, proxy startup, and credential reads in it.
    const expires = Math.min(deadline, cfg.timeout > 0 ? Date.now() + cfg.timeout : Infinity)
    if (expires <= Date.now()) throw new Error("SSH connection timed out")
    const timer = Number.isFinite(expires)
      ? setTimeout(() => close(new Error("SSH connection timed out")), expires - Date.now())
      : undefined
    resources.push(() => clearTimeout(timer))
    let socket: Duplex | undefined = previous ? await forward(previous, cfg.host, cfg.port) : undefined
    if (!socket && cfg.proxy) {
      const args = argumentsForProxy(cfg.proxy)
      const executable = which(args[0])
      if (!executable) throw new Error(`ProxyCommand executable not found: ${args[0]}`)
      const child = spawn(executable, args.slice(1), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
      const stream = Duplex.from({ readable: child.stdout, writable: child.stdin })
      child.stderr.on("error", () => close(new Error("ProxyCommand stderr failed"))).resume()
      child.on("error", (err: NodeJS.ErrnoException) =>
        close(new Error(`ProxyCommand could not start: ${err.code ?? "unknown error"}`)),
      )
      child.once("close", (code) => {
        if (!controller.signal.aborted) close(new Error(`ProxyCommand exited with code ${code ?? "unknown"}`))
      })
      stream.on("error", close)
      stream.once("end", () => close(new Error("ProxyCommand transport closed")))
      resources.push(() => {
        stream.destroy()
        child.kill("SIGKILL")
      })
      socket = stream
    }
    const auth = await authentication(cfg, controller.signal)
    controller.signal.throwIfAborted()
    if (!socket) {
      socket = createConnection({ host: cfg.host, port: cfg.port })
      socket.on("error", close)
      const transport = socket
      resources.push(() => transport.destroy())
    }
    const client = new Client()
    resources.push(() => client.destroy())
    client.on("error", () => {}) // Consumers attach operation errors; keep late teardown errors handled.
    client.once("close", () => close())
    return new Promise<Client>((resolve, reject) => {
      const fail = (err: Error) => {
        cleanup()
        reject(err)
      }
      const stop = () => fail(controller.signal.reason)
      const cleanup = () => {
        clearTimeout(timer)
        controller.signal.removeEventListener("abort", stop)
        client.removeListener("error", fail)
      }
      controller.signal.addEventListener("abort", stop, { once: true })
      client.once("error", fail)
      client.once("ready", () => {
        cleanup()
        resolve(client)
      })
      client.connect({
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        sock: socket,
        authHandler: auth,
        readyTimeout: Number.isFinite(expires) ? Math.max(1, expires - Date.now()) : 0,
        keepaliveInterval: opts.interval ?? cfg.interval,
        keepaliveCountMax: opts.count ?? cfg.count,
        algorithms:
          cfg.compress === undefined ? undefined : { compress: cfg.compress ? ["zlib@openssh.com", "none"] : ["none"] },
        // Preserve the application's existing host-key policy; never pass shell
        // options or arbitrary credentials through external processes here.
        hostVerifier: () => true,
      })
    })
  }
  function forward(client: Client, host: string, port: number) {
    controller.signal.throwIfAborted()
    return new Promise<ClientChannel>((resolve, reject) => {
      client.forwardOut("127.0.0.1", 0, host, port, (err, channel) => {
        if (err) return reject(err)
        channel.on("error", close)
        channel.stderr.on("error", close)
        if (controller.signal.aborted) {
          channel.destroy()
          return reject(controller.signal.reason)
        }
        resources.push(() => channel.destroy())
        resolve(channel)
      })
    })
  }
  try {
    const client = await Promise.race([
      resolve(server, { home: opts.home }).then((cfg) => {
        controller.signal.throwIfAborted()
        if (opts.timeout === undefined) {
          deadline = cfg.timeout > 0 ? started + cfg.timeout : Infinity
          clearTimeout(timer)
          timer = Number.isFinite(deadline)
            ? setTimeout(() => close(new Error("SSH connection timed out")), Math.max(0, deadline - Date.now()))
            : undefined
        }
        return open(cfg)
      }),
      pending.promise,
    ])
    return { client, close }
  } catch (err) {
    close()
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export async function exec(
  server: RemoteServerConfig,
  command: string,
  opts: Options & {
    stdin?: string
    onData?: (chunk: string) => void
  } = {},
) {
  const controller = new AbortController()
  const abort = () => controller.abort(opts.signal?.reason ?? new Error("SSH command aborted"))
  opts.signal?.addEventListener("abort", abort, { once: true })
  if (opts.signal?.aborted) abort()
  const timer = setTimeout(() => controller.abort(new Error("SSH command timed out")), opts.timeout ?? 120_000)
  let connection: Awaited<ReturnType<typeof connect>> | undefined
  try {
    connection = await connect(server, { ...opts, signal: controller.signal })
    const client = connection.client
    return await new Promise<{ ok: boolean; code: number; output: string; truncated?: boolean }>((resolve, reject) => {
      let output = ""
      let truncated = false
      let settled = false
      const failed = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const closed = () => failed(new Error("SSH connection lost; command outcome is unknown (not retried)"))
      const stop = () => failed(controller.signal.reason)
      const cleanup = () => {
        controller.signal.removeEventListener("abort", stop)
        client.removeListener("error", failed)
        client.removeListener("close", closed)
      }
      controller.signal.addEventListener("abort", stop, { once: true })
      client.once("error", failed)
      client.once("close", closed)
      if (controller.signal.aborted) return stop()
      client.exec(command, (err, channel) => {
        if (err) return failed(err)
        channel.on("error", failed)
        channel.stderr.on("error", failed)
        if (settled) return channel.destroy()
        const append = (chunk: string) => {
          if (settled) return
          truncated ||= output.length + chunk.length > 4 * 1024 * 1024
          output = (output + chunk).slice(-4 * 1024 * 1024)
          try {
            opts.onData?.(chunk)
          } catch (err) {
            failed(err instanceof Error ? err : new Error("SSH output callback failed", { cause: err }))
          }
        }
        channel.setEncoding("utf8")
        channel.stderr.setEncoding("utf8")
        channel.on("data", append)
        channel.stderr.on("data", append)
        channel.once("close", (code?: number | null) => {
          if (settled) return
          settled = true
          cleanup()
          resolve({ ok: code === 0, code: code ?? 1, output, ...(truncated ? { truncated: true } : {}) })
        })
        if (opts.stdin !== undefined) channel.end(opts.stdin)
        else channel.end()
      })
    })
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", abort)
    connection?.close()
  }
}
