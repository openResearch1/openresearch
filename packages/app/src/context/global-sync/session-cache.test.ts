import { describe, expect, test } from "bun:test"
import type {
  FileDiff,
  Message,
  Part,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
  Todo,
  WorkflowMetadata,
} from "@opencode-ai/sdk/v2/client"
import { Binary } from "@opencode-ai/util/binary"

import {
  createSessionCache,
  dropSessionCaches,
  pickSessionCacheEvictions,
  preserveSessions,
  sessionCacheKey,
} from "./session-cache"
import { trimSessions } from "./session-trim"

const msg = (id: string, sessionID: string) =>
  ({
    id,
    sessionID,
    role: "user",
    time: { created: 1 },
    agent: "assistant",
    model: { providerID: "openai", modelID: "gpt" },
  }) as Message

const part = (id: string, sessionID: string, messageID: string) =>
  ({
    id,
    sessionID,
    messageID,
    type: "text",
    text: id,
  }) as Part

const session = (id: string, parentID?: string) =>
  ({ id, parentID, title: id, time: { created: 1, updated: 1 } }) as Session

describe("app session cache", () => {
  test("directory disposal clears shared metadata and requests without affecting another directory", () => {
    const cache = createSessionCache()
    const guards = ["/one", "/two"].map((directory) => {
      const key = sessionCacheKey(directory, "A")
      cache.seen.set(directory, new Set(["A"]))
      cache.setMeta("limit", key, 400)
      cache.setMeta("complete", key, false)
      cache.setMeta("loading", key, true)
      cache.setMeta("at", key, 1)
      for (const map of [cache.inflight, cache.diff, cache.todo, cache.workflow]) {
        map.set(key, Promise.resolve())
      }
      cache.inflight.set(`${key}\nreload`, Promise.resolve())
      return cache.track(directory, "A")
    })

    cache.clear("/one")
    expect(guards.map((valid) => valid())).toEqual([false, true])
    expect(cache.seen.has("/one")).toBe(false)
    expect(cache.meta.limit[sessionCacheKey("/one", "A")]).toBeUndefined()
    expect(cache.meta.limit[sessionCacheKey("/two", "A")]).toBe(400)
    expect(cache.inflight.size).toBe(2)

    cache.dispose()
    expect(guards.map((valid) => valid())).toEqual([false, false])
    expect(cache.seen.size).toBe(0)
    expect(Object.values(cache.meta).map((record) => Object.keys(record).length)).toEqual([0, 0, 0, 0])
    expect([cache.inflight, cache.diff, cache.todo, cache.workflow].map((map) => map.size)).toEqual([0, 0, 0, 0])
  })

  test("preserves sorted metadata for pinned roots and children omitted by a list refresh", () => {
    const previous = [session("ses_b"), session("ses_y", "ses_missing"), session("ses_z")]
    const next = [session("ses_a")]
    const preserve = ["ses_y", "ses_z"]
    const sessions = preserveSessions(trimSessions(next, { limit: 1, permission: {} }), previous, preserve)

    expect(sessions.map((item) => item.id)).toEqual(["ses_a", "ses_y", "ses_z"])
    const match = Binary.search(sessions, "ses_z", (item) => item.id)
    expect(match.found).toBe(true)
    expect(sessions[match.index]).toBe(previous[2])
    expect(preserveSessions(trimSessions(sessions, { limit: 1, permission: {} }), sessions)).toEqual(next)
  })

  test("preserves incoming pinned metadata outside the list limit without duplicating it", () => {
    const previous = session("ses_z")
    const incoming = { ...previous, title: "Updated" }
    const next = [session("ses_a"), incoming]
    const sessions = preserveSessions(
      trimSessions(next, { limit: 1, permission: {} }),
      [...next, previous],
      [previous.id],
    )

    expect(sessions).toEqual([next[0], incoming])
    expect(preserveSessions(sessions, [previous], [previous.id])).toEqual(sessions)
  })

  test("does not restore archived pinned metadata", () => {
    const previous = session("ses_z")
    const archived = { ...previous, time: { ...previous.time, archived: 2 } }

    expect(preserveSessions([], [archived, previous], [previous.id])).toEqual([])
  })

  test("dropSessionCaches clears orphaned parts without message rows", () => {
    const store: {
      session_status: Record<string, SessionStatus | undefined>
      session_diff: Record<string, FileDiff[] | undefined>
      todo: Record<string, Todo[] | undefined>
      workflow: Record<string, WorkflowMetadata | undefined>
      message: Record<string, Message[] | undefined>
      part: Record<string, Part[] | undefined>
      permission: Record<string, PermissionRequest[] | undefined>
      question: Record<string, QuestionRequest[] | undefined>
    } = {
      session_status: { ses_1: { type: "busy" } as SessionStatus },
      session_diff: { ses_1: [] },
      todo: { ses_1: [] as Todo[] },
      message: {},
      part: { msg_1: [part("prt_1", "ses_1", "msg_1")] },
      permission: { ses_1: [] as PermissionRequest[] },
      question: { ses_1: [] as QuestionRequest[] },
      workflow: {},
    }

    dropSessionCaches(store, ["ses_1"])

    expect(store.message.ses_1).toBeUndefined()
    expect(store.part.msg_1).toBeUndefined()
    expect(store.todo.ses_1).toBeUndefined()
    expect(store.session_diff.ses_1).toBeUndefined()
    expect(store.session_status.ses_1).toBeUndefined()
    expect(store.permission.ses_1).toBeUndefined()
    expect(store.question.ses_1).toBeUndefined()
  })

  test("dropSessionCaches clears message-backed parts", () => {
    const m = msg("msg_1", "ses_1")
    const store: {
      session_status: Record<string, SessionStatus | undefined>
      session_diff: Record<string, FileDiff[] | undefined>
      todo: Record<string, Todo[] | undefined>
      workflow: Record<string, WorkflowMetadata | undefined>
      message: Record<string, Message[] | undefined>
      part: Record<string, Part[] | undefined>
      permission: Record<string, PermissionRequest[] | undefined>
      question: Record<string, QuestionRequest[] | undefined>
    } = {
      session_status: {},
      session_diff: {},
      todo: {},
      message: { ses_1: [m] },
      part: { [m.id]: [part("prt_1", "ses_1", m.id)] },
      permission: {},
      question: {},
      workflow: {},
    }

    dropSessionCaches(store, ["ses_1"])

    expect(store.message.ses_1).toBeUndefined()
    expect(store.part[m.id]).toBeUndefined()
  })

  test("pickSessionCacheEvictions preserves requested sessions", () => {
    const seen = new Set(["ses_1", "ses_2", "ses_3"])

    const stale = pickSessionCacheEvictions({
      seen,
      keep: "ses_4",
      limit: 2,
      preserve: ["ses_1"],
    })

    expect(stale).toEqual(["ses_2", "ses_3"])
    expect([...seen]).toEqual(["ses_1", "ses_4"])
  })

  test("allows pinned sessions to exceed the LRU limit and evicts them after release", () => {
    const seen = new Set(["ses_1", "ses_2", "ses_3"])

    expect(pickSessionCacheEvictions({ seen, keep: "ses_4", limit: 2, preserve: ["ses_1", "ses_2", "ses_3"] })).toEqual(
      [],
    )
    expect([...seen]).toEqual(["ses_1", "ses_2", "ses_3", "ses_4"])
    expect(pickSessionCacheEvictions({ seen, keep: "ses_5", limit: 2 })).toEqual(["ses_1", "ses_2", "ses_3"])
    expect([...seen]).toEqual(["ses_4", "ses_5"])
  })
})
