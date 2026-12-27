import { generateKeyPairSync } from "node:crypto"
import type { Socket } from "node:net"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { plugin } from "bun"
import { afterAll, describe, expect, test } from "bun:test"
import type { Connection, ServerChannel } from "ssh2"

import type { RemoteServerConfig } from "../../src/research/remote-server"
import { tmpdir } from "../fixture/fixture"

const platform = process.env.OPENCODE_ROUTING_TEST_PLATFORM

// Only children change platform or install module guards, before importing any entrypoint.
if (!platform) {
  describe("research.windows.routing subprocesses", () => {
    for (const value of ["win32", "linux", "darwin"] as const) {
      test.skipIf(process.platform === "win32" && value !== "win32")(
        `${value} entrypoints in a fresh process`,
        async () => {
          const child = Bun.spawn([process.execPath, "test", import.meta.path], {
            env: { ...process.env, OPENCODE_ROUTING_TEST_PLATFORM: value },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 25_000,
          })
          const [code, output, errors] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ])
          expect({ code, failures: code ? output + errors : "" }).toEqual({ code: 0, failures: "" })
        },
        30_000,
      )
    }
  })
}

if (platform) {
  if (!["win32", "linux", "darwin"].includes(platform)) throw new Error(`Invalid test platform: ${platform}`)
  Object.defineProperty(process, "platform", { value: platform })
  // A mistaken Windows fallback must not succeed through installed ssh/sshpass/bash/rsync binaries.
  if (platform === "win32") process.env.PATH = ""

  const loaded: string[] = []
  const native: string[] = []
  const blocked = "Local PTY import blocked by routing test"
  plugin({
    name: "windows-routing-isolation",
    setup(build) {
      if (platform !== "win32") {
        build.onLoad({ filter: /[\\/]research[\\/]windows[\\/]/ }, (args) => {
          loaded.push(args.path)
          throw new Error(`Windows backend loaded on ${platform}: ${args.path}`)
        })
      }
      build.onLoad({ filter: /[\\/]bun-pty[\\/]/ }, (args) => {
        native.push(args.path)
        throw new Error(blocked)
      })
    },
  })

  const { Instance } = await import("../../src/project/instance")
  const [{ SshTool }, runner, sync, tunnel, { Pty }, { Database, eq }, { RemoteServerTable }] = await Promise.all([
    import("../../src/tool/ssh"),
    import("../../src/research/remote-task-runner"),
    import("../../src/research/remote-code-sync"),
    import("../../src/research/ssh-tunnel"),
    import("../../src/pty"),
    import("../../src/storage/db"),
    import("../../src/research/research.sql"),
  ])

  afterAll(() => {
    if (platform !== "win32") expect(loaded).toEqual([])
    if (platform === "win32") expect(native).toEqual([])
  })

  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" })
  const secret = "routing-password"

  async function ssh(dir: string, setup: (client: Connection) => void = () => {}) {
    const sockets = new Set<Socket>()
    const attempts: string[] = []
    const { Server } = await import("ssh2")
    const server = new Server({ hostKeys: [key] }, (client) => {
      const socket = Reflect.get(client, "_sock") as Socket
      sockets.add(socket)
      socket.once("end", () => socket.destroy())
      socket.once("close", () => sockets.delete(socket))
      client.on("error", () => {})
      client.on("authentication", (ctx) => {
        attempts.push(ctx.method)
        if (ctx.method === "password" && ctx.username === "routing" && ctx.password === secret) return ctx.accept()
        ctx.reject(["password"])
      })
      client.on("ready", () => setup(client))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Expected a local TCP listener")
    const file = path.join(dir, "config")
    await Bun.write(
      file,
      `Host routing\n  HostName 127.0.0.1\n  Port ${address.port}\n  User routing\n  IdentityFile none\n  IdentityAgent none\n  PreferredAuthentications password\n`,
    )
    return {
      attempts,
      config: {
        mode: "ssh_config",
        host_alias: "routing",
        ssh_config_path: file,
        ...(platform === "win32" ? { password: secret } : {}),
        network: { mode: "direct" },
      } satisfies RemoteServerConfig,
      async [Symbol.asyncDispose]() {
        try {
          const deadline = Date.now() + 2000
          while (sockets.size && Date.now() < deadline) await sleep(10)
          expect(sockets.size).toBe(0)
        } finally {
          sockets.forEach((socket) => socket.destroy())
          await new Promise<void>((resolve) => server.close(() => resolve()))
        }
      },
    }
  }

  function saved(config: RemoteServerConfig) {
    const id = crypto.randomUUID()
    Database.use((db) =>
      db
        .insert(RemoteServerTable)
        .values({ id, config: JSON.stringify(config) })
        .run(),
    )
    return {
      id,
      [Symbol.dispose]() {
        Database.use((db) => db.delete(RemoteServerTable).where(eq(RemoteServerTable.id, id)).run())
      },
    }
  }

  function context(updates: { metadata?: Record<string, unknown> }[] = []) {
    return {
      sessionID: "session",
      messageID: "message",
      agent: "build",
      abort: new AbortController().signal,
      messages: [],
      metadata(input: { metadata?: Record<string, unknown> }) {
        updates.push(input)
      },
      async ask() {},
    }
  }

  describe(`research.windows.routing ${platform}`, () => {
    test("disabled and default networking need neither credentials nor an Instance", async () => {
      const config: RemoteServerConfig = {
        mode: "direct",
        get address(): string {
          throw new Error("Disabled networking must not inspect connection configuration")
        },
        port: 22,
        user: "unused",
      }
      expect(await tunnel.ensureTunnel(config)).toEqual({ enabled: false })
      Object.defineProperty(config, "network", { value: { mode: "direct" } })
      expect(await tunnel.ensureTunnel(config)).toEqual({ enabled: false })
    })

    test.skipIf(platform === "win32")("legacy entrypoints never load a Windows backend", async () => {
      await using tmp = await tmpdir()
      await using server = await ssh(tmp.path)
      using row = saved(server.config)
      const tool = await SshTool.init()
      const result = await tool.execute(
        { server: row.id, command: "pwd", description: "Checks legacy SSH routing", timeout: 3000 },
        context(),
      )
      expect(result.metadata.exit).toBe(255)
      expect(result.output).toContain("Permission denied")
      const task = await runner.readRemoteTaskLog({ server: server.config, logPath: "/unused/task.log" })
      expect(task).toMatchObject({ ok: false, code: 255 })
      expect(task.output).toContain("Permission denied")
      const synced = await sync.syncCodeToRemote({
        server: server.config,
        codePath: tmp.path,
        remoteCodePath: "/unused/code",
        timeout: 3000,
      })
      expect(synced).toMatchObject({ ok: false, code: 255 })
      expect(synced.output).toContain("Permission denied")
      expect(server.attempts.filter((method) => method === "none")).toHaveLength(3)
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          try {
            // Do not load a Darwin native PTY on Linux; reaching this import proves the legacy route.
            await expect(Pty.createRemote({ serverId: row.id })).rejects.toThrow(blocked)
            expect(native).toHaveLength(1)
          } finally {
            await Instance.dispose()
          }
        },
      })
      expect(loaded).toEqual([])
    })

    test.skipIf(platform !== "win32")("SshTool accepts saved IDs and JSON through real exec channels", async () => {
      await using tmp = await tmpdir()
      const commands: string[] = []
      await using server = await ssh(tmp.path, (client) => {
        client.on("session", (accept) => {
          accept().on("exec", (accept, _reject, info) => {
            commands.push(info.command)
            const channel = accept()
            channel.write("routing stdout\n")
            channel.stderr.write("routing stderr\n")
            channel.exit(7)
            channel.end()
          })
        })
      })
      using row = saved(server.config)
      const tool = await SshTool.init()
      for (const target of [row.id, JSON.stringify(server.config)]) {
        const updates: { metadata?: Record<string, unknown> }[] = []
        const result = await tool.execute(
          {
            server: target,
            command: "printf 'routing command'",
            description: "Checks Windows SSH routing",
            timeout: 3000,
          },
          context(updates),
        )
        expect(result.output).toContain("routing stdout\n")
        expect(result.output).toContain("routing stderr\n")
        expect(result.metadata).toMatchObject({ exit: 7, server: "routing", description: "Checks Windows SSH routing" })
        expect(result.metadata.remoteServerId).toBe(target === row.id ? row.id : undefined)
        expect(updates[0].metadata?.output).toBe("")
        expect(updates.at(-1)?.metadata?.output).toBe(result.output)
        expect(JSON.stringify({ result, updates })).not.toContain(secret)
      }
      expect(commands).toEqual(["printf 'routing command'", "printf 'routing command'"])
      expect(server.attempts).toEqual(["password", "password"])
    })

    test.skipIf(platform !== "win32")("remote task helpers send generated scripts to bash -s stdin", async () => {
      await using tmp = await tmpdir()
      const requests: { command: string; stdin: string }[] = []
      await using server = await ssh(tmp.path, (client) => {
        client.on("session", (accept) => {
          accept().on("exec", (accept, _reject, info) => {
            const request = { command: info.command, stdin: "" }
            requests.push(request)
            const channel = accept()
            channel.on("data", (chunk: Buffer) => (request.stdin += chunk.toString()))
            channel.once("end", () => {
              channel.write("task response")
              channel.exit(0)
              channel.end()
            })
          })
        })
      })
      const input = {
        server: server.config,
        taskId: "task-routing",
        remoteRoot: "/remote/root",
        screenName: "openresearch-routing",
        command: "printf 'first\\n'\nprintf 'EOF\\n'",
      }
      const started = await runner.startRemoteTask(input)
      expect(started).toMatchObject({ ok: true, code: 0, output: "task response" })
      const inspected = { server: server.config, screenName: input.screenName, ...started }
      expect(await runner.inspectRemoteTask(inspected)).toEqual({ ok: true, code: 0, output: "task response" })
      expect(requests).toEqual([
        { command: "bash -s", stdin: runner.startRemoteTaskScript(input) },
        { command: "bash -s", stdin: runner.inspectRemoteTaskScript(inspected) },
      ])
    })

    test.skipIf(platform !== "win32")("remote task helpers reject truncated inspection markers", async () => {
      await using tmp = await tmpdir()
      const markers = "__SCREEN__\nstopped\n__TARGET__\npresent\n__EXIT__\n0\n__TAIL__\nEXIT_CODE:0\n"
      const input = {
        logPath: "/remote/task.log",
        screenName: "openresearch-routing",
        exitPath: "/remote/exit",
        pendingPath: "/remote/exit.pending",
      }
      const requests: string[] = []
      await using server = await ssh(tmp.path, (client) => {
        client.on("session", (accept) => {
          accept().on("exec", (accept, _reject, info) => {
            requests.push(info.command)
            const channel = accept()
            channel.on("error", () => {})
            channel.resume()
            channel.once("end", () => {
              // Valid markers in the retained tail must not turn a truncated response into success.
              channel.write((requests.length === 1 ? "x".repeat(4 * 1024 * 1024) + "\n" : "") + markers, () => {
                channel.exit(0)
                channel.end()
              })
            })
          })
        })
      })
      const result = await runner.inspectRemoteTask({ server: server.config, ...input })
      expect(result).toMatchObject({ ok: false, code: 1 })
      expect(result.output).toContain("output limit")
      expect(result.output).toContain("task state is unknown")
      expect(result.output).not.toContain("__SCREEN__")
      expect(result.output).not.toContain("EXIT_CODE:0")
      expect(result.output.length).toBeLessThan(1024)
      expect(await runner.inspectRemoteTask({ server: server.config, ...input })).toEqual({
        ok: true,
        code: 0,
        output: markers,
      })
      expect(requests).toEqual(["bash -s", "bash -s"])
    })

    test.skipIf(platform !== "win32")("code sync requests SFTP instead of shell or rsync", async () => {
      await using tmp = await tmpdir()
      const requests: string[] = []
      await using server = await ssh(tmp.path, (client) => {
        client.on("session", (accept) => {
          const session = accept()
          session.on("sftp", (_accept, reject) => {
            requests.push("sftp")
            reject()
          })
          session.on("exec", (_accept, reject, info) => {
            requests.push(info.command)
            reject()
          })
        })
      })
      const result = await sync.syncCodeToRemote({
        server: server.config,
        codePath: tmp.path,
        remoteCodePath: "/remote/code",
        timeout: 3000,
      })
      expect(requests).toEqual(["sftp"])
      expect(result).toMatchObject({ ok: false, code: 1, remoteCodePath: "/remote/code", server: "routing" })
      expect(result.output).toContain("Unable to start subsystem")
    })

    test.skipIf(platform !== "win32")(
      "ensureTunnel registers forwarding and releases it with the Instance",
      async () => {
        await using tmp = await tmpdir()
        const requests: { name: string; bindAddr: string; bindPort: number }[] = []
        const cancelled = Promise.withResolvers<void>()
        await using server = await ssh(tmp.path, (client) => {
          client.on("request", (accept, _reject, name, info) => {
            requests.push({ name, ...info })
            accept?.()
            if (name === "cancel-tcpip-forward") cancelled.resolve()
          })
        })
        const proxy = Bun.listen({
          hostname: "127.0.0.1",
          port: 0,
          socket: {
            data() {},
            open(socket) {
              socket.end()
            },
          },
        })
        try {
          await Instance.provide({
            directory: tmp.path,
            fn: async () => {
              try {
                const config = {
                  ...server.config,
                  network: { mode: "tunnel" as const, local_proxy: `127.0.0.1:${proxy.port}`, remote_port: 18890 },
                }
                const result = await tunnel.ensureTunnel(config)
                expect(result).toEqual({
                  enabled: true,
                  pid: null,
                  env: {
                    http_proxy: "http://127.0.0.1:18890",
                    https_proxy: "http://127.0.0.1:18890",
                    no_proxy: "localhost,127.0.0.1",
                  },
                })
                expect(await tunnel.ensureTunnel(config)).toEqual(result)
                expect(requests).toEqual([{ name: "tcpip-forward", bindAddr: "127.0.0.1", bindPort: 18890 }])
              } finally {
                await Instance.dispose()
              }
            },
          })
          await cancelled.promise
          expect(requests.map((request) => request.name)).toEqual(["tcpip-forward", "cancel-tcpip-forward"])
        } finally {
          proxy.stop(true)
        }
      },
    )

    test.skipIf(platform !== "win32")(
      "remote terminals use a real channel without a PID or local PTY import",
      async () => {
        await using tmp = await tmpdir()
        const opened = Promise.withResolvers<ServerChannel>()
        const terminal = Promise.withResolvers<{ term: string; cols: number; rows: number }>()
        const resized = Promise.withResolvers<{ cols: number; rows: number }>()
        const input = Promise.withResolvers<string>()
        await using server = await ssh(tmp.path, (client) => {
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
              channel.on("error", () => {})
              channel.once("data", (chunk: Buffer) => input.resolve(chunk.toString()))
              channel.write("remote banner\r\n")
              opened.resolve(channel)
            })
          })
        })
        using row = saved(server.config)
        await Instance.provide({
          directory: tmp.path,
          fn: async () => {
            try {
              const info = await Pty.createRemote({ serverId: row.id, title: "Routing terminal" })
              expect(info).toMatchObject({
                type: "remote",
                title: "Routing terminal",
                remote_server_id: row.id,
                command: "ssh",
              })
              expect(info.pid).toBeUndefined()
              expect(JSON.parse(JSON.stringify(info))).not.toHaveProperty("pid")
              expect(await terminal.promise).toMatchObject({ term: "xterm-256color", cols: 80, rows: 24 })
              expect((await Pty.wait({ id: info.id, pattern: "remote banner", timeoutMs: 2000 }))?.output).toBe(
                "remote banner\r\n",
              )
              Pty.write(info.id, "input\r")
              expect(await input.promise).toBe("input\r")
              await Pty.update(info.id, { size: { cols: 132, rows: 43 } })
              expect(await resized.promise).toMatchObject({ cols: 132, rows: 43 })
              const channel = await opened.promise
              const closed = Promise.withResolvers<void>()
              channel.once("close", closed.resolve)
              await Pty.remove(info.id)
              await closed.promise
              expect(Pty.get(info.id)).toBeUndefined()
              expect(native).toEqual([])
            } finally {
              await Instance.dispose()
            }
          },
        })
      },
    )
  })
}
