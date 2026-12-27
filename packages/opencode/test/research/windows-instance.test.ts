import { generateKeyPairSync } from "node:crypto"
import { createServer, type Socket } from "node:net"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { afterEach, describe, expect, test } from "bun:test"
import { Server, type Connection } from "ssh2"

import { Instance } from "../../src/project/instance"
import type { RemoteServerConfig } from "../../src/research/remote-server"
import { ensure } from "../../src/research/windows/instance"
import { acquire, dispose, identity } from "../../src/research/windows/tunnel"
import { tmpdir } from "../fixture/fixture"

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" })

async function fixture() {
  const peers = new Set<Connection>()
  const sockets = new Set<Socket>()
  const bound = new Map<number, Connection>()
  const requests: string[] = []
  const state = { password: "instance-password", stalled: false, cancel: undefined as (() => void) | undefined }
  const server = new Server({ hostKeys: [key] }, (client) => {
    const socket = Reflect.get(client, "_sock") as Socket
    sockets.add(socket)
    peers.add(client)
    socket.once("close", () => sockets.delete(socket))
    client.on("error", () => {})
    client.once("close", () => {
      peers.delete(client)
      bound.forEach((owner, port) => {
        if (owner === client) bound.delete(port)
      })
    })
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "instance" && ctx.password === state.password)
        return ctx.accept()
      ctx.reject(["password"])
    })
    client.on("ready", () => {
      client.on("request", (accept, reject, name, info) => {
        requests.push(name)
        if (name === "tcpip-forward") {
          // A real SSH daemon cannot bind this endpoint twice, even on different connections.
          if (bound.has(info.bindPort)) return reject?.()
          bound.set(info.bindPort, client)
          accept?.()
          return
        }
        state.cancel = () => {
          if (bound.get(info.bindPort) === client) bound.delete(info.bindPort)
          accept?.()
        }
        if (!state.stalled) state.cancel()
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected TCP listener")
  const proxy = createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.once("close", () => sockets.delete(socket))
    socket.resume()
  })
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
  const local = proxy.address()
  if (!local || typeof local === "string") throw new Error("Expected TCP listener")
  return {
    state,
    peers,
    bound,
    requests,
    config: {
      mode: "direct",
      address: "127.0.0.1",
      port: address.port,
      user: "instance",
      password: state.password,
      network: { mode: "tunnel", local_proxy: `http://127.0.0.1:${local.port}`, remote_port: 18890 },
    } satisfies RemoteServerConfig,
    async [Symbol.asyncDispose]() {
      sockets.forEach((socket) => socket.destroy())
      await Promise.all([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => proxy.close(() => resolve())),
      ])
    },
  }
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for tunnel lifecycle")
    await sleep(10)
  }
}

afterEach(async () => {
  await Instance.disposeAll()
  await dispose()
})

describe("research.windows.instance", () => {
  test("metadata and object property order do not change transport identity or acquire extra instance references", async () => {
    await using tmp = await tmpdir()
    await using server = await fixture()
    const config = {
      ...server.config,
      resource_root: "/changed",
      wandb_api_key: "metadata-secret",
      wandb_project_name: "changed",
      network: { remote_port: 18890, local_proxy: server.config.network.local_proxy, mode: "tunnel" as const },
    }
    expect(await identity(config)).toEqual(await identity(server.config))
    expect(JSON.stringify(await identity(config))).not.toContain(server.config.password)
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const results = await Promise.all(Array.from({ length: 12 }, (_, i) => ensure(i % 2 ? config : server.config)))
        expect(results.every((result) => result.enabled)).toBe(true)
        expect(server.requests).toEqual(["tcpip-forward"])
        expect(server.bound.size).toBe(1)
        await Instance.dispose()
      },
    })
    await until(() => server.peers.size === 0)
    expect(server.requests).toEqual(["tcpip-forward", "cancel-tcpip-forward"])
  })

  test("concurrent stale-cache observers share one reconnection and instance disposal releases its only reference", async () => {
    await using tmp = await tmpdir()
    await using server = await fixture()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await ensure(server.config)
        server.peers.forEach((client) => client.end())
        await until(() => server.peers.size === 0)
        const results = await Promise.all(Array.from({ length: 24 }, () => ensure(server.config)))
        expect(results.every((result) => result.enabled)).toBe(true)
        expect(server.requests).toEqual(["tcpip-forward", "tcpip-forward"])
        expect(server.peers.size).toBe(1)
        await Instance.dispose()
      },
    })
    await until(() => server.peers.size === 0)
    expect(server.bound.size).toBe(0)
    expect(server.requests).toEqual(["tcpip-forward", "tcpip-forward", "cancel-tcpip-forward"])
  })

  test("direct and SSH-config aliases share the resolved endpoint's remote-port reservation", async () => {
    await using tmp = await tmpdir()
    await using server = await fixture()
    const file = path.join(tmp.path, "ssh_config")
    await Bun.write(
      file,
      `Host alias\n  HostName 127.0.0.1\n  Port ${server.config.port}\n  User instance\n  IdentityFile none\n  IdentityAgent none\n  PreferredAuthentications password\n`,
    )
    const config: RemoteServerConfig = {
      mode: "ssh_config",
      host_alias: "alias",
      ssh_config_path: file,
      password: server.config.password,
      network: server.config.network,
    }
    expect((await identity(config)).slot).toBe((await identity(server.config)).slot)
    const old = await acquire(server.config)
    const lease = await acquire(config)
    expect(old.signal?.aborted).toBe(true)
    expect(lease.signal?.aborted).toBe(false)
    expect(server.requests).toEqual(["tcpip-forward", "cancel-tcpip-forward", "tcpip-forward"])
    await old.dispose()
    await lease.dispose()
    expect(server.bound.size).toBe(0)
  })

  test.each(["ProxyJump", "ProxyCommand"])(
    "%s routes to the same private host have distinct identity slots",
    async (proxy) => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "config")
      await Bun.write(
        file,
        ["first", "second"]
          .map(
            (alias) =>
              `Host ${alias}\n  ${proxy} ${proxy === "ProxyJump" ? alias + "-jump" : `proxy --via ${alias} %h %p`}\n`,
          )
          .join("") +
          "Host first second\n  HostName 10.0.0.7\nHost *\n  User instance\n  IdentityFile none\n  IdentityAgent none\n",
      )
      const config: RemoteServerConfig = {
        mode: "ssh_config",
        host_alias: "first",
        ssh_config_path: file,
        network: { mode: "tunnel", local_proxy: "127.0.0.1:7890", remote_port: 18890 },
      }
      const first = await identity(config)
      expect((await identity({ ...config, host_alias: "second" })).slot).not.toBe(first.slot)
      expect(await identity({ ...config, resource_root: "/changed" })).toEqual(first)
    },
  )

  test("identical ProxyJump aliases in different root configs have distinct identity slots", async () => {
    await using tmp = await tmpdir()
    const configs = await Promise.all(
      ["first", "second"].map(async (name) => {
        const file = path.join(tmp.path, name)
        await Bun.write(
          file,
          `Host target\n  HostName 10.0.0.7\n  ProxyJump bastion\nHost bastion\n  HostName ${name}.example.com\nHost *\n  User instance\n  IdentityFile none\n  IdentityAgent none\n`,
        )
        return {
          mode: "ssh_config",
          host_alias: "target",
          ssh_config_path: file,
          network: { mode: "tunnel", local_proxy: "127.0.0.1:7890", remote_port: 18890 },
        } satisfies RemoteServerConfig
      }),
    )
    const first = await identity(configs[0])
    expect((await identity(configs[1])).slot).not.toBe(first.slot)
    expect(await identity({ ...configs[0], resource_root: "/changed" })).toEqual(first)
  })

  test("shared configuration replacement aborts old leases and waits for unforward acknowledgement before binding", async () => {
    await using first = await tmpdir()
    await using second = await tmpdir()
    await using server = await fixture()
    await using local = await fixture()
    const run = (directory: string, config: RemoteServerConfig) =>
      Instance.provide({ directory, fn: () => ensure(config) })
    await Promise.all([run(first.path, server.config), run(second.path, server.config)])
    const old = await acquire(server.config)
    server.state.password = "rotated-instance-password"
    server.state.stalled = true
    const config = {
      ...server.config,
      password: server.state.password,
      network: { ...server.config.network, local_proxy: local.config.network.local_proxy },
    }
    const pending = Promise.all([run(first.path, config), run(second.path, config)])
    await until(() => server.requests.includes("cancel-tcpip-forward"))
    expect(old.signal?.aborted).toBe(true)
    await sleep(30)
    expect(server.requests).toEqual(["tcpip-forward", "cancel-tcpip-forward"])
    server.state.stalled = false
    server.state.cancel?.()
    expect((await pending).every((result) => result.enabled)).toBe(true)
    expect(server.requests).toEqual(["tcpip-forward", "cancel-tcpip-forward", "tcpip-forward"])
    expect(server.peers.size).toBe(1)
    await old.dispose()
    await Instance.provide({ directory: first.path, fn: () => Instance.dispose() })
    expect(server.bound.size).toBe(1)
    await Instance.provide({ directory: second.path, fn: () => Instance.dispose() })
    await until(() => server.peers.size === 0)
    expect(server.requests).toEqual(["tcpip-forward", "cancel-tcpip-forward", "tcpip-forward", "cancel-tcpip-forward"])
  })

  test("superseding an in-flight replacement preserves the predecessor teardown barrier", async () => {
    await using server = await fixture()
    const old = await acquire(server.config)
    server.state.stalled = true
    const first = acquire({ ...server.config, network: { ...server.config.network, no_proxy: "first" } })
    const failed = first.catch((err: Error) => err)
    await until(() => server.requests.includes("cancel-tcpip-forward"))
    const next = acquire({ ...server.config, network: { ...server.config.network, no_proxy: "latest" } })
    await sleep(30)
    expect(server.requests).toEqual(["tcpip-forward", "cancel-tcpip-forward"])
    server.state.stalled = false
    server.state.cancel?.()
    expect(await failed).toBeInstanceOf(Error)
    const lease = await next
    expect(lease.signal?.aborted).toBe(false)
    expect(server.requests).toEqual(["tcpip-forward", "cancel-tcpip-forward", "tcpip-forward"])
    await old.dispose()
    await lease.dispose()
    expect(server.bound.size).toBe(0)
  })

  test("replacement force-closes a stalled predecessor within the bounded teardown timeout", async () => {
    await using server = await fixture()
    const old = await acquire(server.config)
    server.state.stalled = true
    const start = Date.now()
    const lease = await acquire({ ...server.config, network: { ...server.config.network, no_proxy: "changed" } })
    expect(Date.now() - start).toBeGreaterThanOrEqual(900)
    expect(Date.now() - start).toBeLessThan(4000)
    expect(old.signal?.aborted).toBe(true)
    expect(lease.signal?.aborted).toBe(false)
    expect(server.requests).toEqual(["tcpip-forward", "cancel-tcpip-forward", "tcpip-forward"])
    server.state.stalled = false
    await old.dispose()
    await lease.dispose()
    await until(() => server.peers.size === 0)
  })

  test("process disposal cancels configuration resolution before a tunnel can enter the supervisor", async () => {
    await using server = await fixture()
    const pending = acquire(server.config)
    await dispose()
    await expect(pending).rejects.toThrow("disposed")
    expect(server.requests).toEqual([])
    expect(server.peers.size).toBe(0)
    const lease = await acquire(server.config)
    expect(lease.signal?.aborted).toBe(false)
    await lease.dispose()
    expect(server.bound.size).toBe(0)
  })

  test("instance disposal during identity resolution cannot publish a detached lease", async () => {
    await using tmp = await tmpdir()
    await using server = await fixture()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const pending = ensure(server.config).catch((err: Error) => err)
        await Instance.dispose()
        expect(await pending).toBeInstanceOf(Error)
        expect(server.requests).toEqual([])
        expect(server.peers.size).toBe(0)
      },
    })
  })
})
