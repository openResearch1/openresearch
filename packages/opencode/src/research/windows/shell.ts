import type { ClientChannel } from "ssh2"

import type { RemoteServerConfig } from "../remote-server"
import { connect } from "./client"

type Exit = { exitCode: number; signal?: number }
type Handle = {
  pid?: number
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(listener: (event: Exit) => void): { dispose(): void }
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

// SSH names describe the remote Linux signal, not the Windows client's signal numbers.
const signals: Record<string, number> = {
  HUP: 1,
  INT: 2,
  QUIT: 3,
  ILL: 4,
  ABRT: 6,
  FPE: 8,
  KILL: 9,
  USR1: 10,
  SEGV: 11,
  USR2: 12,
  PIPE: 13,
  ALRM: 14,
  TERM: 15,
}

export async function shell(server: RemoteServerConfig): Promise<Handle> {
  const connection = await connect(server)
  return new Promise<Handle>((resolve, reject) => {
    const data = new Set<(data: string) => void>()
    const listeners = new Set<(event: Exit) => void>()
    const state = {
      channel: undefined as ClientChannel | undefined,
      exit: undefined as Exit | undefined,
      done: false,
      killed: false,
    }
    const exit = (code?: number | null, signal?: string) => {
      const value = signal ? signals[signal.replace(/^SIG/, "")] : undefined
      state.exit ??= {
        exitCode: typeof code === "number" ? code : value ? 128 + value : 1,
        ...(value ? { signal: value } : {}),
      }
    }
    const finish = (event: Exit, cause?: Error) => {
      if (state.done) return
      state.done = true
      state.exit ??= event
      clearTimeout(timer)
      connection.client.off("end", fail)
      state.channel?.off("exit", exit)
      if (cause) connection.close()
      if (!cause) {
        // close() force-destroys the transport. Flush SSH CLOSE/DISCONNECT first.
        const timeout = setTimeout(() => connection.close(), 1000)
        timeout.unref()
        connection.client.once("close", () => {
          clearTimeout(timeout)
          connection.close()
        })
        connection.client.end()
      }
      reject(cause ?? new Error("SSH shell closed before opening"))
      const pending = [...listeners]
      listeners.clear()
      pending.forEach((listener) => listener(state.exit!))
    }
    const fail = (cause?: unknown) => {
      state.channel?.close()
      finish({ exitCode: 1 }, cause instanceof Error ? cause : new Error("SSH shell connection closed"))
    }
    const timer = setTimeout(() => fail(new Error("SSH shell opening timed out")), 10_000)
    connection.client.on("error", fail)
    connection.client.once("end", fail)
    connection.client.once("close", () => {
      fail()
      connection.client.off("error", fail)
      connection.client.off("end", fail)
    })
    try {
      connection.client.shell({ term: "xterm-256color", cols: 80, rows: 24 }, (err, channel) => {
        if (err) return fail(err)
        if (state.done) {
          channel.close()
          return
        }
        clearTimeout(timer)
        state.channel = channel
        // Install handlers inside the open callback, before the server can send its banner or exit.
        const emit = (chunk: string) => data.forEach((listener) => listener(chunk))
        const streams = [channel, channel.stderr]
        streams.forEach((stream) => {
          stream.pause()
          stream.setEncoding("utf8")
          stream.on("data", emit)
          stream.on("error", fail)
          stream.once("end", () => stream.off("data", emit))
          stream.once("close", () => stream.off("error", fail))
        })
        channel.on("exit", exit)
        channel.once("close", (code?: number | null, signal?: string) => {
          if (code !== undefined || signal) exit(code, signal)
          finish({ exitCode: 0 })
        })
        resolve({
          onData(listener) {
            data.add(listener)
            streams.forEach((stream) => stream.resume())
            return {
              dispose() {
                data.delete(listener)
                if (!data.size) streams.forEach((stream) => stream.pause())
              },
            }
          },
          onExit(listener) {
            if (!state.done) listeners.add(listener)
            const subscription = { disposed: false }
            if (state.done) {
              queueMicrotask(() => {
                if (!subscription.disposed) listener(state.exit!)
              })
            }
            return {
              dispose() {
                subscription.disposed = true
                listeners.delete(listener)
              },
            }
          },
          write(chunk) {
            if (!state.done && !state.killed && channel.writable) channel.write(chunk)
          },
          resize(cols, rows) {
            if (!state.done && !state.killed) channel.setWindow(rows, cols, 0, 0)
          },
          kill() {
            if (state.done || state.killed) return
            state.killed = true
            state.exit ??= { exitCode: 128 + signals.TERM, signal: signals.TERM }
            const timeout = setTimeout(() => finish(state.exit!), 1000)
            timeout.unref()
            channel.once("close", () => clearTimeout(timeout))
            channel.close()
          },
        })
      })
    } catch (err) {
      fail(err)
    }
  })
}
