import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { type IPty } from "bun-pty"
import { eq } from "drizzle-orm"
import z from "zod"
import { Identifier } from "../id/id"
import { Log } from "../util/log"
import { Instance } from "../project/instance"
import { lazy } from "@opencode-ai/util/lazy"
import { Shell } from "@/shell/shell"
import { Plugin } from "@/plugin"
import { normalizeRemoteServerConfig, remoteServerLabel, resolveSshConfigPath } from "@/research/remote-server"
import { RemoteServerTable } from "@/research/research.sql"
import { Database } from "@/storage/db"

export namespace Pty {
  const log = Log.create({ service: "pty" })

  const BUFFER_LIMIT = 1024 * 1024 * 2
  const BUFFER_CHUNK = 64 * 1024
  const encoder = new TextEncoder()

  type Socket = {
    readyState: number
    data?: unknown
    send: (data: string | Uint8Array | ArrayBuffer) => void
    close: (code?: number, reason?: string) => void
  }

  // WebSocket control frame: 0x00 + UTF-8 JSON.
  const meta = (cursor: number) => {
    const json = JSON.stringify({ cursor })
    const bytes = encoder.encode(json)
    const out = new Uint8Array(bytes.length + 1)
    out[0] = 0
    out.set(bytes, 1)
    return out
  }

  const pty = lazy(async () => {
    const { spawn } = await import("bun-pty")
    return spawn
  })

  export const Info = z
    .object({
      id: Identifier.schema("pty"),
      title: z.string(),
      command: z.string(),
      args: z.array(z.string()),
      cwd: z.string(),
      status: z.enum(["running", "exited"]),
      pid: z.number().optional(),
      type: z.enum(["local", "remote"]).optional(),
      remote_server_id: z.string().optional(),
      remote_label: z.string().optional(),
    })
    .meta({ ref: "Pty" })

  export type Info = z.infer<typeof Info>

  export const CreateInput = z.object({
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    cwd: z.string().optional(),
    title: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })

  export type CreateInput = z.infer<typeof CreateInput>

  export const CreateRemoteInput = z.object({
    serverId: z.string(),
    title: z.string().optional(),
  })

  export type CreateRemoteInput = z.infer<typeof CreateRemoteInput>

  export const UpdateInput = z.object({
    title: z.string().optional(),
    size: z
      .object({
        rows: z.number(),
        cols: z.number(),
      })
      .optional(),
  })

  export type UpdateInput = z.infer<typeof UpdateInput>

  export const ReadInput = z.object({
    cursor: z.number().optional(),
    limit: z.number().positive().optional(),
  })

  export type ReadInput = z.infer<typeof ReadInput>

  export const Event = {
    Created: BusEvent.define("pty.created", z.object({ info: Info })),
    Updated: BusEvent.define("pty.updated", z.object({ info: Info })),
    Exited: BusEvent.define("pty.exited", z.object({ id: Identifier.schema("pty"), exitCode: z.number() })),
    Deleted: BusEvent.define("pty.deleted", z.object({ id: Identifier.schema("pty") })),
  }

  interface ActiveSession {
    info: Info
    process: Pick<IPty, "onData" | "onExit" | "write" | "resize" | "kill"> & { pid?: number }
    buffer: string
    bufferCursor: number
    cursor: number
    subscribers: Map<unknown, Socket>
    waiters: Set<() => void>
  }

  const state = Instance.state(
    () => new Map<string, ActiveSession>(),
    async (sessions) => {
      for (const session of sessions.values()) {
        try {
          session.process.kill()
        } catch {}
        for (const [key, ws] of session.subscribers.entries()) {
          try {
            if (ws.data === key) ws.close()
          } catch {
            // ignore
          }
        }
      }
      sessions.clear()
    },
  )

  export function list() {
    return Array.from(state().values()).map((s) => s.info)
  }

  export function get(id: string) {
    return state().get(id)?.info
  }

  async function createSession(input: {
    command: string
    args: string[]
    cwd: string
    env: Record<string, string>
    title?: string
    publicCommand?: string
    publicArgs?: string[]
    type?: "local" | "remote"
    remoteServerId?: string
    remoteLabel?: string
    process?: ActiveSession["process"]
  }) {
    const id = Identifier.create("pty", false)
    log.info("creating session", { id, cmd: input.publicCommand ?? input.command, args: input.publicArgs ?? input.args, cwd: input.cwd })

    const ptyProcess = input.process ?? (await pty())(input.command, input.args, {
      name: "xterm-256color",
      cwd: input.cwd,
      env: input.env,
    })

    const info = {
      id,
      title: input.title || `Terminal ${id.slice(-4)}`,
      command: input.publicCommand ?? input.command,
      args: input.publicArgs ?? input.args,
      cwd: input.cwd,
      status: "running",
      pid: ptyProcess.pid,
      type: input.type,
      remote_server_id: input.remoteServerId,
      remote_label: input.remoteLabel,
    } as const
    const session: ActiveSession = {
      info,
      process: ptyProcess,
      buffer: "",
      bufferCursor: 0,
      cursor: 0,
      subscribers: new Map(),
      waiters: new Set(),
    }
    state().set(id, session)
    ptyProcess.onData((chunk) => {
      session.cursor += chunk.length

      for (const [key, ws] of session.subscribers.entries()) {
        if (ws.readyState !== 1) {
          session.subscribers.delete(key)
          continue
        }

        if (ws.data !== key) {
          session.subscribers.delete(key)
          continue
        }

        try {
          ws.send(chunk)
        } catch {
          session.subscribers.delete(key)
        }
      }

      session.buffer += chunk
      for (const waiter of session.waiters) waiter()
      if (session.buffer.length <= BUFFER_LIMIT) return
      const excess = session.buffer.length - BUFFER_LIMIT
      session.buffer = session.buffer.slice(excess)
      session.bufferCursor += excess
    })
    ptyProcess.onExit(({ exitCode }) => {
      if (session.info.status === "exited") return
      log.info("session exited", { id, exitCode })
      session.info.status = "exited"
      for (const waiter of session.waiters) waiter()
      session.waiters.clear()
      Bus.publish(Event.Exited, { id, exitCode })
      remove(id)
    })
    Bus.publish(Event.Created, { info })
    return info
  }

  export async function create(input: CreateInput) {
    const command = input.command || Shell.preferred()
    const args = [...(input.args || [])]
    if (command.endsWith("sh")) {
      args.push("-l")
    }

    const cwd = input.cwd || Instance.directory
    const shellEnv = await Plugin.trigger("shell.env", { cwd }, { env: {} })
    const env = {
      ...process.env,
      ...input.env,
      ...shellEnv.env,
      TERM: "xterm-256color",
      OPENCODE_TERMINAL: "1",
    } as Record<string, string>

    if (process.platform === "win32") {
      env.LC_ALL = "C.UTF-8"
      env.LC_CTYPE = "C.UTF-8"
      env.LANG = "C.UTF-8"
    }

    return createSession({
      command,
      args,
      cwd,
      env,
      title: input.title,
      type: "local",
    })
  }

  export async function createRemote(input: CreateRemoteInput) {
    const row = Database.use((db) => db.select().from(RemoteServerTable).where(eq(RemoteServerTable.id, input.serverId)).get())
    if (!row) throw new Error(`remote server not found: ${input.serverId}`)

    const cfg = normalizeRemoteServerConfig(JSON.parse(row.config))
    const label = remoteServerLabel(cfg)
    if (process.platform === "win32") {
      const transport = await import("../research/windows/shell")
      return createSession({
        command: "ssh",
        args: [],
        cwd: Instance.directory,
        env: {},
        title: input.title || `SSH ${label}`,
        type: "remote",
        remoteServerId: input.serverId,
        remoteLabel: label,
        process: await transport.shell(cfg),
      })
    }
    const ssh =
      cfg.mode === "ssh_config"
        ? [
            "-tt",
            "-F",
            resolveSshConfigPath(cfg.ssh_config_path),
            ...(cfg.user ? ["-l", cfg.user] : []),
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "UserKnownHostsFile=/dev/null",
            "-o",
            "LogLevel=ERROR",
            "-o",
            "ClearAllForwardings=yes",
            cfg.host_alias,
          ]
        : [
            "-tt",
            "-p",
            String(cfg.port),
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            "UserKnownHostsFile=/dev/null",
            "-o",
            "LogLevel=ERROR",
            "-o",
            "ClearAllForwardings=yes",
            `${cfg.user}@${cfg.address}`,
          ]
    const env = {
      ...process.env,
      TERM: "xterm-256color",
      OPENCODE_TERMINAL: "1",
      SSH_ASKPASS: "",
      SSH_ASKPASS_REQUIRE: "never",
    } as Record<string, string>

    return createSession({
      command: cfg.password ? "sshpass" : "ssh",
      args: cfg.password ? ["-p", cfg.password, "ssh", ...ssh] : ssh,
      cwd: Instance.directory,
      env,
      title: input.title || `SSH ${label}`,
      publicCommand: "ssh",
      publicArgs: ssh,
      type: "remote",
      remoteServerId: input.serverId,
      remoteLabel: label,
    })
  }

  export async function update(id: string, input: UpdateInput) {
    const session = state().get(id)
    if (!session) return
    if (input.title) {
      session.info.title = input.title
    }
    if (input.size) {
      session.process.resize(input.size.cols, input.size.rows)
    }
    Bus.publish(Event.Updated, { info: session.info })
    return session.info
  }

  export async function remove(id: string) {
    const session = state().get(id)
    if (!session) return
    state().delete(id)
    log.info("removing session", { id })
    for (const waiter of session.waiters) waiter()
    session.waiters.clear()
    try {
      session.process.kill()
    } catch {}
    for (const [key, ws] of session.subscribers.entries()) {
      try {
        if (ws.data === key) ws.close()
      } catch {
        // ignore
      }
    }
    session.subscribers.clear()
    Bus.publish(Event.Deleted, { id })
  }

  export function resize(id: string, cols: number, rows: number) {
    const session = state().get(id)
    if (session && session.info.status === "running") {
      session.process.resize(cols, rows)
    }
  }

  export function write(id: string, data: string) {
    const session = state().get(id)
    if (session && session.info.status === "running") {
      session.process.write(data)
    }
  }

  export function read(id: string, input: ReadInput = {}) {
    const session = state().get(id)
    if (!session) return

    const start = session.bufferCursor
    const end = session.cursor
    const from =
      typeof input.cursor === "number" && Number.isSafeInteger(input.cursor)
        ? Math.max(start, Math.min(input.cursor, end))
        : start
    const offset = Math.max(0, from - start)
    const output = session.buffer.slice(offset)
    const limited = input.limit && output.length > input.limit ? output.slice(output.length - input.limit) : output

    return {
      info: session.info,
      cursor: end,
      previousCursor: from,
      output: limited,
      truncated: limited.length !== output.length || from > start,
    }
  }

  export async function wait(input: {
    id: string
    cursor?: number
    pattern?: string
    regex?: boolean
    timeoutMs?: number
    signal?: AbortSignal
    limit?: number
  }) {
    const session = state().get(input.id)
    if (!session) return
    const timeout = input.timeoutMs ?? 30000
    const match = (output: string) => {
      if (!input.pattern) return output.length > 0
      if (!input.regex) return output.includes(input.pattern)
      return new RegExp(input.pattern).test(output)
    }

    const current = read(input.id, { cursor: input.cursor, limit: input.limit })
    if (!current) return
    if (match(current.output) || current.info.status === "exited") return current
    let latest = current

    await new Promise<void>((resolve) => {
      const done = () => {
        cleanup()
        resolve()
      }
      const cleanup = () => {
        clearTimeout(timer)
        session.waiters.delete(check)
        input.signal?.removeEventListener("abort", done)
      }
      const check = () => {
        const next = read(input.id, { cursor: input.cursor, limit: input.limit })
        if (next) latest = next
        if (!next || match(next.output) || next.info.status === "exited") done()
      }
      const timer = setTimeout(done, timeout)
      session.waiters.add(check)
      input.signal?.addEventListener("abort", done, { once: true })
    })

    return latest
  }

  export function connect(id: string, ws: Socket, cursor?: number) {
    const session = state().get(id)
    if (!session) {
      ws.close()
      return
    }
    log.info("client connected to session", { id })

    // Use ws.data as the unique key for this connection lifecycle.
    // If ws.data is undefined, fallback to ws object.
    const connectionKey = ws.data && typeof ws.data === "object" ? ws.data : ws

    // Optionally cleanup if the key somehow exists
    session.subscribers.delete(connectionKey)
    session.subscribers.set(connectionKey, ws)

    const cleanup = () => {
      session.subscribers.delete(connectionKey)
    }

    const start = session.bufferCursor
    const end = session.cursor

    const from =
      cursor === -1 ? end : typeof cursor === "number" && Number.isSafeInteger(cursor) ? Math.max(0, cursor) : 0

    const data = (() => {
      if (!session.buffer) return ""
      if (from >= end) return ""
      const offset = Math.max(0, from - start)
      if (offset >= session.buffer.length) return ""
      return session.buffer.slice(offset)
    })()

    if (data) {
      try {
        for (let i = 0; i < data.length; i += BUFFER_CHUNK) {
          ws.send(data.slice(i, i + BUFFER_CHUNK))
        }
      } catch {
        cleanup()
        ws.close()
        return
      }
    }

    try {
      ws.send(meta(end))
    } catch {
      cleanup()
      ws.close()
      return
    }
    return {
      onMessage: (message: string | ArrayBuffer) => {
        session.process.write(String(message))
      },
      onClose: () => {
        log.info("client disconnected from session", { id })
        cleanup()
      },
    }
  }
}
