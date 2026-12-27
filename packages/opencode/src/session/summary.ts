import z from "zod"

import { Bus } from "@/bus"
import { Identifier } from "@/id/id"
import { Instance } from "@/project/instance"
import { Snapshot } from "@/snapshot"
import { Database, and, eq } from "@/storage/db"
import { Storage } from "@/storage/storage"
import { fn } from "@/util/fn"
import { Log } from "@/util/log"

import { Session } from "."
import { History } from "./history"
import { MessageV2 } from "./message-v2"
import { MessageTable, SessionTable } from "./session.sql"

export namespace SessionSummary {
  const log = Log.create({ service: "session.summary" })
  type Range = { from?: string; to?: string }
  type Entry = {
    pending: Set<string>
    task?: Promise<void>
    revision: number
    published?: number
    session?: Range
    turn?: Range & { id: string }
  }

  // Cache only the last published boundaries, never the file contents or message history.
  const state = Instance.state(() => {
    const entries = new Map<string, Entry>()
    Bus.subscribe(Session.Event.Deleted, ({ properties }) => entries.delete(properties.info.id))
    Bus.subscribe(Session.Event.Updated, ({ properties }) => {
      if (properties.info.revert) entries.delete(properties.info.id)
    })
    Bus.subscribe(MessageV2.Event.Removed, ({ properties }) => entries.delete(properties.sessionID))
    Bus.subscribe(MessageV2.Event.PartRemoved, ({ properties }) => entries.delete(properties.sessionID))
    Bus.subscribe(MessageV2.Event.PartUpdated, ({ properties }) => {
      const part = properties.part
      if (part.type !== "step-start" && part.type !== "step-finish") return
      const entry = entries.get(part.sessionID)
      if (!entry) return
      const key = part.type === "step-start" ? "from" : "to"
      // Reuse unchanged endpoints, including the absence of snapshots in non-git sessions.
      if (entry.task || part.snapshot !== entry.session?.[key] || part.snapshot !== entry.turn?.[key]) entry.revision++
    })
    return entries
  })

  function unquoteGitPath(input: string) {
    if (!input.startsWith('"')) return input
    if (!input.endsWith('"')) return input
    const body = input.slice(1, -1)
    const bytes: number[] = []

    for (let i = 0; i < body.length; i++) {
      const char = body[i]!
      if (char !== "\\") {
        bytes.push(char.charCodeAt(0))
        continue
      }

      const next = body[i + 1]
      if (!next) {
        bytes.push("\\".charCodeAt(0))
        continue
      }

      if (next >= "0" && next <= "7") {
        const chunk = body.slice(i + 1, i + 4)
        const match = chunk.match(/^[0-7]{1,3}/)
        if (!match) {
          bytes.push(next.charCodeAt(0))
          i++
          continue
        }
        bytes.push(parseInt(match[0], 8))
        i += match[0].length
        continue
      }

      const escaped =
        next === "n"
          ? "\n"
          : next === "r"
            ? "\r"
            : next === "t"
              ? "\t"
              : next === "b"
                ? "\b"
                : next === "f"
                  ? "\f"
                  : next === "v"
                    ? "\v"
                    : next === "\\" || next === '"'
                      ? next
                      : undefined

      bytes.push((escaped ?? next).charCodeAt(0))
      i++
    }

    return Buffer.from(bytes).toString()
  }

  export const summarize = fn(
    z.object({
      sessionID: z.string(),
      messageID: z.string(),
    }),
    async ({ sessionID, messageID }) => {
      const entries = state()
      const entry: Entry = entries.get(sessionID) ?? { pending: new Set(), revision: 0 }
      entries.set(sessionID, entry)
      entry.pending.add(messageID)
      if (entry.task) return entry.task
      // Serialize writes per session and coalesce repeated finish-step events for the same turn.
      entry.task = drain(sessionID, entry, () => entries.get(sessionID) === entry)
      return entry.task
    },
  )

  async function drain(sessionID: string, entry: Entry, valid: () => boolean) {
    try {
      for (const id of entry.pending) {
        entry.pending.delete(id)
        if (!valid()) return
        const revision = entry.revision
        await refresh(sessionID, id, entry, valid).catch((error) => {
          log.warn("summary failed", { sessionID, messageID: id, error })
        })
        if (revision !== entry.revision) entry.pending.add(id)
      }
    } finally {
      entry.task = undefined
    }
  }

  async function range(sessionID: string, parent?: string): Promise<Range> {
    const from = await History.boundary(sessionID, "step-start", parent)
    if (!from) return {}
    return { from, to: await History.boundary(sessionID, "step-finish", parent) }
  }

  function same(previous: Range | undefined, next: Range) {
    return previous && previous.from === next.from && previous.to === next.to
  }

  async function compare({ from, to }: Range) {
    if (!from || !to || from === to) return []
    return Snapshot.diffFull(from, to)
  }

  async function refresh(sessionID: string, id: string, entry: Entry, valid: () => boolean) {
    const revision = entry.revision
    const cached = revision === entry.published
    if (cached && entry.turn?.id === id) return
    const session = Database.use((db) =>
      db.select({ revert: SessionTable.revert }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get(),
    )
    if (!session || session.revert) return
    const all = cached && entry.session ? entry.session : await range(sessionID)
    const turn = await range(sessionID, id)
    if (!valid() || revision !== entry.revision) return

    const diffs = same(entry.session, all) ? undefined : await compare(all)
    const reuse = entry.turn?.id === id && same(entry.turn, turn)
    const local = reuse ? undefined : diffs && same(all, turn) ? diffs : await compare(turn)
    if (!valid() || revision !== entry.revision) return
    if (diffs) {
      await publish(sessionID, diffs)
      entry.session = all
    }
    if (!local || !valid()) {
      entry.published = revision
      return
    }

    // Re-read just the user row after async git work: don't overwrite an edit or resurrect a deletion.
    const row = Database.use((db) =>
      db.select().from(MessageTable).where(and(eq(MessageTable.id, id), eq(MessageTable.session_id, sessionID))).get(),
    )
    if (!row || row.data.role !== "user") return
    const user = { ...row.data, id, sessionID } as MessageV2.User
    await Session.updateMessage({ ...user, summary: { ...user.summary, diffs: local } })
    entry.turn = { ...turn, id }
    entry.published = revision
  }

  async function publish(sessionID: string, diffs: Snapshot.FileDiff[]) {
    await Session.setSummary({
      sessionID,
      summary: {
        additions: diffs.reduce((sum, x) => sum + x.additions, 0),
        deletions: diffs.reduce((sum, x) => sum + x.deletions, 0),
        files: diffs.length,
      },
    })
    await Storage.write(["session_diff", sessionID], diffs)
    Bus.publish(Session.Event.Diff, { sessionID, diff: diffs })
  }

  export const diff = fn(
    z.object({
      sessionID: Identifier.schema("session"),
      messageID: Identifier.schema("message").optional(),
    }),
    async (input) => {
      const diffs = await Storage.read<Snapshot.FileDiff[]>(["session_diff", input.sessionID]).catch(() => [])
      const next = diffs.map((item) => {
        const file = unquoteGitPath(item.file)
        if (file === item.file) return item
        return {
          ...item,
          file,
        }
      })
      const changed = next.some((item, i) => item.file !== diffs[i]?.file)
      if (changed) Storage.write(["session_diff", input.sessionID], next).catch(() => {})
      return next
    },
  )

  export async function computeDiff(input: { messages: MessageV2.WithParts[] }) {
    let from: string | undefined
    let to: string | undefined

    // scan assistant messages to find earliest from and latest to
    // snapshot
    for (const item of input.messages) {
      if (!from) {
        for (const part of item.parts) {
          if (part.type === "step-start" && part.snapshot) {
            from = part.snapshot
            break
          }
        }
      }

      for (const part of item.parts) {
        if (part.type === "step-finish" && part.snapshot) {
          to = part.snapshot
        }
      }
    }

    return compare({ from, to })
  }
}
