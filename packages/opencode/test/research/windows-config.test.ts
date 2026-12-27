import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { describe, expect, test } from "bun:test"

import { resolve } from "../../src/research/windows/config"
import { tmpdir } from "../fixture/fixture"

describe("research.windows.config", () => {
  test("direct defaults discover existing ordinary keys without a config or network", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".ssh", "id_ed25519"), "key content is not parsed here")
    await Bun.write(path.join(tmp.path, ".ssh", "id_rsa"), "rsa")
    expect(
      await resolve(
        { mode: "direct", address: "box", port: 2222, user: "alice", password: "secret" },
        { home: tmp.path },
      ),
    ).toEqual({
      host: "box",
      port: 2222,
      username: "alice",
      password: "secret",
      passphrase: undefined,
      files: [path.join(tmp.path, ".ssh", "id_rsa"), path.join(tmp.path, ".ssh", "id_ed25519")],
      agent: undefined,
      identities: false,
      methods: ["publickey", "keyboard-interactive", "password"],
      timeout: 20_000,
      interval: 0,
      count: 3,
      compress: undefined,
      jumps: [],
      proxy: undefined,
      file: undefined,
    })
  })

  test("OPENCODE_TEST_HOME isolates default resolution, while opts.home takes precedence", async () => {
    await using tmp = await tmpdir()
    await using other = await tmpdir()
    const home = process.env.OPENCODE_TEST_HOME
    await Bun.write(path.join(tmp.path, ".ssh", "config"), "Include included\n")
    await Bun.write(path.join(tmp.path, ".ssh", "included"), "Compression yes\n")
    await Bun.write(path.join(tmp.path, ".ssh", "id_ed25519"), "default key")
    process.env.OPENCODE_TEST_HOME = tmp.path
    try {
      expect(await resolve({ mode: "direct", address: "box", port: 2222, user: "alice" })).toMatchObject({
        file: path.join(tmp.path, ".ssh", "config"),
        files: [path.join(tmp.path, ".ssh", "id_ed25519")],
        compress: true,
      })
      expect(await resolve({ mode: "ssh_config", host_alias: "box", ssh_config_path: "~/.ssh/config" })).toMatchObject({
        file: path.join(tmp.path, ".ssh", "config"),
        files: [path.join(tmp.path, ".ssh", "id_ed25519")],
      })
      expect(
        await resolve({ mode: "direct", address: "box", port: 22, user: "alice" }, { home: other.path }),
      ).toMatchObject({
        file: undefined,
        files: [],
        compress: undefined,
      })
    } finally {
      if (home === undefined) delete process.env.OPENCODE_TEST_HOME
      else process.env.OPENCODE_TEST_HOME = home
    }
  })

  test("an absent default is tolerated for aliases, but an explicit -F must exist", async () => {
    await using tmp = await tmpdir()
    expect(await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).toMatchObject({
      host: "box",
      port: 22,
      username: os.userInfo().username,
      files: [],
      file: undefined,
    })
    await expect(
      resolve({ mode: "ssh_config", host_alias: "box", ssh_config_path: "~/.ssh/config" }, { home: tmp.path }),
    ).rejects.toThrow("cannot read")
  })

  test("direct connection credentials override default config while honoring key and transport options", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, ".ssh", "config")
    await Bun.write(
      file,
      `Host box
  HostName real.example
  User config-user
  Port 2200
  IdentityFile ~/.ssh/%n-%h-%p-%r-%%
  IdentitiesOnly yes
  IdentityAgent none
  ConnectTimeout 1m30s
  ServerAliveInterval 5
  ServerAliveCountMax 7
`,
    )
    expect(
      await resolve({ mode: "direct", address: "box", port: 2222, user: "explicit", password: "" }, { home: tmp.path }),
    ).toMatchObject({
      host: "real.example",
      port: 2222,
      username: "explicit",
      password: "",
      passphrase: undefined,
      files: [tmp.path + "/.ssh/box-real.example-2222-explicit-%"],
      agent: "none",
      identities: true,
      timeout: 90_000,
      interval: 5000,
      count: 7,
      file,
    })
  })

  test("case-insensitive Host wildcards and negation, first values, and additive identities", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      `Host * !box
  User wrong
Host B?X !excluded
  User first
  Port 2201
  IdentityFile first
Host *
  User second
  Port 2202
  IdentityFile second
  IdentityFile first
Host !other
  IdentityFile negative-only
`,
    )
    expect(await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).toMatchObject({
      username: "first",
      port: 2201,
      files: ["first", "second"],
    })
  })

  test("Includes are lexical, relative to ~/.ssh even under -F, and inherit and restore activation", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "elsewhere", "config")
    await Bun.write(
      file,
      `Host box
  Include conf/*.conf
  IdentityFile after
Host other
  Include inactive
Host *
  IdentityFile final
`,
    )
    await Bun.write(path.join(tmp.path, ".ssh", "conf", "20.conf"), "IdentityFile second\nUser later\n")
    await Bun.write(
      path.join(tmp.path, ".ssh", "conf", "10.conf"),
      `User first
IdentityFile first
Include nested
Match host nowhere
  IdentityFile wrong
`,
    )
    await Bun.write(path.join(tmp.path, ".ssh", "nested"), "IdentityFile nested\nHost other\nIdentityFile wrong\n")
    await Bun.write(path.join(tmp.path, ".ssh", "inactive"), "Host *\nIdentityFile wrong\nUser wrong\n")
    expect(
      await resolve({ mode: "ssh_config", host_alias: "box", ssh_config_path: file }, { home: tmp.path }),
    ).toMatchObject({
      username: "first",
      files: ["first", "nested", "second", "after", "final"],
      file,
    })
  })

  test("Include patterns preserve argument order, expand tokens, and tolerate no matches", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      `Host box
User alice
Include "%d/.ssh/%n %r" missing-* last
`,
    )
    await Bun.write(path.join(tmp.path, ".ssh", "box alice"), "IdentityFile first\n")
    await Bun.write(path.join(tmp.path, ".ssh", "last"), "IdentityFile last\n")
    expect((await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).files).toEqual([
      "first",
      "last",
    ])
  })

  test.skipIf(!Bun.which("ssh"))(
    "Include activation agrees with isolated ssh -G, including outer Host and Match blocks",
    async () => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "config")
      const dir = tmp.path.replaceAll("\\", "/")
      await Bun.write(
        file,
        `Include "${dir}/global/*"
IdentityFile outside-global
Host box
  User alice
  Include "${dir}/active"
  IdentityFile outside-host
Host other
  Include "${dir}/inactive"
  IdentityFile outside-inactive
Match originalhost box
  Include "${dir}/matched"
  IdentityFile outside-match
Host *
  IdentityFile final
`,
      )
      await Bun.write(path.join(tmp.path, "global", "10.conf"), "Host other\nIdentityFile global-other\n")
      await Bun.write(path.join(tmp.path, "global", "20.conf"), "IdentityFile global-second\n")
      await Bun.write(
        path.join(tmp.path, "active"),
        `IdentityFile active
Include "${dir}/nested"
Host other
  IdentityFile active-other
`,
      )
      await Bun.write(
        path.join(tmp.path, "nested"),
        "IdentityFile nested\nMatch host nowhere\nIdentityFile nested-wrong\n",
      )
      await Bun.write(
        path.join(tmp.path, "inactive"),
        "Host *\nIdentityFile inactive-wildcard\nMatch all\nIdentityFile inactive-all\n",
      )
      await Bun.write(
        path.join(tmp.path, "matched"),
        "IdentityFile matched\nMatch host nowhere\nIdentityFile matched-wrong\n",
      )
      for (const host of ["box", "other", "outside"]) {
        // -G never connects; -F excludes both real user and system config. All
        // includes are absolute fixture paths; no exec/canonicalization is used.
        const child = Bun.spawn([Bun.which("ssh")!, "-G", "-T", "-F", file, "-o", "CanonicalizeHostname=no", host], {
          cwd: tmp.path,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        })
        const [output, error, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        expect(error).toBe("")
        expect(code).toBe(0)
        const values = output
          .trim()
          .split(/\r?\n/)
          .map((line) => {
            const index = line.indexOf(" ")
            return [line.slice(0, index), line.slice(index + 1)]
          })
        const cfg = await resolve({ mode: "ssh_config", host_alias: host, ssh_config_path: file }, { home: tmp.path })
        expect(cfg.files).toEqual(values.filter(([key]) => key === "identityfile").map(([, value]) => value))
        expect(values).toContainEqual(["user", cfg.username])
        expect(values).toContainEqual(["hostname", cfg.host])
      }
    },
  )

  test("Match supports host/originalhost/user/localuser/all and negated criteria", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      `Host box
HostName REAL.example
User alice
Match host *.example,!wrong.example originalhost=box user alice localuser "${os.userInfo().username}"
  IdentityFile matched
Match !user bob host real.example
  IdentityFile negated
Match user ALICE
  IdentityFile wrong
Match originalhost real.example
  IdentityFile wrong
Match all
  IdentityFile all
`,
    )
    expect((await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).files).toEqual([
      "matched",
      "negated",
      "all",
    ])
    expect((await resolve({ mode: "ssh_config", host_alias: "box", user: "bob" }, { home: tmp.path })).files).toEqual([
      "all",
    ])
  })

  test("quoted paths, equals, comments, CRLF and Windows separators survive parsing", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      String.raw`Host=box
  HostName = "real.example" # trailing comment
  IdentityFile "C:\Users\Alice Smith\.ssh\id#one"
  IdentityFile '\\server\share\id_two'
  IdentityFile "~\.ssh\id_three"
  IdentityAgent \\.\pipe\openssh-ssh-agent
  ProxyCommand "C:\Program Files\proxy.exe" --target="%h:%p" '%r' "#literal" %% # comment
`.replaceAll("\n", "\r\n"),
    )
    expect(await resolve({ mode: "ssh_config", host_alias: "box", user: "alice" }, { home: tmp.path })).toMatchObject({
      host: "real.example",
      files: [
        String.raw`C:\Users\Alice Smith\.ssh\id#one`,
        String.raw`\\server\share\id_two`,
        tmp.path + String.raw`\.ssh\id_three`,
      ],
      agent: String.raw`\\.\pipe\openssh-ssh-agent`,
      proxy: String.raw`"C:\Program Files\proxy.exe" --target="real.example:22" 'alice' "#literal" %`,
    })
  })

  test("authentication ordering, disabling flags and aliases use SSH method names", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".ssh", "id_ed25519"), "must not be discovered with IdentityFile none")
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      `PreferredAuthentications password,keyboard-interactive,publickey,password
PasswordAuthentication no
ChallengeResponseAuthentication false
KbdInteractiveAuthentication yes
PubkeyAuthentication true
IdentityAgent Pageant
IdentityFile none
`,
    )
    expect(
      await resolve({ mode: "ssh_config", host_alias: "box", password: "secret" }, { home: tmp.path }),
    ).toMatchObject({
      methods: ["publickey"],
      password: "secret",
      agent: "pageant",
      files: [],
    })
  })

  test("all authentication can be disabled without inventing a fallback", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      "PubkeyAuthentication no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n",
    )
    expect((await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).methods).toEqual([])
  })

  test.each(["yes", "no"])("Compression %s is returned with first-value-wins semantics", async (value) => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      `Host box
Compression ${value}
Host *
Compression ${value === "yes" ? "no" : "yes"}
`,
    )
    expect((await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).compress).toBe(
      value === "yes",
    )
  })

  test.each([
    ["no", "/dev/null"],
    ["off", "NUL"],
    ["false", "none"],
  ])("explicit legacy host-check disables remain usable: %s, %s", async (checking, file) => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      `Host box
StrictHostKeyChecking ${checking}
UserKnownHostsFile ${file}
GlobalKnownHostsFile ${file}
AddKeysToAgent no
TCPKeepAlive yes
Compression yes
Host *
StrictHostKeyChecking yes
UserKnownHostsFile ~/.ssh/known_hosts
GlobalKnownHostsFile system_known_hosts
AddKeysToAgent yes
`,
    )
    expect(await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).toMatchObject({
      host: "box",
      compress: true,
    })
  })

  test.each(["yes", "no"])("TCPKeepAlive %s retains the existing client transport policy", async (value) => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".ssh", "config"), `TCPKeepAlive ${value}\nServerAliveInterval 7\n`)
    expect(await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).toMatchObject({
      interval: 7000,
    })
  })

  test.each([
    ["StrictHostKeyChecking accept-new", "known_hosts verification"],
    ["StrictHostKeyChecking yes", "known_hosts verification"],
    ["StrictHostKeyChecking ask", "known_hosts verification"],
    ["StrictHostKeyChecking true", "known_hosts verification"],
    ["UserKnownHostsFile ~/.ssh/known_hosts", "known_hosts verification"],
    ["GlobalKnownHostsFile trusted", "known_hosts verification"],
    ["AddKeysToAgent yes", "adding keys to agents"],
    ["AddKeysToAgent ask", "adding keys to agents"],
    ["AddKeysToAgent confirm", "adding keys to agents"],
  ])("effective trust/agent requirements are never silently weakened: %s", async (line, message) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, ".ssh", "config")
    await Bun.write(
      file,
      `Host box
${line}
Host *
StrictHostKeyChecking no
UserKnownHostsFile /dev/null
GlobalKnownHostsFile NUL
AddKeysToAgent no
`,
    )
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(message)
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(`${file}:2`)
  })

  test.each([
    ["ProxyJump alice@bastion:2222,[::1]:2200\nProxyCommand ignored", ["alice@bastion:2222", "[::1]:2200"], undefined],
    ["ProxyCommand nc %h %p\nProxyJump ignored", [], "nc box 22"],
    ["ProxyJump none\nProxyCommand ignored", [], undefined],
    ["ProxyCommand none\nProxyJump ignored", [], undefined],
  ])("first proxy directive wins: %s", async (config, jumps, proxy) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, ".ssh", "config")
    await Bun.write(file, config)
    expect(await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).toMatchObject({
      jumps,
      proxy,
      file,
    })
  })

  test("tokens use final host/user/port, but expansions are not recursive", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      `IdentityFile %d/%h-%n-%r-%p-%%h
IdentityAgent ~/.ssh/%r.agent
ProxyJump %r@jump:%p
HostName %h.example
User alice
Port 2222
`,
    )
    expect(await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).toMatchObject({
      host: "box.example",
      files: [tmp.path + "/box.example-box-alice-2222-%h"],
      agent: tmp.path + "/.ssh/alice.agent",
      jumps: ["alice@jump:2222"],
    })
  })

  test.each([
    'Match exec "exit 0"',
    "Match canonical",
    "Match final",
    "Match localnetwork 127.0.0.0/8",
    "Match constructor *",
    "Match __proto__ *",
    'Match host nope exec "exit 0"',
  ])("unsupported Match is rejected even after a false condition: %s", async (line) => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".ssh", "config"), line)
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(
      "unsupported Match condition",
    )
  })

  test.each([
    "CertificateFile cert.pub",
    "SecurityKeyProvider internal",
    "PKCS11Provider provider",
    "GSSAPIAuthentication yes",
    "CanonicalizeHostname yes",
    "HostKeyAlgorithms ssh-rsa",
    "StrictHostKeyChecking yes",
    "UserKnownHostsFile trusted",
    "SendEnv LANG",
    "RemoteCommand dangerous",
    "ProxyUseFdpass yes",
    "IgnoreUnknown *",
    "TypoOption yes",
  ])("impactful unsupported directives report included source locations: %s", async (line) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, ".ssh", "included")
    await Bun.write(path.join(tmp.path, ".ssh", "config"), "Include included\n")
    await Bun.write(file, "# heading\n" + line)
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(`${file}:2`)
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(
      "unsupported directive",
    )
  })

  test.each([
    ["Port 0", "invalid integer"],
    ["Port 22junk", "invalid integer"],
    ["Port 65536", "invalid integer"],
    ["ConnectTimeout -1", "invalid time"],
    ["ConnectTimeout 100w", "invalid integer"],
    ["ServerAliveInterval 1.5", "invalid time"],
    ["ServerAliveCountMax -1", "invalid integer"],
    ["IdentitiesOnly maybe", "unsupported boolean"],
    ["Compression maybe", "unsupported boolean"],
    ["TCPKeepAlive maybe", "unsupported boolean"],
    ["PubkeyAuthentication host-bound", "unsupported boolean"],
    ["PreferredAuthentications publickey,gssapi-with-mic", "unsupported authentication method"],
    ["IdentityFile %x", "unsupported token %x"],
    ["IdentityFile trailing%", "unsupported token %"],
    ["IdentityFile ~someone/key", "named-user tilde"],
    ["IdentityFile ${HOME}/key", "environment expansion"],
    ["IdentityAgent $SSH_AUTH_SOCK", "environment-based IdentityAgent"],
    ["ProxyCommand nc %z", "unsupported token %z"],
    ["ProxyJump bastion:65536", "invalid integer"],
    ["ProxyJump none,box", "invalid ProxyJump"],
    ["ProxyJump ssh://box", "invalid ProxyJump"],
    ['IdentityFile "unclosed', "unterminated quote"],
    ["Port 22 23", "expected one argument"],
    ["User", "missing or empty argument"],
    ["Match all user alice", "Match all must appear alone"],
    ["=value", "invalid directive"],
    ["ConnectTimeout " + "1".repeat(1000) + "x", "invalid time"],
  ])("invalid values fail with line numbers: %s", async (line, message) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, ".ssh", "config")
    await Bun.write(file, line)
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(message)
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(`${file}:1`)
  })

  test("recursive Includes fail before overflowing the stack", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".ssh", "config"), "Include loop\n")
    await Bun.write(path.join(tmp.path, ".ssh", "loop"), "Include config\n")
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(
      "recursive Include",
    )
  })

  // Creating symlinks on Windows requires privileges unrelated to the resolver.
  test.skipIf(process.platform === "win32")("Include cycles through symlinks are detected", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, ".ssh", "config"), "Include loop\n")
    await fs.symlink(path.join(tmp.path, ".ssh", "config"), path.join(tmp.path, ".ssh", "loop"))
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(
      "recursive Include",
    )
  })

  test("deep and excessive Includes are bounded", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, ".ssh", "config")
    await Bun.write(file, "Include depth0\n")
    await Promise.all(
      Array.from({ length: 17 }, (_, i) =>
        Bun.write(path.join(tmp.path, ".ssh", `depth${i}`), `Include depth${i + 1}\n`),
      ),
    )
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(
      "Include depth limit",
    )
    await Bun.write(file, "Include empty\n".repeat(256))
    await Bun.write(path.join(tmp.path, ".ssh", "empty"), "# empty\n")
    await expect(resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).rejects.toThrow(
      "Include file limit",
    )
  })

  test("cosmetic options and cleared forwards are ignored, as are inactive unsupported options", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, ".ssh", "config"),
      `Host other
  GSSAPIAuthentication yes
Host *
  LogLevel ERROR
  RequestTTY no
  ClearAllForwardings yes
  LocalForward 8080 localhost:80
  RemoteForward 8081 localhost:81
  DynamicForward 1080
  ForwardAgent yes
  ConnectTimeout none
  ServerAliveInterval 0
  ServerAliveCountMax 0
`,
    )
    expect(await resolve({ mode: "ssh_config", host_alias: "box" }, { home: tmp.path })).toMatchObject({
      timeout: 0,
      interval: 0,
      count: 0,
      jumps: [],
    })
  })
})
