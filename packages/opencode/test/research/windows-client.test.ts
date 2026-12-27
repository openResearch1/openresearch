import { generateKeyPairSync } from "node:crypto"
import fs from "node:fs/promises"
import { createConnection, createServer, type Socket } from "node:net"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { describe, expect, test } from "bun:test"
import { AgentProtocol, Server, utils, type AuthContext, type Connection, type ParsedKey } from "ssh2"

import type { RemoteServerConfig } from "../../src/research/remote-server"
import { argumentsForProxy, connect, exec } from "../../src/research/windows/client"
import { tmpdir } from "../fixture/fixture"

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 })
const privatekey = pair.privateKey.export({ type: "pkcs1", format: "pem" })
const encrypted = pair.privateKey.export({
  type: "pkcs1",
  format: "pem",
  cipher: "aes-256-cbc",
  passphrase: "unlock-only",
})
function parse(data: string | Buffer) {
  const key = utils.parseKey(data)
  if (key instanceof Error) throw key
  return key
}
const key = parse(privatekey)
const publickey = `${key.type} ${key.getPublicSSH().toString("base64")}`
const other = parse(
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }),
)
const password = "private-password-not-for-otp"

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for SSH cleanup")
    await sleep(10)
  }
}

async function tcp(setup: (socket: Socket) => void, file?: string) {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.once("close", () => sockets.delete(socket))
    setup(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    if (file) server.listen(file, resolve)
    else server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  return {
    sockets,
    port: address && typeof address !== "string" ? address.port : 0,
    async [Symbol.asyncDispose]() {
      sockets.forEach((socket) => socket.destroy())
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function authenticate(ctx: AuthContext) {
  if (ctx.method === "password" && ctx.username === "tester" && ctx.password === password) return ctx.accept()
  ctx.reject(["password"])
}

function verify(ctx: AuthContext) {
  if (ctx.method !== "publickey" || !ctx.key.data.equals(key.getPublicSSH())) return ctx.reject(["publickey"])
  if (ctx.signature && (!ctx.blob || key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true))
    return ctx.reject(["publickey"])
  ctx.accept()
}

async function ssh(setup: (client: Connection) => void = () => {}, auth = authenticate) {
  const peers = new Set<Connection>()
  const sockets = new Set<Socket>()
  const attempts: { method: string; user: string; key?: Buffer; signed?: boolean }[] = []
  const server = new Server({ hostKeys: [privatekey] }, (client) => {
    peers.add(client)
    // ssh2 exposes no public transport-close API on server connections.
    const socket = (client as Connection & { _sock: Socket })._sock
    sockets.add(socket)
    // Bun can leave forwarding writes unfinished after EOF; the test server
    // closes its transport explicitly rather than retaining a half-open socket.
    socket.once("end", () => socket.destroy())
    socket.once("close", () => sockets.delete(socket))
    client.on("error", () => {})
    client.once("close", () => peers.delete(client))
    client.on("authentication", (ctx) => {
      attempts.push({
        method: ctx.method,
        user: ctx.username,
        ...(ctx.method === "publickey" ? { key: ctx.key.data, signed: !!ctx.signature } : {}),
      })
      auth(ctx)
    })
    client.on("ready", () => setup(client))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected TCP listener")
  return {
    port: address.port,
    sockets,
    peers,
    attempts,
    async [Symbol.asyncDispose]() {
      sockets.forEach((socket) => socket.destroy())
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function config(dir: string, port: number, lines = "") {
  const file = path.join(dir, "config")
  await Bun.write(
    file,
    `Host box\nHostName 127.0.0.1\nPort ${port}\nUser tester\n${lines}\nIdentityFile none\nIdentityAgent none\n`,
  )
  return { mode: "ssh_config", host_alias: "box", ssh_config_path: file, password } satisfies RemoteServerConfig
}

async function agent(dir: string, keys: ParsedKey[] = [other, key], stall?: "identities" | "sign") {
  const file =
    process.platform === "win32" ? `\\\\.\\pipe\\opencode-agent-${path.basename(dir)}` : path.join(dir, "agent.sock")
  const requests: string[] = []
  const listener = await tcp((socket) => {
    const protocol = new AgentProtocol(false)
    protocol.on("error", () => socket.destroy())
    socket.once("close", () => protocol.destroy())
    protocol.on("identities", (request) => {
      requests.push("identities")
      if (stall !== "identities") protocol.getIdentitiesReply(request, keys)
    })
    protocol.on("sign", (request, publickey, data, opts) => {
      requests.push("sign")
      if (stall === "sign") return
      const signature = keys.find((key) => key.getPublicSSH().equals(publickey.getPublicSSH()))?.sign(data, opts.hash)
      if (!signature || signature instanceof Error) return protocol.failureReply(request)
      protocol.signReply(request, signature)
    })
    socket.pipe(protocol).pipe(socket)
  }, file)
  return { ...listener, file, requests }
}

describe("research.windows.client authentication", () => {
  test("password authentication succeeds and close is idempotent", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh()
    const connection = await connect(await config(tmp.path, server.port))
    expect(server.attempts).toContainEqual({ method: "password", user: "tester" })
    connection.close()
    connection.close()
    await until(() => server.sockets.size === 0 && server.peers.size === 0)
  })

  test("wrong passwords reject without exposing credentials and release the socket", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh()
    const error = await connect({ ...(await config(tmp.path, server.port)), password: "wrong-secret" }).catch(
      (err: Error) => err,
    )
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain("authentication methods failed")
    expect(String(error)).not.toContain("wrong-secret")
    await until(() => server.sockets.size === 0)
  })

  test("an explicitly empty password is still a credential", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh(undefined, (ctx) => {
      if (ctx.method === "password" && ctx.password === "") return ctx.accept()
      ctx.reject(["password"])
    })
    const connection = await connect({ ...(await config(tmp.path, server.port)), password: "" })
    connection.close()
    await until(() => server.sockets.size === 0)
  })

  test("disabled publickey authentication does not read unusable identity files", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh()
    const connection = await connect(
      await config(tmp.path, server.port, `PubkeyAuthentication no\nIdentityFile "${tmp.path}"`),
    )
    connection.close()
    await until(() => server.sockets.size === 0)
  })

  test.each(["password,publickey", "publickey,password"])(
    "an unavailable explicit agent permits password fallback with order %s",
    async (methods) => {
      await using tmp = await tmpdir()
      await using server = await ssh()
      const connection = await connect(
        await config(
          tmp.path,
          server.port,
          `IdentityAgent "${tmp.path}/missing-agent"\nPreferredAuthentications ${methods}`,
        ),
      )
      expect(server.attempts).toEqual([{ method: "password", user: "tester" }])
      connection.close()
      await until(() => server.sockets.size === 0)
    },
  )

  test("an unavailable explicit agent does not discard a loaded private key", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh(undefined, verify)
    await Bun.write(path.join(tmp.path, "identity"), privatekey)
    const connection = await connect({
      ...(await config(
        tmp.path,
        server.port,
        `IdentityAgent "${tmp.path}/missing-agent"\nIdentityFile "${tmp.path}/identity"\nPreferredAuthentications publickey`,
      )),
      password: undefined,
    })
    expect(server.attempts.some((attempt) => attempt.signed)).toBe(true)
    connection.close()
    await until(() => server.sockets.size === 0)
  })

  test("an unavailable explicit agent retains its error when no other method is permitted", async () => {
    await using tmp = await tmpdir()
    await expect(
      connect(
        await config(tmp.path, 1, `IdentityAgent "${tmp.path}/missing-agent"\nPreferredAuthentications publickey`),
      ),
    ).rejects.toThrow("SSH agent unavailable")
    await Bun.write(path.join(tmp.path, "identity"), encrypted)
    await expect(
      connect(
        await config(
          tmp.path,
          1,
          `IdentityAgent "${tmp.path}/missing-agent"\nIdentityFile "${tmp.path}/identity"\nPreferredAuthentications publickey`,
        ),
      ),
    ).rejects.toThrow("unlock it in an OpenSSH agent")
  })

  test("IdentityFile signs a real publickey authentication challenge", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh(undefined, verify)
    await Bun.write(path.join(tmp.path, "identity"), privatekey)
    const connection = await connect({
      ...(await config(
        tmp.path,
        server.port,
        `IdentityFile "${tmp.path}/identity"\nPreferredAuthentications publickey`,
      )),
      password: undefined,
    })
    expect(server.attempts.some((attempt) => attempt.signed)).toBe(true)
    connection.close()
    await until(() => server.sockets.size === 0)
  })

  test("default identity discovery uses an isolated home, not the real user's keys", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh(undefined, verify)
    await Bun.write(path.join(tmp.path, ".ssh", "id_rsa"), privatekey)
    await Bun.write(path.join(tmp.path, ".ssh", "config"), "IdentityAgent none\n")
    const connection = await connect(
      { mode: "direct", address: "127.0.0.1", port: server.port, user: "tester" },
      { home: tmp.path },
    )
    expect(server.attempts.some((attempt) => attempt.signed)).toBe(true)
    connection.close()
    await until(() => server.sockets.size === 0)
  })

  test("encrypted keys explain agent unlocking and never use the login password as a passphrase", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "identity"), encrypted)
    const cfg = await config(tmp.path, 1, `IdentityFile "${tmp.path}/identity"\nPreferredAuthentications publickey`)
    const error = await connect({ ...cfg, password: "unlock-only" }).catch((err: Error) => err)
    expect(String(error)).toContain("unlock it in an OpenSSH agent")
    expect(String(error)).not.toContain("unlock-only")
    expect(String(error)).not.toContain("BEGIN RSA")
  })

  test.each([false, true])("real agent signing, IdentitiesOnly=%s", async (identities) => {
    await using tmp = await tmpdir()
    await using source = await agent(tmp.path)
    await using server = await ssh(undefined, verify)
    await Bun.write(path.join(tmp.path, "identity.pub"), publickey)
    const cfg = await config(
      tmp.path,
      server.port,
      `IdentityAgent "${source.file}"\nIdentityFile "${tmp.path}/identity.pub"\nIdentitiesOnly ${identities ? "yes" : "no"}\nPreferredAuthentications publickey`,
    )
    const connection = await connect({ ...cfg, password: undefined })
    expect(source.requests).toEqual(["identities", "sign"])
    expect(server.attempts.some((attempt) => attempt.key?.equals(other.getPublicSSH()))).toBe(!identities)
    expect(server.attempts.some((attempt) => attempt.signed)).toBe(true)
    connection.close()
    await until(() => server.sockets.size === 0 && source.sockets.size === 0)
  })

  test("encrypted IdentityFile plus .pub selects the unlocked agent key under IdentitiesOnly", async () => {
    await using tmp = await tmpdir()
    await using source = await agent(tmp.path)
    await using server = await ssh(undefined, verify)
    await Bun.write(path.join(tmp.path, "identity"), encrypted)
    await Bun.write(path.join(tmp.path, "identity.pub"), publickey)
    const connection = await connect({
      ...(await config(
        tmp.path,
        server.port,
        `IdentityAgent "${source.file}"\nIdentityFile "${tmp.path}/identity"\nIdentitiesOnly yes\nPreferredAuthentications publickey`,
      )),
      password: undefined,
    })
    expect(server.attempts.every((attempt) => attempt.key?.equals(key.getPublicSSH()))).toBe(true)
    connection.close()
    await until(() => source.sockets.size === 0 && server.sockets.size === 0)
  })

  test("IdentitiesOnly never offers an unlisted agent identity", async () => {
    await using tmp = await tmpdir()
    await using source = await agent(tmp.path, [other])
    await using server = await ssh(undefined, verify)
    await Bun.write(path.join(tmp.path, "identity.pub"), publickey)
    await expect(
      connect({
        ...(await config(
          tmp.path,
          server.port,
          `IdentityAgent "${source.file}"\nIdentityFile "${tmp.path}/identity.pub"\nIdentitiesOnly yes\nPreferredAuthentications publickey`,
        )),
        password: undefined,
      }),
    ).rejects.toThrow("No usable SSH credentials")
    expect(server.attempts).toEqual([])
    expect(source.requests).toEqual(["identities"])
    await until(() => source.sockets.size === 0)
  })

  test("SSH_AUTH_SOCK discovers a real agent without an IdentityAgent directive", async () => {
    await using tmp = await tmpdir()
    await using source = await agent(tmp.path, [key])
    await using server = await ssh(undefined, verify)
    const cfg = await config(tmp.path, server.port, "PreferredAuthentications publickey")
    await Bun.write(
      cfg.ssh_config_path,
      `Host box\nHostName 127.0.0.1\nPort ${server.port}\nUser tester\nIdentityFile none\nPreferredAuthentications publickey\n`,
    )
    const previous = process.env.SSH_AUTH_SOCK
    process.env.SSH_AUTH_SOCK = source.file
    try {
      const connection = await connect({ ...cfg, password: undefined })
      connection.close()
      await until(() => source.sockets.size === 0 && server.sockets.size === 0)
      expect(source.requests).toEqual(["identities", "sign"])
    } finally {
      if (previous === undefined) delete process.env.SSH_AUTH_SOCK
      else process.env.SSH_AUTH_SOCK = previous
    }
  })

  test.skipIf(process.platform === "win32")("Pageant is unavailable off Windows and suggests OpenSSH", async () => {
    await using tmp = await tmpdir()
    await expect(
      connect(await config(tmp.path, 1, "IdentityAgent pageant\nPreferredAuthentications publickey")),
    ).rejects.toThrow("use an OpenSSH agent")
  })

  test.skipIf(process.platform === "win32")(
    "unavailable Pageant permits passwords and loaded private keys",
    async () => {
      await using tmp = await tmpdir()
      await using passwords = await ssh()
      await using keys = await ssh(undefined, verify)
      await Bun.write(path.join(tmp.path, "identity"), privatekey)
      for (const server of [passwords, keys]) {
        const connection = await connect(
          await config(
            tmp.path,
            server.port,
            `IdentityAgent pageant\nIdentityFile "${tmp.path}/identity"\nPreferredAuthentications password,publickey`,
          ),
        )
        connection.close()
        await until(() => server.sockets.size === 0)
      }
      expect(passwords.attempts).toEqual([{ method: "password", user: "tester" }])
      expect(keys.attempts.some((attempt) => attempt.signed)).toBe(true)
    },
  )

  test.each([
    [{ prompt: "Password:", echo: false }, password],
    [{ prompt: "Verification code:", echo: false }, ""],
    [{ prompt: "OTP password:", echo: false }, ""],
    [{ prompt: "Password:", echo: true }, ""],
  ])("keyboard-interactive answers only a hidden, unambiguous password prompt: %j", async (prompt, answer) => {
    await using tmp = await tmpdir()
    const answers: string[][] = []
    await using server = await ssh(undefined, (ctx) => {
      if (ctx.method !== "keyboard-interactive") return ctx.reject(["keyboard-interactive"])
      ctx.prompt([prompt], (response) => {
        if (response instanceof Error) return ctx.reject()
        answers.push(response)
        ctx.prompt([{ prompt: "One-time code:", echo: false }], (response) => {
          if (response instanceof Error) return ctx.reject()
          answers.push(response)
          ctx.accept()
        })
      })
    })
    const connection = await connect(
      await config(tmp.path, server.port, "PreferredAuthentications keyboard-interactive"),
    )
    expect(answers).toEqual([[answer], [""]])
    connection.close()
    await until(() => server.sockets.size === 0)
  })

  test("keyboard-interactive never sends a password in a multi-prompt challenge", async () => {
    await using tmp = await tmpdir()
    const answers: string[][] = []
    await using server = await ssh(undefined, (ctx) => {
      if (ctx.method !== "keyboard-interactive") return ctx.reject(["keyboard-interactive"])
      ctx.prompt(
        [
          { prompt: "Password:", echo: false },
          { prompt: "OTP:", echo: false },
        ],
        (response) => {
          if (response instanceof Error) return ctx.reject()
          answers.push(response)
          ctx.accept()
        },
      )
    })
    const connection = await connect(
      await config(tmp.path, server.port, "PreferredAuthentications keyboard-interactive"),
    )
    expect(answers).toEqual([["", ""]])
    connection.close()
  })
})

describe("research.windows.client exec and lifecycle", () => {
  test.each([0, 23])("exec preserves split UTF8 stdout/stderr, stdin and exit=%s", async (code) => {
    await using tmp = await tmpdir()
    const chunks: string[] = []
    const commands: string[] = []
    const input: Buffer[] = []
    await using server = await ssh((client) =>
      client.on("session", (accept) => {
        accept().on("exec", (accept, _reject, info) => {
          commands.push(info.command)
          const channel = accept()
          channel.on("error", () => {})
          channel.on("data", (chunk: Buffer) => input.push(chunk))
          channel.once("end", () => {
            channel.write(Buffer.from([0x41, 0xe2]))
            channel.stderr.write(Buffer.from([0xf0, 0x9f]))
            setTimeout(() => {
              channel.write(Buffer.from([0x82, 0xac]))
              channel.stderr.write(Buffer.from([0x98, 0x80]))
              channel.exit(code)
              channel.end()
            }, 20)
          })
        })
      }),
    )
    const result = await exec(await config(tmp.path, server.port), "printf '$literal;command'", {
      stdin: "input\u20ac\n",
      onData: (chunk) => chunks.push(chunk),
    })
    expect(result).toEqual({ ok: code === 0, code, output: "A\u20ac\ud83d\ude00" })
    expect(chunks.join("")).toBe(result.output)
    expect(Buffer.concat(input).toString()).toBe("input\u20ac\n")
    expect(commands).toEqual(["printf '$literal;command'"])
    await until(() => server.sockets.size === 0)
  })

  test.each(["stdout", "stderr"])(
    "exec reports truncated %s above 4 MiB while bounding retained output",
    async (stream) => {
      await using tmp = await tmpdir()
      const output = "discarded prefix\n" + "x".repeat(4 * 1024 * 1024) + "\nretained suffix"
      let received = 0
      await using server = await ssh((client) =>
        client.on("session", (accept) => {
          accept().on("exec", (accept) => {
            const channel = accept()
            channel.on("error", () => {})
            const target = stream === "stdout" ? channel : channel.stderr
            target.write(output, () => {
              channel.exit(0)
              channel.end()
            })
          })
        }),
      )
      const result = await exec(await config(tmp.path, server.port), "large output", {
        timeout: 4000,
        onData: (chunk) => (received += chunk.length),
      })
      expect(result).toMatchObject({ ok: true, code: 0, truncated: true })
      expect(result.output).toHaveLength(4 * 1024 * 1024)
      expect(result.output).not.toContain("discarded prefix")
      expect(result.output.endsWith("\nretained suffix")).toBe(true)
      expect(received).toBe(output.length)
      await until(() => server.sockets.size === 0)
    },
  )

  test("an output consumer exception rejects instead of becoming an unhandled event", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh((client) =>
      client.on("session", (accept) => accept().on("exec", (accept) => accept().write("data"))),
    )
    await expect(
      exec(await config(tmp.path, server.port), "stream", {
        onData: () => {
          throw new Error("consumer failed")
        },
      }),
    ).rejects.toThrow("consumer failed")
    await until(() => server.sockets.size === 0)
  })

  test("denied exec requests release the connection", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh((client) => client.on("session", (_accept, reject) => reject()))
    await expect(exec(await config(tmp.path, server.port), "denied")).rejects.toThrow()
    await until(() => server.sockets.size === 0)
  })

  test("pre-aborted connect and exec create no sockets", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh()
    const cfg = await config(tmp.path, server.port)
    const signal = AbortSignal.abort(new Error("already cancelled"))
    await expect(connect(cfg, { signal })).rejects.toThrow("already cancelled")
    await expect(exec(cfg, "never", { signal })).rejects.toThrow("already cancelled")
    await sleep(30)
    expect(server.sockets.size).toBe(0)
    expect(server.attempts).toEqual([])
  })

  test("connection timeout destroys a socket stalled before the SSH handshake", async () => {
    await using tmp = await tmpdir()
    await using server = await tcp((socket) => socket.resume())
    const started = Date.now()
    await expect(connect(await config(tmp.path, server.port), { timeout: 100 })).rejects.toThrow(/timed out/i)
    await until(() => server.sockets.size === 0)
    expect(Date.now() - started).toBeLessThan(1500)
  })

  test.each(["connect", "exec"])(
    "ConnectTimeout 1 takes precedence over a five-second %s operation budget",
    async (operation) => {
      await using tmp = await tmpdir()
      await using server = await ssh(undefined, () => {})
      const cfg = await config(tmp.path, server.port, "ConnectTimeout 1")
      const started = Date.now()
      await expect(
        operation === "connect" ? connect(cfg, { timeout: 5000 }) : exec(cfg, "never", { timeout: 5000 }),
      ).rejects.toThrow(/timed out/i)
      expect(Date.now() - started).toBeGreaterThan(800)
      expect(Date.now() - started).toBeLessThan(2000)
      expect(server.attempts.length).toBeGreaterThan(0)
      await until(() => server.sockets.size === 0)
    },
  )

  test("ConnectTimeout includes a stalled agent request before SSH authentication", async () => {
    await using tmp = await tmpdir()
    await using source = await agent(tmp.path, [key], "identities")
    const started = Date.now()
    await expect(
      connect(await config(tmp.path, 1, `ConnectTimeout 1\nIdentityAgent "${source.file}"`), { timeout: 5000 }),
    ).rejects.toThrow("timed out")
    expect(Date.now() - started).toBeLessThan(2000)
    await until(() => source.sockets.size === 0)
  })

  test.each(["0", "30"])("a shorter operation budget still bounds ConnectTimeout %s", async (timeout) => {
    await using tmp = await tmpdir()
    await using server = await tcp((socket) => socket.resume())
    const started = Date.now()
    await expect(
      connect(await config(tmp.path, server.port, `ConnectTimeout ${timeout}`), { timeout: 150 }),
    ).rejects.toThrow("timed out")
    expect(Date.now() - started).toBeGreaterThan(100)
    expect(Date.now() - started).toBeLessThan(1500)
    await until(() => server.sockets.size === 0)
  })

  test("configured 30-second and disabled connection limits do not retain the old 20-second cap", async () => {
    await using tmp = await tmpdir()
    const timers: ReturnType<typeof setTimeout>[] = []
    await using server = await ssh(undefined, (ctx) => {
      if (ctx.method !== "password") return ctx.reject(["password"])
      timers.push(setTimeout(() => authenticate(ctx), 20_200))
    })
    try {
      await Promise.all(
        ["30", "0"].map(async (timeout) => {
          const connection = await connect(
            await config(path.join(tmp.path, timeout), server.port, `ConnectTimeout ${timeout}`),
            { signal: AbortSignal.timeout(24_000) },
          )
          connection.close()
        }),
      )
      expect(server.attempts.filter((attempt) => attempt.method === "password")).toHaveLength(2)
      await until(() => server.sockets.size === 0)
    } finally {
      timers.forEach(clearTimeout)
    }
  }, 25_000)

  test.each([
    { lines: "", opts: {}, interval: 0, count: 3 },
    { lines: "ServerAliveInterval 7\nServerAliveCountMax 8", opts: {}, interval: 7000, count: 8 },
    {
      lines: "ServerAliveInterval 0\nServerAliveCountMax 8",
      opts: { interval: 30_000, count: 3 },
      interval: 30_000,
      count: 3,
    },
    { lines: "ServerAliveInterval 7\nServerAliveCountMax 8", opts: { interval: 0, count: 0 }, interval: 0, count: 0 },
  ])("keepalive overrides preserve zero values and leave config defaults unchanged: %j", async (item) => {
    await using tmp = await tmpdir()
    await using server = await ssh()
    const connection = await connect(await config(tmp.path, server.port, item.lines), item.opts)
    const cfg = (
      connection.client as typeof connection.client & {
        config: { keepaliveInterval: number; keepaliveCountMax: number }
      }
    ).config
    expect(cfg.keepaliveInterval).toBe(item.interval)
    expect(cfg.keepaliveCountMax).toBe(item.count)
    connection.close()
    await until(() => server.sockets.size === 0)
  })

  test("abort during authentication is bounded and keeps the caller's reason", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh(undefined, () => {})
    const controller = new AbortController()
    const pending = connect(await config(tmp.path, server.port), { signal: controller.signal }).catch(
      (err: Error) => err,
    )
    await until(() => server.attempts.length > 0)
    controller.abort(new Error("cancel authentication"))
    expect(await pending).toEqual(new Error("cancel authentication"))
    await until(() => server.sockets.size === 0)
  })

  test.each(["timeout", "abort", "loss"])("active exec %s releases its connection without retry", async (mode) => {
    await using tmp = await tmpdir()
    let commands = 0
    await using server = await ssh((client) =>
      client.on("session", (accept) =>
        accept().on("exec", (accept) => {
          commands++
          accept()
        }),
      ),
    )
    const controller = new AbortController()
    const pending = exec(await config(tmp.path, server.port), "hang", {
      signal: controller.signal,
      timeout: mode === "timeout" ? 500 : 5000,
    }).catch((err: Error) => err)
    await until(() => commands === 1)
    if (mode === "abort") controller.abort(new Error("cancel command"))
    if (mode === "loss") server.sockets.forEach((socket) => socket.destroy())
    expect(String(await pending)).toContain(
      mode === "timeout" ? "timed out" : mode === "abort" ? "cancel command" : "outcome is unknown",
    )
    await until(() => server.sockets.size === 0)
    await sleep(30)
    expect(commands).toBe(1)
  })

  test.each(["identities", "sign"] as const)("abort cancels a stalled agent %s socket", async (stage) => {
    await using tmp = await tmpdir()
    await using source = await agent(tmp.path, [key], stage)
    await using server = await ssh(undefined, verify)
    const controller = new AbortController()
    const pending = connect(
      await config(tmp.path, server.port, `IdentityAgent "${source.file}"\nPreferredAuthentications publickey`),
      { signal: controller.signal },
    ).catch((err: Error) => err)
    await until(() => source.requests.includes(stage))
    const started = Date.now()
    controller.abort(new Error("cancel agent"))
    expect(await pending).toEqual(new Error("cancel agent"))
    await until(() => source.sockets.size === 0 && server.sockets.size === 0)
    expect(Date.now() - started).toBeLessThan(1500)
  })

  test("connection timeout cancels agent enumeration before any SSH socket exists", async () => {
    await using tmp = await tmpdir()
    await using source = await agent(tmp.path, [key], "identities")
    await using server = await ssh()
    await expect(
      connect(await config(tmp.path, server.port, `IdentityAgent "${source.file}"`), { timeout: 100 }),
    ).rejects.toThrow("timed out")
    await until(() => source.sockets.size === 0)
    expect(server.attempts).toEqual([])
  })

  test("the agent's own request deadline closes an unresponsive socket", async () => {
    await using tmp = await tmpdir()
    await using source = await agent(tmp.path, [key], "identities")
    const started = Date.now()
    await expect(
      connect(await config(tmp.path, 1, `IdentityAgent "${source.file}"\nPreferredAuthentications publickey`)),
    ).rejects.toThrow("SSH agent did not respond")
    await until(() => source.sockets.size === 0)
    expect(Date.now() - started).toBeLessThan(4500)
  })
})

describe("research.windows.client proxies", () => {
  test("ProxyCommand tokenization preserves Windows paths and never enables an implicit shell", () => {
    expect(argumentsForProxy(String.raw`"C:\Program Files\proxy.exe" --target="host:22" '' '\\server\pipe'`)).toEqual([
      String.raw`C:\Program Files\proxy.exe`,
      "--target=host:22",
      "",
      String.raw`\\server\pipe`,
    ])
    expect(() => argumentsForProxy("proxy host | other")).toThrow("explicit shell")
    expect(() => argumentsForProxy("proxy 'unfinished")).toThrow("Unterminated")
    expect(() => argumentsForProxy("proxy\nother")).toThrow("Invalid")
  })

  test("missing ProxyCommand executables fail before opening SSH", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh()
    await expect(
      connect(
        await config(
          tmp.path,
          server.port,
          "ProxyCommand opencode-test-no-such-proxy-189724 --password private-argument",
        ),
      ),
    ).rejects.toThrow("executable not found")
    expect(server.attempts).toEqual([])
  })

  test.skipIf(process.platform === "win32")(
    "ProxyCommand spawn failures report a bounded, credential-free error",
    async () => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "broken-proxy")
      await Bun.write(file, "#!/opencode-test-missing-interpreter-189724\n")
      await fs.chmod(file, 0o700)
      const error = await connect(await config(tmp.path, 1, `ProxyCommand "${file}" secret-proxy-argument`), {
        timeout: 1000,
      }).catch((err: Error) => err)
      expect(String(error)).toContain("ProxyCommand could not start")
      expect(String(error)).not.toContain("secret-proxy-argument")
      expect(String(error)).not.toContain(password)
    },
  )

  test("ProxyCommand exit errors discard stderr rather than leaking its contents", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "failure.cjs")
    await Bun.write(file, `process.stderr.write(${JSON.stringify(password)}); process.exit(19)`)
    const error = await connect(await config(tmp.path, 1, `ProxyCommand "${process.execPath}" "${file}"`), {
      timeout: 1500,
    }).catch((err: Error) => err)
    expect(String(error)).toContain("ProxyCommand")
    expect(String(error)).not.toContain(password)
  })

  test("a real ProxyCommand carries SSH and is killed on connection abort", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh()
    const file = path.join(tmp.path, "proxy.cjs")
    const pid = path.join(tmp.path, "pid")
    await Bun.write(
      file,
      `require('fs').writeFileSync(${JSON.stringify(pid)}, String(process.pid)); const socket = require('net').connect(Number(process.argv[2]), '127.0.0.1'); socket.on('error', () => process.exit(1)); process.stdin.pipe(socket).pipe(process.stdout); setInterval(() => {}, 1000)`,
    )
    const controller = new AbortController()
    const connection = await connect(
      await config(tmp.path, server.port, `ProxyCommand "${process.execPath}" "${file}" %p`),
      { signal: controller.signal },
    )
    const child = Number(await Bun.file(pid).text())
    controller.abort(new Error("cancel proxy"))
    connection.close()
    await until(() => server.sockets.size === 0)
    await until(() => {
      try {
        process.kill(child, 0)
        return false
      } catch {
        return true
      }
    })
  })

  test("key-based multi-hop ProxyJump uses direct-tcpip and never sends target passwords to hops", async () => {
    await using tmp = await tmpdir()
    const forwards: number[] = []
    const sockets = new Set<Socket>()
    const setup = (client: Connection) =>
      client.on("tcpip", (accept, _reject, info) => {
        forwards.push(info.destPort)
        const channel = accept()
        const socket = createConnection({ host: info.destIP, port: info.destPort })
        sockets.add(socket)
        socket.on("error", () => channel.destroy())
        socket.once("close", () => {
          sockets.delete(socket)
          channel.destroy()
        })
        channel.on("error", () => socket.destroy())
        channel.once("close", () => socket.destroy())
        channel.pipe(socket).pipe(channel)
      })
    await using first = await ssh(setup, verify)
    await using second = await ssh(setup, verify)
    await using target = await ssh(
      (client) =>
        client.on("session", (accept) =>
          accept().on("exec", (accept) => {
            const channel = accept()
            channel.write("through two hops")
            channel.exit(0)
            channel.end()
          }),
        ),
      verify,
    )
    const file = path.join(tmp.path, "config")
    await Bun.write(path.join(tmp.path, "identity"), privatekey)
    await Bun.write(
      file,
      `Host box\nHostName 127.0.0.1\nPort ${target.port}\nProxyJump first-user@first:${first.port},second-user@second:${second.port}\nHost first second\nHostName 127.0.0.1\nHost *\nUser tester\nIdentityFile "${tmp.path}/identity"\nIdentityAgent none\nPreferredAuthentications publickey\n`,
    )
    expect(await exec({ mode: "ssh_config", host_alias: "box", ssh_config_path: file, password }, "command")).toEqual({
      ok: true,
      code: 0,
      output: "through two hops",
    })
    expect(forwards).toEqual([second.port, target.port])
    expect(first.attempts.every((attempt) => attempt.method === "publickey" && attempt.user === "first-user")).toBe(
      true,
    )
    expect(second.attempts.every((attempt) => attempt.method === "publickey" && attempt.user === "second-user")).toBe(
      true,
    )
    expect(target.attempts.some((attempt) => attempt.signed)).toBe(true)
    await until(
      () => sockets.size === 0 && first.sockets.size === 0 && second.sockets.size === 0 && target.sockets.size === 0,
    )
  })

  test("recursive ProxyJump aliases detect a cycle before opening sockets", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh()
    const file = path.join(tmp.path, "config")
    await Bun.write(
      file,
      `Host box\nProxyJump alias\nHost alias\nProxyJump box\nHost *\nHostName 127.0.0.1\nPort ${server.port}\nUser tester\nIdentityFile none\nIdentityAgent none\n`,
    )
    await expect(connect({ mode: "ssh_config", host_alias: "box", ssh_config_path: file, password })).rejects.toThrow(
      "cycle",
    )
    expect(server.attempts).toEqual([])
  })

  test("a repeated ProxyJump hop fails after authentication and cleans up the existing hop", async () => {
    await using tmp = await tmpdir()
    let forwards = 0
    await using hop = await ssh(
      (client) =>
        client.on("tcpip", (accept) => {
          forwards++
          const channel = accept()
          channel.on("error", () => {})
          channel.resume()
        }),
      verify,
    )
    await Bun.write(path.join(tmp.path, "identity"), privatekey)
    const file = path.join(tmp.path, "config")
    await Bun.write(
      file,
      `Host box\nHostName 127.0.0.1\nPort 1\nProxyJump hop,hop\nHost hop\nHostName 127.0.0.1\nPort ${hop.port}\nHost *\nUser tester\nIdentityFile "${tmp.path}/identity"\nIdentityAgent none\nPreferredAuthentications publickey\n`,
    )
    await expect(connect({ mode: "ssh_config", host_alias: "box", ssh_config_path: file, password })).rejects.toThrow(
      "cycle",
    )
    expect(hop.attempts.some((attempt) => attempt.signed)).toBe(true)
    expect(forwards).toBe(0)
    await until(() => hop.sockets.size === 0)
  })

  test("abort releases a hop while its direct-tcpip request is unanswered", async () => {
    await using tmp = await tmpdir()
    let forwards = 0
    await using hop = await ssh(
      (client) =>
        client.on("tcpip", () => {
          forwards++
        }),
      verify,
    )
    await Bun.write(path.join(tmp.path, "identity"), privatekey)
    const file = path.join(tmp.path, "config")
    await Bun.write(
      file,
      `Host box\nHostName 127.0.0.1\nPort 1\nProxyJump hop\nHost hop\nHostName 127.0.0.1\nPort ${hop.port}\nHost *\nUser tester\nIdentityFile "${tmp.path}/identity"\nIdentityAgent none\nPreferredAuthentications publickey\n`,
    )
    const controller = new AbortController()
    const pending = connect(
      { mode: "ssh_config", host_alias: "box", ssh_config_path: file, password },
      { signal: controller.signal },
    ).catch((err: Error) => err)
    await until(() => forwards === 1)
    controller.abort(new Error("cancel forwarding"))
    expect(await pending).toEqual(new Error("cancel forwarding"))
    await until(() => hop.sockets.size === 0)
  })

  test.each([
    { root: 1, timeout: undefined, minimum: 800, maximum: 1400 },
    { root: 30, timeout: 1000, minimum: 800, maximum: 1400 },
    { root: 1, timeout: 5000, minimum: 1400, maximum: 2500 },
  ])("jump connections use the remaining overall budget and their own connection limit: %j", async (item) => {
    await using tmp = await tmpdir()
    let forwards = 0
    await using hop = await ssh(
      (client) =>
        client.on("tcpip", () => {
          forwards++
        }),
      (ctx) => {
        if (ctx.method === "publickey" && ctx.signature) {
          setTimeout(() => verify(ctx), 600)
          return
        }
        verify(ctx)
      },
    )
    await Bun.write(path.join(tmp.path, "identity"), privatekey)
    const file = path.join(tmp.path, "config")
    await Bun.write(
      file,
      `Host box\nHostName 127.0.0.1\nPort 1\nConnectTimeout ${item.root}\nProxyJump hop\nHost hop\nHostName 127.0.0.1\nPort ${hop.port}\nConnectTimeout 30\nHost *\nUser tester\nIdentityFile "${tmp.path}/identity"\nIdentityAgent none\nPreferredAuthentications publickey\n`,
    )
    const started = Date.now()
    await expect(
      connect({ mode: "ssh_config", host_alias: "box", ssh_config_path: file }, { timeout: item.timeout }),
    ).rejects.toThrow("timed out")
    expect(Date.now() - started).toBeGreaterThan(item.minimum)
    expect(Date.now() - started).toBeLessThan(item.maximum)
    expect(forwards).toBe(1)
    await until(() => hop.sockets.size === 0)
  })
})
