import { createStore, produce } from "solid-js/store"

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

import { cmp } from "./utils"

export const SESSION_CACHE_LIMIT = 40

export const sessionCacheKey = (directory: string, id: string) => `${directory}\n${id}`

// Owned by GlobalSync; directory eviction clears these alongside the child stores.
export function createSessionCache() {
  const seen = new Map<string, Set<string>>()
  const tokens = new Map<string, object>()
  const inflight = new Map<string, Promise<void>>()
  const diff = new Map<string, Promise<void>>()
  const todo = new Map<string, Promise<void>>()
  const workflow = new Map<string, Promise<void>>()
  const [meta, setMeta] = createStore({
    limit: {} as Record<string, number>,
    complete: {} as Record<string, boolean>,
    loading: {} as Record<string, boolean>,
    at: {} as Record<string, number>,
  })

  // Invalidates pending writes and pagination; child-store data is removed by the caller.
  function clear(directory: string, ids = Array.from(seen.get(directory) ?? [])) {
    if (ids.length === 0) return
    setMeta(
      produce((draft) => {
        for (const id of ids) {
          const key = sessionCacheKey(directory, id)
          seen.get(directory)?.delete(id)
          tokens.delete(key)
          inflight.delete(key)
          inflight.delete(`${key}\nreload`)
          diff.delete(key)
          todo.delete(key)
          workflow.delete(key)
          delete draft.limit[key]
          delete draft.complete[key]
          delete draft.loading[key]
          delete draft.at[key]
        }
      }),
    )
    if (seen.get(directory)?.size === 0) seen.delete(directory)
  }

  return {
    seen,
    inflight,
    diff,
    todo,
    workflow,
    meta,
    setMeta,
    clear,
    track(directory: string, id: string) {
      const key = sessionCacheKey(directory, id)
      const token = tokens.get(key) ?? {}
      tokens.set(key, token)
      return () => tokens.get(key) === token
    },
    dispose() {
      for (const directory of seen.keys()) clear(directory)
    },
  }
}

export function createSessionPins(input: { pin: (directory: string) => void; unpin: (directory: string) => void }) {
  const pins = new Map<string, Map<string, number>>()
  return {
    pin(directory: string, id: string) {
      if (!directory || !id) return () => {}
      const sessions = pins.get(directory) ?? new Map<string, number>()
      pins.set(directory, sessions)
      sessions.set(id, (sessions.get(id) ?? 0) + 1)
      input.pin(directory)
      let active = true
      return () => {
        if (!active) return
        active = false
        const count = (sessions.get(id) ?? 1) - 1
        if (count > 0) sessions.set(id, count)
        if (count === 0) sessions.delete(id)
        if (sessions.size === 0) pins.delete(directory)
        input.unpin(directory)
      }
    },
    // A snapshot for eviction decisions, not a reactive subscription.
    preserve(directory: string) {
      return Array.from(pins.get(directory)?.keys() ?? [])
    },
  }
}

export function preserveSessions(next: Session[], previous: Session[], preserve: Iterable<string> = []) {
  const keep = new Set(preserve)
  const seen = new Set(next.map((session) => session.id))
  const retained = previous.filter((session) => {
    if (!keep.has(session.id) || seen.has(session.id)) return false
    seen.add(session.id)
    return !session.time?.archived
  })
  return [...next, ...retained].sort((a, b) => cmp(a.id, b.id))
}

type SessionCache = {
  outbox?: Record<string, unknown>
  session_status: Record<string, SessionStatus | undefined>
  session_diff: Record<string, FileDiff[] | undefined>
  todo: Record<string, Todo[] | undefined>
  workflow: Record<string, WorkflowMetadata | undefined>
  message: Record<string, Message[] | undefined>
  part: Record<string, Part[] | undefined>
  permission: Record<string, PermissionRequest[] | undefined>
  question: Record<string, QuestionRequest[] | undefined>
}

export function dropSessionCaches(store: SessionCache, sessionIDs: Iterable<string>) {
  const stale = new Set(Array.from(sessionIDs).filter(Boolean))
  if (stale.size === 0) return

  for (const key of Object.keys(store.part)) {
    const parts = store.part[key]
    if (!parts?.some((part) => stale.has(part?.sessionID ?? ""))) continue
    delete store.part[key]
  }

  for (const sessionID of stale) {
    if (store.outbox) delete store.outbox[sessionID]
    delete store.message[sessionID]
    delete store.todo[sessionID]
    delete store.workflow[sessionID]
    delete store.session_diff[sessionID]
    delete store.session_status[sessionID]
    delete store.permission[sessionID]
    delete store.question[sessionID]
  }
}

export function pickSessionCacheEvictions(input: {
  seen: Set<string>
  keep: string
  limit: number
  preserve?: Iterable<string>
}) {
  const stale: string[] = []
  const keep = new Set([input.keep, ...Array.from(input.preserve ?? [])])
  if (input.seen.has(input.keep)) input.seen.delete(input.keep)
  input.seen.add(input.keep)
  for (const id of input.seen) {
    if (input.seen.size - stale.length <= input.limit) break
    if (keep.has(id)) continue
    stale.push(id)
  }
  for (const id of stale) {
    input.seen.delete(id)
  }
  return stale
}
