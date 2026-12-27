import { createPrivateKey, generateKeyPairSync } from "node:crypto"
import type { Socket } from "node:net"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

import { describe, expect, test } from "bun:test"
import { Hono } from "hono"
import { basicAuth } from "hono/basic-auth"
import type { Connection } from "ssh2"

import type { OpencodeClient, OpencodeClientConfig } from "@opencode-ai/sdk/v2/client"

import type { RemoteServerConfig } from "../../src/research/remote-server"
import { RemoteServerTable } from "../../src/research/research.sql"
import { Database, eq } from "../../src/storage/db"
import { tmpdir } from "../fixture/fixture"

// The isolated Windows run sets the platform before loading SSH or route modules,
// and keeps it stable throughout connection setup, cancellation, and teardown.
if (process.env.OPENCODE_PROBE_TEST_PLATFORM === "win32") {
  Object.defineProperty(process, "platform", { value: "win32" })
}
const { probe } = await import("../../src/research/windows/probe")
const { ResearchRoutes } = await import("../../src/server/routes/research")

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" })
const secret = "probe-password-must-not-be-reported"

async function api(state?: { unavailable: boolean }) {
  // Load the real app factory without applying backend-only TS path aliases to app sources.
  const {
    createSdkForServer,
  }: {
    createSdkForServer: (
      opts: Omit<OpencodeClientConfig, "baseUrl"> & {
        directory: string
        server: { url: string; username: string; password: string }
      },
    ) => OpencodeClient
  } = await import(new URL("../../../app/src/utils/server.ts", import.meta.url).href)
  const directory = "C:\\Users\\\u7814\u7a76\\\u5b9e\u9a8c"
  const requests: Request[] = []
  const app = new Hono()
    .use(basicAuth({ username: "desktop", password: "desktop-password" }))
    .use(async (c, next) => {
      if (c.req.header("x-opencode-remote-token") !== "probe-token") return c.text("Missing remote token", 401)
      if (decodeURIComponent(c.req.header("x-opencode-directory") ?? "") !== directory) {
        return c.text("Invalid directory", 400)
      }
      if (state?.unavailable) return c.text("Temporarily unavailable", 503)
      return next()
    })
    .route("/research", ResearchRoutes)
  const fetch = (async (request: Request) => {
    requests.push(request)
    return app.fetch(request)
  }) as typeof globalThis.fetch
  const client = createSdkForServer({
    server: { url: "http://desktop.test?token=probe-token", username: "desktop", password: "desktop-password" },
    directory,
    fetch,
    throwOnError: true,
  })
  return { client, requests, directory }
}

async function platform<T>(value: NodeJS.Platform, task: () => T | Promise<T>) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { value })
  try {
    return await task()
  } finally {
    Object.defineProperty(process, "platform", descriptor)
  }
}

async function ssh(opts?: {
  auth?: boolean | "stall"
  sftp?: "denied" | "stall" | "realpath-stall"
  bash?: number | "stall"
  screen?: number
  ready?: () => void
  read?: () => void
}) {
  const peers = new Set<Connection>()
  const sockets = new Set<Socket>()
  const requests: string[] = []
  const { Server } = await import("ssh2")
  const server = new Server({ hostKeys: [key] }, (client) => {
    peers.add(client)
    // Bun may retain the server's half-open transport after SSH EOF.
    const socket = (client as Connection & { _sock: Socket })._sock
    sockets.add(socket)
    socket.once("end", () => socket.destroy())
    socket.once("close", () => sockets.delete(socket))
    client.on("error", () => {})
    client.once("close", () => peers.delete(client))
    client.on("authentication", (ctx) => {
      if (opts?.auth === "stall") return
      if (opts?.auth !== false && ctx.method === "password" && ctx.password === secret) return ctx.accept()
      ctx.reject(["password"])
    })
    client.on("ready", () => {
      client.on("request", (_accept, reject, name) => {
        requests.push(name)
        reject?.()
      })
      client.on("tcpip", (_accept, reject) => {
        requests.push("tcpip")
        reject()
      })
      client.on("session", (accept) => {
        const session = accept()
        session.on("pty", (_accept, reject) => {
          requests.push("pty")
          reject?.()
        })
        session.on("sftp", (accept, reject) => {
          requests.push("sftp")
          opts?.ready?.()
          if (opts?.sftp === "denied") return reject()
          if (opts?.sftp === "stall") return
          const sftp = accept()
          sftp.on("error", () => {})
          sftp.on("REALPATH", (id, file) => {
            requests.push(`realpath:${file}`)
            opts?.read?.()
            if (opts?.sftp === "realpath-stall") return
            sftp.name(id, [
              {
                filename: "/home/probe",
                longname: "/home/probe",
                attrs: { mode: 0o40755, uid: 1000, gid: 1000, size: 0, atime: 0, mtime: 0 },
              },
            ])
          })
        })
        session.on("exec", (accept, _reject, info) => {
          requests.push(info.command)
          const channel = accept()
          channel.on("error", () => {})
          const code = info.command.includes("command -v screen") ? (opts?.screen ?? 0) : (opts?.bash ?? 0)
          channel.write(secret)
          channel.stderr.write(secret)
          if (code === "stall") return
          channel.exit(code)
          channel.end()
        })
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected a local TCP listener")
  return {
    requests,
    async config(dir: string): Promise<RemoteServerConfig> {
      const file = path.join(dir, "config")
      await Bun.write(
        file,
        `Host probe\n  HostName 127.0.0.1\n  Port ${address.port}\n  User probe\n  IdentityFile none\n  IdentityAgent none\n  PreferredAuthentications password\n`,
      )
      return { mode: "ssh_config", host_alias: "probe", ssh_config_path: file, password: secret }
    },
    async [Symbol.asyncDispose]() {
      try {
        const deadline = Date.now() + 2000
        while (sockets.size && Date.now() < deadline) await sleep(10)
        expect(sockets.size).toBe(0)
        expect(peers.size).toBe(0)
      } finally {
        sockets.forEach((socket) => socket.destroy())
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  }
}

describe.skipIf(process.platform === "win32")("research.windows.probe platform guards", () => {
  for (const value of ["linux", "darwin"] as const) {
    test(`${value} skips configuration, networking, and server lookup`, async () => {
      const config: RemoteServerConfig = {
        mode: "direct",
        get address(): string {
          throw new Error("Configuration must not be read")
        },
        port: 22,
        user: "unused",
      }
      await platform(value, async () => {
        const http = await api()
        expect(await probe(config)).toEqual({ supported: false, ok: null, stages: [] })
        const support = await http.client.research.server.probeSupport()
        expect(support.data).toEqual({ supported: false })
        const result = await http.client.research.server.probe({ serverId: "does-not-exist" })
        expect(result.response.status).toBe(200)
        expect(result.data).toEqual({ supported: false, ok: null, stages: [] })
        expect(http.requests.map((request) => request.method)).toEqual(["GET", "POST"])
        expect(
          http.requests.every(
            (request) => request.headers.get("x-opencode-directory") === encodeURIComponent(http.directory),
          ),
        ).toBe(true)
      })
    })
  }

  test("Windows runtime and probe integrations in a fresh process", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, OPENCODE_PROBE_TEST_PLATFORM: "win32" },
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
  }, 30_000)
})

test("authenticated SDK capability checks preserve Unicode paths and report auth errors instead of unsupported", async () => {
  const http = await api()
  await expect(
    http.client.research.server.probeSupport(undefined, {
      headers: { Authorization: `Basic ${btoa("desktop:incorrect")}` },
      throwOnError: true,
    }),
  ).rejects.toBe("Unauthorized")
  await expect(
    http.client.research.server.probeSupport(undefined, {
      headers: { "x-opencode-remote-token": "incorrect" },
      throwOnError: true,
    }),
  ).rejects.toBe("Missing remote token")
  const support = await http.client.research.server.probeSupport()
  expect(support.data).toEqual({ supported: process.platform === "win32" })
  expect(http.requests.map((request) => request.url)).toEqual(
    Array(3).fill("http://desktop.test/research/server/probe"),
  )
  expect(http.requests[2].headers.get("Authorization")).toBe(`Basic ${btoa("desktop:desktop-password")}`)
  expect(http.requests[2].headers.get("x-opencode-directory")).toBe(encodeURIComponent(http.directory))
})

test("retrying unavailable SDK capability checks never starts a remote probe", async () => {
  const state = { unavailable: true }
  const http = await api(state)
  await expect(http.client.research.server.probeSupport(undefined, { throwOnError: true })).rejects.toBe(
    "Temporarily unavailable",
  )
  state.unavailable = false
  expect((await http.client.research.server.probeSupport()).data).toEqual({ supported: process.platform === "win32" })
  expect(http.requests.map((request) => request.method)).toEqual(["GET", "GET"])
})

describe.skipIf(process.platform !== "win32")("research.windows.probe", () => {
  test("loads the patched SSH library without native crypto addons or a connection", async () => {
    const ssh = await import("ssh2")
    expect(typeof ssh.Client).toBe("function")
    const crypto = await import(import.meta.resolve("ssh2/lib/protocol/crypto.js"))
    expect(crypto.bindingAvailable).toBe(false)
  })

  test("a standalone Windows runtime loads patched ssh2 without external addons", async () => {
    await using tmp = await tmpdir()
    const entry = path.join(tmp.path, "health.ts")
    await Bun.write(
      entry,
      `Object.defineProperty(process, "platform", { value: "win32" })
const ssh = await import(${JSON.stringify(fileURLToPath(import.meta.resolve("ssh2")))})
if (typeof ssh.Client !== "function") throw new Error("SSH backend did not load")
const backend = await import(${JSON.stringify(fileURLToPath(import.meta.resolve("ssh2/lib/protocol/crypto.js")))})
if (backend.bindingAvailable) throw new Error("Expected the patched JavaScript crypto backend")
console.log("Windows SSH/SFTP backend ready")
`,
    )
    const file = path.join(tmp.path, "health.exe")
    const build = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      compile: { outfile: file, autoloadBunfig: false, autoloadDotenv: false },
    })
    expect(build.success).toBe(true)
    const child = Bun.spawn([file], { cwd: tmp.path, stdout: "pipe", stderr: "pipe", timeout: 5000 })
    const [code, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, errors }).toEqual({ code: 0, errors: "" })
    expect(output.trim()).toBe("Windows SSH/SFTP backend ready")
  }, 20_000)

  test("Windows capability detection needs no server or credentials", async () => {
    const result = await ResearchRoutes.request("/server/probe")
    expect(await result.json()).toEqual({ supported: true })
  })

  test("invalid SSH configuration returns a fixed message without exposing file contents", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "config")
    await Bun.write(file, `Host probe\n  UnsupportedDirective ${secret}\n`)
    const result = await probe({ mode: "ssh_config", host_alias: "probe", ssh_config_path: file })
    expect(result.ok).toBe(false)
    expect(result.stages[0]).toMatchObject({ name: "config", status: "failed" })
    expect(result.stages.slice(1).every((stage) => stage.status === "untested")).toBe(true)
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(JSON.stringify(result)).not.toContain(file)
  })

  test("an already cancelled probe does not inspect configuration or report success", async () => {
    const result = await probe(
      { mode: "direct", address: "unused", port: 22, user: "unused" },
      { signal: AbortSignal.abort(new Error(secret)) },
    )
    expect(result.ok).toBe(false)
    expect(result.stages.every((stage) => stage.status === "untested")).toBe(true)
    expect(JSON.stringify(result)).not.toContain(secret)
  })

  test("a missing ProxyCommand explains the executable name and PATH without leaking arguments", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "config")
    await Bun.write(
      file,
      `Host probe\n  HostName private.invalid\n  ProxyCommand opencode-missing-${secret}.exe --password ${secret}\n  IdentityFile none\n  IdentityAgent none\n`,
    )
    const result = await probe({ mode: "ssh_config", host_alias: "probe", ssh_config_path: file, password: secret })
    expect(result.ok).toBe(false)
    expect(result.stages.find((stage) => stage.name === "dns")?.status).toBe("untested")
    expect(result.stages.find((stage) => stage.name === "ssh")).toMatchObject({
      status: "failed",
      message:
        "ProxyCommand executable was not found. Check its first executable name and Windows PATH (for example, ssh.exe or ncat.exe), or use an absolute executable path.",
    })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(JSON.stringify(result)).not.toContain("private.invalid")
  })

  test("encrypted identities explain agent unlocking without exposing the passphrase", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "config")
    const identity = path.join(tmp.path, "identity")
    await Bun.write(
      identity,
      createPrivateKey(key).export({ type: "pkcs1", format: "pem", cipher: "aes-256-cbc", passphrase: secret }),
    )
    await Bun.write(
      file,
      `Host probe\n  HostName 127.0.0.1\n  Port 1\n  IdentityFile "${identity}"\n  IdentityAgent none\n  PreferredAuthentications publickey\n`,
    )
    const result = await probe({ mode: "ssh_config", host_alias: "probe", ssh_config_path: file, password: secret })
    expect(result.ok).toBe(false)
    expect(result.stages.find((stage) => stage.name === "ssh")?.message).toContain("Unlock it in an OpenSSH agent")
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(JSON.stringify(result)).not.toContain(identity)
  })

  test.each(["Match exec", "CertificateFile", "CanonicalizeHostname"])(
    "unsupported %s has a useful, fixed configuration diagnostic",
    async (directive) => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "config")
      await Bun.write(file, `Host probe\n${directive} ${secret}\n`)
      const result = await probe({ mode: "ssh_config", host_alias: "probe", ssh_config_path: file })
      expect(result.ok).toBe(false)
      expect(result.stages[0].status).toBe("failed")
      expect(result.stages[0].message).toContain("does not support")
      expect(JSON.stringify(result)).not.toContain(secret)
    },
  )

  test("checks SSH, read-only SFTP readiness, bash, and screen without PTY or forwarding", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh()
    const config = await server.config(tmp.path)
    const result = await probe(config)
    expect(result.supported).toBe(true)
    expect(result.ok).toBe(true)
    expect(result.stages.map((stage) => [stage.name, stage.status])).toEqual([
      ["config", "passed"],
      ["dns", "passed"],
      ["ssh", "passed"],
      ["sftp", "passed"],
      ["bash", "passed"],
      ["screen", "passed"],
      ["pty", "untested"],
      ["forward", "untested"],
    ])
    expect(server.requests).toEqual([
      "sftp",
      "realpath:.",
      "bash -lc 'command -v bash >/dev/null 2>&1'",
      "bash -lc 'command -v screen >/dev/null 2>&1'",
    ])
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(JSON.stringify(result)).not.toContain(tmp.path)
  })

  test.each([true, false])(
    "authenticated SDK probing with Unicode cwd preserves a saved server, SSH auth=%s",
    async (auth) => {
      await using tmp = await tmpdir()
      await using server = await ssh({ auth })
      const http = await api()
      const config = await server.config(tmp.path)
      expect((await http.client.research.server.probeSupport()).data).toEqual({ supported: true })
      const saved = await http.client.research.server.create({ config }, { throwOnError: true })
      const id = saved.data.id
      expect(saved.response.status).toBe(200)
      const before = Database.use((db) => db.select().from(RemoteServerTable).where(eq(RemoteServerTable.id, id)).get())
      try {
        const response = await http.client.research.server.probe({ serverId: id }, { throwOnError: true })
        expect(response.response.status).toBe(200)
        const result = response.data
        expect(result.ok).toBe(auth)
        expect(result.stages.find((stage) => stage.name === "ssh")?.status).toBe(auth ? "passed" : "failed")
        expect(result.stages.find((stage) => stage.name === "sftp")?.status).toBe(auth ? "passed" : "untested")
        expect(http.requests.map((request) => request.method)).toEqual(["GET", "POST", "POST"])
        if (!auth) {
          expect(result.stages.find((stage) => stage.name === "ssh")?.message).toContain("authentication was rejected")
          expect(server.requests).toEqual([])
        }
        expect(JSON.stringify(result)).not.toContain(secret)
        expect(
          Database.use((db) => db.select().from(RemoteServerTable).where(eq(RemoteServerTable.id, id)).get()),
        ).toEqual(before)
      } finally {
        Database.use((db) => db.delete(RemoteServerTable).where(eq(RemoteServerTable.id, id)).run())
      }
    },
  )

  test("denied SFTP and missing screen are failed stages, not unsupported capabilities", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh({ sftp: "denied", screen: 1 })
    const config = await server.config(tmp.path)
    const result = await probe(config)
    expect(result.ok).toBe(false)
    expect(result.stages.find((stage) => stage.name === "sftp")?.status).toBe("failed")
    expect(result.stages.find((stage) => stage.name === "bash")?.status).toBe("passed")
    expect(result.stages.find((stage) => stage.name === "screen")?.status).toBe("failed")
    expect(JSON.stringify(result)).not.toContain(secret)
  })

  test("SSH authentication has a deadline even when the server never replies", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh({ auth: "stall" })
    const result = await probe(await server.config(tmp.path), { timeout: 700 })
    expect(result.ok).toBe(false)
    const stage = result.stages.find((stage) => stage.name === "ssh")
    expect(stage?.status).toBe("failed")
    // The transport deadline and the probe deadline can fire in either order.
    expect(stage?.message).toContain("timed out")
    expect(server.requests).toEqual([])
  })

  test("SFTP readiness has a deadline even when the subsystem never replies", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh({ sftp: "stall" })
    const config = await server.config(tmp.path)
    const result = await probe(config, { timeout: 700 })
    expect(result.ok).toBe(false)
    expect(result.stages.find((stage) => stage.name === "sftp")).toMatchObject({
      status: "failed",
      message: "Operation timed out after 700 ms.",
    })
    expect(result.stages.find((stage) => stage.name === "screen")?.status).toBe("passed")
  })

  test("remote commands have a deadline and dependent checks remain untested", async () => {
    await using tmp = await tmpdir()
    await using server = await ssh({ bash: "stall" })
    const config = await server.config(tmp.path)
    const result = await probe(config, { timeout: 700 })
    expect(result.ok).toBe(false)
    const stage = result.stages.find((stage) => stage.name === "bash")
    expect(stage?.status).toBe("failed")
    expect(stage?.message).toContain("timed out")
    expect(result.stages.find((stage) => stage.name === "screen")?.status).toBe("untested")
  })

  test("cancellation stops further checks and closes the pending SFTP connection", async () => {
    await using tmp = await tmpdir()
    const controller = new AbortController()
    await using server = await ssh({ sftp: "stall", ready: () => controller.abort(new Error(secret)) })
    const config = await server.config(tmp.path)
    const result = await probe(config, { signal: controller.signal })
    expect(result.ok).toBe(false)
    expect(result.stages.find((stage) => stage.name === "sftp")).toMatchObject({
      status: "failed",
      message: "Probe cancelled.",
    })
    expect(result.stages.find((stage) => stage.name === "bash")?.status).toBe("untested")
    expect(server.requests).toEqual(["sftp"])
    expect(JSON.stringify(result)).not.toContain(secret)
  })

  test("the route's readonly request signal cancels SFTP and leaves saved configuration unchanged", async () => {
    await using tmp = await tmpdir()
    const controller = new AbortController()
    const http = await api()
    await using server = await ssh({ sftp: "realpath-stall", read: () => controller.abort(new Error(secret)) })
    const config = JSON.stringify(await server.config(tmp.path))
    const id = crypto.randomUUID()
    Database.use((db) => db.insert(RemoteServerTable).values({ id, config }).run())
    try {
      const response = await http.client.research.server.probe(
        { serverId: id },
        { signal: controller.signal, throwOnError: true },
      )
      expect(response.response.status).toBe(200)
      expect(http.requests[0].signal.aborted).toBe(true)
      const result = response.data
      expect(result.ok).toBe(false)
      expect(result.stages.find((stage) => stage.name === "sftp")).toMatchObject({
        status: "failed",
        message: "Probe cancelled.",
      })
      expect(server.requests).toEqual(["sftp", "realpath:."])
      expect(JSON.stringify(result)).not.toContain(secret)
      expect(
        Database.use((db) => db.select().from(RemoteServerTable).where(eq(RemoteServerTable.id, id)).get())?.config,
      ).toBe(config)
    } finally {
      Database.use((db) => db.delete(RemoteServerTable).where(eq(RemoteServerTable.id, id)).run())
    }
  })
})
