import { createHash } from "node:crypto"
import { createConnection } from "node:net"

import type { ClientChannel } from "ssh2"

import type { RemoteServerConfig } from "../remote-server"
import { connect } from "./client"
import { resolve } from "./config"

type Entry = {
  key: string
  ready: Promise<void>
  close(reason?: Error): Promise<void>
  signal: AbortSignal
  refs: number
  pinned: boolean
}

const live = new Map<string, Entry>()
let epoch = 0

export async function identity(server: RemoteServerConfig) {
  const cfg = await resolve(server)
  const network = server.network
  return {
    slot: createHash("sha256")
      .update(
        JSON.stringify([
          cfg.host.toLowerCase(),
          cfg.port,
          network?.mode === "tunnel" ? network.remote_port : null,
          // Overlapping private addresses behind different bastions are different servers.
          cfg.jumps.length ? [cfg.file, cfg.jumps] : null,
          cfg.proxy,
        ]),
      )
      .digest("hex"),
    // Application metadata is not transport configuration. Credentials only appear inside the digest.
    key: createHash("sha256")
      .update(
        JSON.stringify([
          cfg,
          network?.mode === "tunnel"
            ? [network.local_proxy, network.remote_port, network.no_proxy ?? "localhost,127.0.0.1"]
            : null,
          process.env.SSH_AUTH_SOCK,
        ]),
      )
      .digest("hex"),
  }
}

async function obtain(server: RemoteServerConfig, pinned: boolean, prepared?: Awaited<ReturnType<typeof identity>>) {
  const network = server.network
  if (!network || network.mode !== "tunnel") return
  const generation = epoch
  const id = prepared ?? (await identity(server))
  if (generation !== epoch) throw new Error("SSH tunnel disposed during configuration resolution")
  const previous = live.get(id.slot)
  if (previous?.key === id.key && !previous.signal.aborted) {
    if (pinned) previous.pinned = true
    if (!pinned) previous.refs++
    return previous
  }
  const proxy = URL.parse(network.local_proxy.includes("://") ? network.local_proxy : `http://${network.local_proxy}`)
  if (!proxy?.hostname) throw new Error("Invalid local proxy")
  const port = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80))
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid local proxy")
  if (!Number.isInteger(network.remote_port) || network.remote_port < 1 || network.remote_port > 65535) {
    throw new Error("Invalid remote proxy port")
  }
  const host = proxy.hostname.replace(/^\[|\]$/g, "")
  const controller = new AbortController()
  const pending = new AbortController()
  const sockets = new Set<() => void>()
  // A changed transport supersedes every lease for this binding, including leases in other instances.
  const before = previous?.close(new Error("SSH tunnel configuration superseded"))
  const state = {
    connection: undefined as Awaited<ReturnType<typeof connect>> | undefined,
    closing: undefined as Promise<void> | undefined,
    registered: false,
    closed: false,
  }
  const close = (reason = new Error("SSH tunnel disposed")): Promise<void> => {
    if (state.closing) return state.closing
    const settled = Promise.withResolvers<void>()
    state.closing = settled.promise
    controller.abort(reason)
    sockets.forEach((stop) => stop())
    if (!state.connection) pending.abort(reason)
    void (async () => {
      // Keep the predecessor barrier even if this replacement was cancelled before it connected.
      await before
      await entry.ready.catch(() => {})
      const connection = state.connection
      if (!connection) return
      if (state.closed) return connection.close()
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          connection.client.off("close", finish)
          connection.close()
          resolve()
        }
        const timer = setTimeout(finish, 1000)
        timer.unref()
        connection.client.once("close", finish)
        if (!state.registered) {
          connection.close()
          return
        }
        state.registered = false
        try {
          connection.client.unforwardIn("127.0.0.1", network.remote_port, () => connection.close())
        } catch {
          // The transport may already be closed before its close event reaches us.
          finish()
        }
      })
    })()
      .finally(() => {
        if (live.get(id.slot) === entry) live.delete(id.slot)
      })
      .then(settled.resolve, settled.reject)
    return state.closing
  }
  const fail = () => {
    state.registered = false
    close()
  }
  const forward = (info: { destIP: string; destPort: number }, accept: () => ClientChannel, reject: () => void) => {
    if (
      controller.signal.aborted ||
      !state.registered ||
      info.destIP !== "127.0.0.1" ||
      info.destPort !== network.remote_port
    ) {
      reject()
      return
    }
    const socket = createConnection({ host, port, allowHalfOpen: true })
    const pair = { channel: undefined as ClientChannel | undefined, closed: false, stopped: false }
    const stop = () => {
      if (pair.stopped) return
      pair.stopped = true
      sockets.delete(stop)
      if (pair.channel) {
        socket.unpipe(pair.channel)
        pair.channel.unpipe(socket)
      }
      socket.destroy()
      if (pair.channel) return void pair.channel.destroy()
      reject()
    }
    const complete = () => {
      const channel = pair.channel
      if (!channel || pair.stopped) return
      // EOF is a half-close. Do not send SSH CLOSE until both pipes have flushed their writes.
      if (pair.closed && channel.readableEnded && socket.writableFinished) return stop()
      if (!channel.readableEnded || !channel.writableFinished || !socket.readableEnded || !socket.writableFinished)
        return
      channel.close()
      stop()
    }
    sockets.add(stop)
    socket.setTimeout(1500, stop)
    socket.on("error", stop)
    socket.once("close", () => {
      if (!socket.readableEnded) return stop()
      complete()
    })
    socket.once("end", complete)
    socket.once("finish", complete)
    socket.once("connect", () => {
      if (pair.stopped) return
      socket.setTimeout(0)
      if (typeof Bun !== "undefined") {
        // Bun 1.3 net.Socket._final uses end(), which closes both TCP halves.
        // Preserve net's write queue but send only FIN after it has drained.
        const native = Reflect.get(socket, "_handle") as Pick<Bun.Socket, "shutdown"> | null
        if (typeof native?.shutdown === "function") {
          socket._final = (done) => {
            native.shutdown()
            done()
          }
        }
      }
      const channel = accept()
      pair.channel = channel
      channel.on("error", stop)
      channel.stderr.on("error", stop).resume()
      channel.once("close", () => {
        pair.closed = true
        socket.unpipe(channel)
        complete()
      })
      channel.once("end", complete)
      channel.once("finish", complete)
      socket.pipe(channel).pipe(socket)
    })
  }
  const entry: Entry = {
    key: id.key,
    signal: controller.signal,
    refs: pinned ? 0 : 1,
    pinned,
    close,
    ready: (async () => {
      await before
      controller.signal.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection({ host, port })
        const finish = (err?: Error) => {
          clearTimeout(timer)
          controller.signal.removeEventListener("abort", abort)
          socket.destroy()
          if (err) reject(err)
          else resolve()
        }
        const abort = () => finish(controller.signal.reason)
        const timer = setTimeout(() => finish(new Error("Local proxy is unreachable")), 1500)
        socket.once("connect", () => finish())
        socket.on("error", finish)
        controller.signal.addEventListener("abort", abort, { once: true })
      })
      controller.signal.throwIfAborted()
      const connection = await connect(server, { signal: pending.signal, interval: 30_000, count: 3 })
      state.connection = connection
      if (controller.signal.aborted) {
        connection.close()
        controller.signal.throwIfAborted()
      }
      connection.client.on("tcp connection", forward)
      connection.client.on("error", fail)
      connection.client.once("end", fail)
      connection.client.once("close", () => {
        state.closed = true
        fail()
        connection.client.off("tcp connection", forward)
        connection.client.off("error", fail)
        connection.client.off("end", fail)
      })
      await new Promise<void>((resolve, reject) => {
        const finish = (err?: Error | null) => {
          clearTimeout(timer)
          controller.signal.removeEventListener("abort", abort)
          if (err) reject(err)
          else resolve()
        }
        const abort = () => finish(controller.signal.reason)
        const timer = setTimeout(() => finish(new Error("SSH proxy forwarding timed out")), 10_000)
        controller.signal.addEventListener("abort", abort, { once: true })
        connection.client.forwardIn("127.0.0.1", network.remote_port, (err) => {
          if (!err && !controller.signal.aborted) state.registered = true
          finish(err)
        })
      })
      controller.signal.throwIfAborted()
    })().catch((err) => {
      close()
      throw err
    }),
  }
  live.set(id.slot, entry)
  return entry
}

function result(server: RemoteServerConfig) {
  const network = server.network
  if (!network || network.mode !== "tunnel") return { enabled: false as const }
  const proxy = `http://127.0.0.1:${network.remote_port}`
  return {
    enabled: true as const,
    pid: null,
    env: { http_proxy: proxy, https_proxy: proxy, no_proxy: network.no_proxy ?? "localhost,127.0.0.1" },
  }
}

export async function ensure(server: RemoteServerConfig) {
  const entry = await obtain(server, true)
  if (!entry) return { enabled: false as const }
  await entry.ready
  entry.signal.throwIfAborted()
  return result(server)
}

// Instance owners should acquire leases; ensure() pins a revision until replacement or process-wide dispose().
export async function acquire(
  server: RemoteServerConfig,
  prepared?: Awaited<ReturnType<typeof identity>>,
): Promise<Awaited<ReturnType<typeof ensure>> & { signal?: AbortSignal; dispose(): Promise<void> }> {
  const entry = await obtain(server, false, prepared)
  if (!entry) return { enabled: false as const, async dispose() {} }
  const lease = { disposed: false }
  const release = () => {
    if (lease.disposed) return Promise.resolve()
    lease.disposed = true
    entry.refs--
    if (!entry.refs && !entry.pinned) return entry.close()
    return Promise.resolve()
  }
  try {
    await entry.ready
    entry.signal.throwIfAborted()
    return { ...result(server), signal: entry.signal, dispose: release }
  } catch (err) {
    release()
    throw err
  }
}

export function dispose() {
  epoch++
  return Promise.all([...live.values()].map((entry) => entry.close())).then(() => {})
}
