import { generateKeyPairSync, randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer, type Socket } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"

import { afterEach, describe, expect, test } from "bun:test"
import { Server, type Connection, type ServerChannel } from "ssh2"

import type { RemoteServerConfig } from "../../src/research/remote-server"
import { shell } from "../../src/research/windows/shell"
import { acquire, dispose, ensure } from "../../src/research/windows/tunnel"

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" })

async function ssh(setup: (client: Connection) => void) {
  const peers = new Set<Connection>()
  const sockets = new Set<Socket>()
  const auth: string[] = []
  const server = new Server({ hostKeys: [key] }, (client) => {
    // Own raw sockets as well, so a failed assertion cannot hang protocol fixture teardown.
    const socket = Reflect.get(client, "_sock") as Socket
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    peers.add(client)
    client.on("error", () => {})
    client.once("close", () => peers.delete(client))
    client.on("authentication", (ctx) => {
      auth.push(ctx.method)
      if (ctx.method === "password" && ctx.username === "windows-test" && ctx.password === "windows-password") {
        ctx.accept()
        return
      }
      ctx.reject(["password"])
    })
    client.on("ready", () => setup(client))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (typeof address === "string" || !address) throw new Error("Expected TCP listener")
  return {
    peers,
    auth,
    config: {
      mode: "direct",
      address: "127.0.0.1",
      port: address.port,
      user: "windows-test",
      password: "windows-password",
    } satisfies RemoteServerConfig,
    async [Symbol.asyncDispose]() {
      peers.forEach((client) => client.end())
      sockets.forEach((socket) => socket.destroy())
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function proxy(setup?: (socket: Socket) => void, port = 0) {
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    // Bun 1.3 does not propagate the server option to accepted net.Socket instances.
    socket.allowHalfOpen = true
    sockets.add(socket)
    socket.on("error", () => {})
    socket.once("close", () => sockets.delete(socket))
    if (setup) return setup(socket)
    socket.resume()
    socket.once("end", () => socket.end())
  })
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve))
  const address = server.address()
  if (typeof address === "string" || !address) throw new Error("Expected TCP listener")
  return {
    sockets,
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    async [Symbol.asyncDispose]() {
      sockets.forEach((socket) => socket.destroy())
      if (!server.listening) return
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for channel state")
    await sleep(10)
  }
}

function forward(client: Connection, port = 18890, host = "127.0.0.1") {
  return new Promise<ServerChannel>((resolve, reject) => {
    client.forwardOut(host, port, "127.0.0.1", 43210, (err, channel) => {
      if (err) return reject(err)
      channel.on("error", () => {})
      resolve(channel)
    })
  })
}

afterEach(() => dispose())

describe("research.windows.shell", () => {
  test("preserves a delayed UTF-8 banner and supports input, resize, and exit", async () => {
    const opened = Promise.withResolvers<ServerChannel>()
    const resized = Promise.withResolvers<{ cols: number; rows: number }>()
    const input = Promise.withResolvers<string>()
    const terminal = Promise.withResolvers<{ term: string; cols: number; rows: number }>()
    await using server = await ssh((client) => {
      client.on("session", (accept) => {
        const session = accept()
        session.on("pty", (accept, _reject, info) => {
          terminal.resolve(info)
          accept?.()
        })
        session.on("window-change", (accept, _reject, info) => {
          resized.resolve(info)
          accept?.()
        })
        session.on("shell", (accept) => {
          const channel = accept()
          opened.resolve(channel)
          channel.write(Buffer.from([0x41, 0xe2]))
          channel.once("data", (chunk: Buffer) => input.resolve(chunk.toString()))
        })
      })
    })
    const handle = await shell(server.config)
    try {
      expect(handle.pid).toBeUndefined()
      expect(await terminal.promise).toMatchObject({ term: "xterm-256color", cols: 80, rows: 24 })
      const channel = await opened.promise
      await sleep(50)
      let output = ""
      const subscription = handle.onData((chunk) => (output += chunk))
      await until(() => output === "A")
      channel.write(Buffer.from([0x82]))
      await sleep(50)
      expect(output).toBe("A")
      channel.write(Buffer.from([0xac, 0x42]))
      await until(() => output === "A\u20acB")
      handle.write("hello\r")
      expect(await input.promise).toBe("hello\r")
      handle.resize(132, 43)
      expect(await resized.promise).toMatchObject({ cols: 132, rows: 43 })
      const exits: { exitCode: number; signal?: number }[] = []
      handle.onExit((event) => exits.push(event))
      const ignored: unknown[] = []
      handle.onExit((event) => ignored.push(event)).dispose()
      channel.exit(7)
      channel.end()
      channel.close()
      await until(() => exits.length === 1 && server.peers.size === 0)
      handle.kill()
      await sleep(30)
      expect(exits).toEqual([{ exitCode: 7 }])
      expect(ignored).toEqual([])
      expect(server.auth).toContain("password")
      subscription.dispose()
    } finally {
      handle.kill()
    }
  })

  test("retains output and exit when the server closes before listeners are registered", async () => {
    await using server = await ssh((client) => {
      client.on("session", (accept) => {
        const session = accept()
        session.on("pty", (accept) => accept?.())
        session.on("shell", (accept) => {
          const channel = accept()
          channel.write("initial banner\r\n")
          channel.exit(23)
          channel.end()
          channel.close()
        })
      })
    })
    const handle = await shell(server.config)
    await sleep(150)
    let output = ""
    const exits: { exitCode: number; signal?: number }[] = []
    handle.onData((chunk) => (output += chunk))
    handle.onExit((event) => exits.push(event))
    const ignored: unknown[] = []
    handle.onExit((event) => ignored.push(event)).dispose()
    await until(() => output === "initial banner\r\n" && exits.length === 1 && server.peers.size === 0)
    handle.kill()
    expect(exits).toEqual([{ exitCode: 23 }])
    expect(ignored).toEqual([])
  })

  test("pauses after the last data subscription is disposed and kill releases its connection", async () => {
    const opened = Promise.withResolvers<ServerChannel>()
    await using server = await ssh((client) => {
      client.on("session", (accept) => {
        const session = accept()
        session.on("pty", (accept) => accept?.())
        session.on("shell", (accept) => opened.resolve(accept()))
      })
    })
    const handle = await shell(server.config)
    const channel = await opened.promise
    let output = ""
    const subscription = handle.onData((chunk) => (output += chunk))
    channel.write("first")
    await until(() => output === "first")
    subscription.dispose()
    channel.write("second")
    await sleep(50)
    expect(output).toBe("first")
    handle.onData((chunk) => (output += chunk))
    await until(() => output === "firstsecond")
    const exits: unknown[] = []
    handle.onExit((event) => exits.push(event))
    handle.kill()
    handle.kill()
    await until(() => server.peers.size === 0)
    expect(exits).toHaveLength(1)
  })

  test("rejects denied shells and releases the connection", async () => {
    await using server = await ssh((client) => client.on("session", (_accept, reject) => reject()))
    await expect(shell(server.config)).rejects.toThrow()
    await until(() => server.peers.size === 0)
  })

  test.each([
    ["TERM", 15],
    ["ABRT", 6],
    ["PIPE", 13],
    ["USR1", 10],
  ] as const)("decodes stderr separately and maps remote %s to %d", async (signal, value) => {
    const opened = Promise.withResolvers<ServerChannel>()
    await using server = await ssh((client) => {
      client.on("session", (accept) => {
        const session = accept()
        session.on("pty", (accept) => accept?.())
        session.on("shell", (accept) => opened.resolve(accept()))
      })
    })
    const handle = await shell(server.config)
    const channel = await opened.promise
    let output = ""
    handle.onData((chunk) => (output += chunk))
    channel.stderr.write(Buffer.from([0xe2, 0x82]))
    channel.write("stdout")
    await until(() => output === "stdout")
    channel.stderr.write(Buffer.from([0xac]))
    await until(() => output === "stdout\u20ac")
    const exited = Promise.withResolvers<{ exitCode: number; signal?: number }>()
    handle.onExit(exited.resolve)
    channel.exit(signal, false)
    channel.end()
    expect(await exited.promise).toEqual({ exitCode: 128 + value, signal: value })
    await until(() => server.peers.size === 0)
  })

  test("notifies exit exactly once on connection loss", async () => {
    await using server = await ssh((client) => {
      client.on("session", (accept) => {
        const session = accept()
        session.on("pty", (accept) => accept?.())
        session.on("shell", (accept) => accept())
      })
    })
    const handle = await shell(server.config)
    const exits: { exitCode: number }[] = []
    handle.onExit((event) => exits.push(event))
    server.peers.forEach((client) => client.end())
    await until(() => exits.length === 1)
    handle.kill()
    await sleep(30)
    expect(exits).toEqual([{ exitCode: 1 }])
  })
})

describe("research.windows.tunnel", () => {
  test("direct networking never connects", async () => {
    const config = { mode: "direct" as const, address: "127.0.0.1", port: 1, user: "unused", password: "unused" }
    expect(await ensure(config)).toEqual({ enabled: false })
    expect(await ensure({ ...config, network: { mode: "direct" } })).toEqual({ enabled: false })
    const lease = await acquire(config)
    expect(lease.enabled).toBe(false)
    expect(lease.signal).toBeUndefined()
    lease.dispose()
  })

  test("deduplicates in-flight requests, restricts forwarding, and flushes transfers larger than the SSH window", async () => {
    const request = randomBytes(3 * 1024 * 1024 + 17)
    const response = randomBytes(3 * 1024 * 1024 + 31)
    const received = Promise.withResolvers<Buffer>()
    await using local = await proxy((socket) => {
      const chunks: Buffer[] = []
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk)
        socket.pause()
        setTimeout(() => socket.resume(), 1)
      })
      socket.once("end", () => {
        if (!chunks.length) return socket.end()
        received.resolve(Buffer.concat(chunks))
        socket.end(response)
      })
    })
    const requests: { name: string; bindAddr: string; bindPort: number }[] = []
    await using server = await ssh((client) => {
      client.on("request", (accept, _reject, name, info) => {
        requests.push({ name, ...info })
        accept?.()
      })
    })
    const config = {
      ...server.config,
      network: { mode: "tunnel" as const, local_proxy: local.url, remote_port: 18890, no_proxy: "localhost,.test" },
    }
    const results = await Promise.all(Array.from({ length: 8 }, () => ensure(config)))
    expect(results).toEqual(
      Array.from({ length: 8 }, () => ({
        enabled: true,
        pid: null,
        env: {
          http_proxy: "http://127.0.0.1:18890",
          https_proxy: "http://127.0.0.1:18890",
          no_proxy: "localhost,.test",
        },
      })),
    )
    expect(requests).toEqual([{ name: "tcpip-forward", bindAddr: "127.0.0.1", bindPort: 18890 }])
    expect(server.peers.size).toBe(1)
    const client = [...server.peers][0]
    await expect(forward(client, 18891)).rejects.toThrow()
    await expect(forward(client, 18890, "0.0.0.0")).rejects.toThrow()
    const channel = await forward(client)
    const chunks: Buffer[] = []
    channel.on("data", (chunk: Buffer) => {
      chunks.push(chunk)
      channel.pause()
      setTimeout(() => channel.resume(), 1)
    })
    const ended = once(channel, "end")
    // ssh2 server channels send CLOSE from end(); use protocol EOF to retain the response half.
    channel.write(request, () => channel.eof())
    expect((await received.promise).equals(request)).toBe(true)
    await ended
    expect(Buffer.concat(chunks).equals(response)).toBe(true)
    await ensure({ network: { ...config.network }, ...server.config })
    expect(server.peers.size).toBe(1)
    expect(requests).toHaveLength(1)
    dispose()
    await until(() => server.peers.size === 0 && local.sockets.size === 0)
    expect(requests).toEqual([
      { name: "tcpip-forward", bindAddr: "127.0.0.1", bindPort: 18890 },
      { name: "cancel-tcpip-forward", bindAddr: "127.0.0.1", bindPort: 18890 },
    ])
    expect(server.auth).toContain("password")
  }, 20_000)

  test("denied forwarding releases its connection and retries only on the next ensure", async () => {
    await using local = await proxy()
    let attempts = 0
    await using server = await ssh((client) => {
      client.on("request", (accept, reject, name) => {
        if (name !== "tcpip-forward") return accept?.()
        attempts++
        if (attempts === 1) return reject?.()
        accept?.()
      })
    })
    const config = {
      ...server.config,
      network: { mode: "tunnel" as const, local_proxy: local.url, remote_port: 18890 },
    }
    await expect(ensure(config)).rejects.toThrow()
    await until(() => server.peers.size === 0)
    await sleep(50)
    expect(attempts).toBe(1)
    expect(await ensure(config)).toMatchObject({ enabled: true })
    expect(attempts).toBe(2)
  })

  test("connection loss closes active proxy sockets and does not reconnect in the background", async () => {
    await using local = await proxy()
    let attempts = 0
    await using server = await ssh((client) => {
      client.on("request", (accept, _reject, name) => {
        if (name === "tcpip-forward") attempts++
        accept?.()
      })
    })
    const config = {
      ...server.config,
      network: { mode: "tunnel" as const, local_proxy: local.url, remote_port: 18890 },
    }
    const lease = await acquire(config)
    expect(lease.signal?.aborted).toBe(false)
    const client = [...server.peers][0]
    const channel = await forward(client)
    channel.write("active")
    await until(() => local.sockets.size === 1)
    client.end()
    await until(() => local.sockets.size === 0 && server.peers.size === 0)
    expect(lease.signal?.aborted).toBe(true)
    await sleep(50)
    expect(attempts).toBe(1)
    const next = await acquire(config)
    expect(next.signal?.aborted).toBe(false)
    expect(next.signal).not.toBe(lease.signal)
    lease.dispose()
    expect(next.signal?.aborted).toBe(false)
    expect(attempts).toBe(2)
    next.dispose()
    await until(() => server.peers.size === 0)
  })

  test("credential and network revisions cannot reuse an old connection", async () => {
    await using local = await proxy()
    let attempts = 0
    await using server = await ssh((client) => {
      client.on("request", (accept, _reject, name) => {
        if (name === "tcpip-forward") attempts++
        accept?.()
      })
    })
    const config = {
      ...server.config,
      network: { mode: "tunnel" as const, local_proxy: local.url, remote_port: 18890 },
    }
    await ensure(config)
    await expect(ensure({ ...config, password: "revised-invalid-password" })).rejects.toThrow()
    await ensure({ ...config, network: { ...config.network, no_proxy: "changed" } })
    expect(attempts).toBe(2)
    await ensure(config)
    expect(attempts).toBe(3)
  })

  test("instance leases release only their own references and do not close pinned tunnels", async () => {
    await using local = await proxy()
    const requests: string[] = []
    await using server = await ssh((client) => {
      client.on("request", (accept, _reject, name) => {
        requests.push(name)
        accept?.()
      })
    })
    const config = {
      ...server.config,
      network: { mode: "tunnel" as const, local_proxy: local.url, remote_port: 18890 },
    }
    const [first, second] = await Promise.all([acquire(config), acquire(config)])
    expect(first.signal).toBe(second.signal)
    first.dispose()
    first.dispose()
    await sleep(30)
    expect(server.peers.size).toBe(1)
    expect(requests).toEqual(["tcpip-forward"])
    expect(second.signal?.aborted).toBe(false)
    second.dispose()
    expect(second.signal?.aborted).toBe(true)
    await until(() => server.peers.size === 0)
    expect(requests).toEqual(["tcpip-forward", "cancel-tcpip-forward"])
    const third = await acquire(config)
    await ensure(config)
    third.dispose()
    await sleep(30)
    expect(server.peers.size).toBe(1)
    dispose()
    dispose()
    await until(() => server.peers.size === 0)
  })

  test("dispose cancels in-flight registration and permits a fresh ensure", async () => {
    await using local = await proxy()
    const requested = Promise.withResolvers<void>()
    let attempts = 0
    await using server = await ssh((client) => {
      client.on("request", (accept, _reject, name) => {
        if (name !== "tcpip-forward") return accept?.()
        attempts++
        if (attempts > 1) return accept?.()
        requested.resolve()
      })
    })
    const config = {
      ...server.config,
      network: { mode: "tunnel" as const, local_proxy: local.url, remote_port: 18890 },
    }
    const pending = ensure(config)
    await requested.promise
    dispose()
    await expect(pending).rejects.toThrow("disposed")
    await until(() => server.peers.size === 0)
    expect(await ensure(config)).toMatchObject({ enabled: true })
    expect(attempts).toBe(2)
  })

  test("an unreachable local proxy fails before SSH authentication", async () => {
    const local = await proxy()
    const url = local.url
    await local[Symbol.asyncDispose]()
    await using server = await ssh(() => {})
    await expect(
      ensure({ ...server.config, network: { mode: "tunnel", local_proxy: url, remote_port: 18890 } }),
    ).rejects.toThrow()
    expect(server.auth).toEqual([])
  })

  test("dispose closes even when the server never acknowledges unforwarding", async () => {
    await using local = await proxy()
    const requests: string[] = []
    await using server = await ssh((client) => {
      client.on("request", (accept, _reject, name) => {
        requests.push(name)
        if (name === "tcpip-forward") accept?.()
      })
    })
    await ensure({ ...server.config, network: { mode: "tunnel", local_proxy: local.url, remote_port: 18890 } })
    dispose()
    await until(() => server.peers.size === 0)
    expect(requests).toEqual(["tcpip-forward", "cancel-tcpip-forward"])
  })

  test("failed concurrent acquisitions release their references and can be acquired again", async () => {
    await using local = await proxy()
    const requests: string[] = []
    await using server = await ssh((client) => {
      client.on("request", (accept, reject, name) => {
        requests.push(name)
        if (requests.length === 1) return reject?.()
        accept?.()
      })
    })
    const config = {
      ...server.config,
      network: { mode: "tunnel" as const, local_proxy: local.url, remote_port: 18890 },
    }
    const failures = await Promise.allSettled(Array.from({ length: 4 }, () => acquire(config)))
    expect(failures.map((result) => result.status)).toEqual(Array.from({ length: 4 }, () => "rejected"))
    await until(() => server.peers.size === 0)
    expect(requests).toEqual(["tcpip-forward"])
    const lease = await acquire(config)
    expect(lease.signal?.aborted).toBe(false)
    lease.dispose()
    await until(() => server.peers.size === 0)
    expect(lease.signal?.aborted).toBe(true)
    expect(requests).toEqual(["tcpip-forward", "tcpip-forward", "cancel-tcpip-forward"])
  })

  test("refuses channels when the local proxy stops accepting and keeps the SSH lease usable", async () => {
    await using local = await proxy()
    await using server = await ssh((client) => client.on("request", (accept) => accept?.()))
    const lease = await acquire({
      ...server.config,
      network: { mode: "tunnel", local_proxy: local.url, remote_port: 18890 },
    })
    await local[Symbol.asyncDispose]()
    const client = [...server.peers][0]
    const failures = await Promise.allSettled(Array.from({ length: 4 }, () => forward(client)))
    expect(failures.map((result) => result.status)).toEqual(Array.from({ length: 4 }, () => "rejected"))
    expect(lease.signal?.aborted).toBe(false)
    await using replacement = await proxy(undefined, local.port)
    const channel = await forward(client)
    const closed = once(channel, "close")
    channel.resume()
    channel.eof()
    await closed
    await until(() => replacement.sockets.size === 0)
    expect(server.peers.size).toBe(1)
    lease.dispose()
    await until(() => server.peers.size === 0)
  })

  test("process-wide disposal aborts live leases and closes channels with queued writes", async () => {
    const received = Promise.withResolvers<void>()
    await using local = await proxy((socket) => {
      socket.once("data", () => {
        socket.pause()
        received.resolve()
      })
      socket.once("end", () => socket.end())
    })
    const requests: string[] = []
    await using server = await ssh((client) => {
      client.on("request", (accept, _reject, name) => {
        requests.push(name)
        accept?.()
      })
    })
    const lease = await acquire({
      ...server.config,
      network: { mode: "tunnel", local_proxy: local.url, remote_port: 18890 },
    })
    const channel = await forward([...server.peers][0])
    channel.resume()
    expect(channel.write(randomBytes(8 * 1024 * 1024))).toBe(false)
    await received.promise
    expect(channel.writableLength).toBeGreaterThan(0)
    dispose()
    dispose()
    expect(lease.signal?.aborted).toBe(true)
    local.sockets.forEach((socket) => socket.resume())
    await until(() => server.peers.size === 0 && local.sockets.size === 0)
    lease.dispose()
    expect(requests).toEqual(["tcpip-forward", "cancel-tcpip-forward"])
    await sleep(30)
  })
})
