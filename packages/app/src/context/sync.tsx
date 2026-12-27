import { batch, createEffect, createMemo, onCleanup } from "solid-js"
import { produce, reconcile } from "solid-js/store"
import { useParams } from "@solidjs/router"
import type { Message, Part } from "@opencode-ai/sdk/v2/client"
import { Binary } from "@opencode-ai/util/binary"
import { retry } from "@opencode-ai/util/retry"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { reconcileSessionStatus } from "./global-sync/bootstrap"
import { confirm } from "./global-sync/outbox"
import {
  SESSION_CACHE_LIMIT,
  dropSessionCaches,
  pickSessionCacheEvictions,
  preserveSessions,
  sessionCacheKey as keyFor,
} from "./global-sync/session-cache"
import { useGlobalSync } from "./global-sync"
import { useSDK } from "./sdk"
import { useSessionView } from "./session-view"
import * as MessageOrder from "@/utils/message"
import { settle } from "@/utils/revalidate"

function sortParts(parts: Part[]) {
  return parts.filter((part) => !!part?.id).sort((a, b) => cmp(a.id, b.id))
}

function runInflight(map: Map<string, Promise<void>>, key: string, task: () => Promise<void>) {
  const pending = map.get(key)
  if (pending) return pending
  const promise = task().finally(() => {
    if (map.get(key) === promise) map.delete(key)
  })
  map.set(key, promise)
  return promise
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

type OptimisticStore = {
  message: Record<string, Message[] | undefined>
  part: Record<string, Part[] | undefined>
}

type OptimisticAddInput = {
  sessionID: string
  message: Message
  parts: Part[]
}

type OptimisticRemoveInput = {
  sessionID: string
  messageID: string
}

export function applyOptimisticAdd(draft: OptimisticStore, input: OptimisticAddInput) {
  const messages = draft.message[input.sessionID]
  draft.message[input.sessionID] = MessageOrder.upsert(messages ?? [], input.message)
  draft.part[input.message.id] = sortParts(input.parts)
}

export function applyOptimisticRemove(draft: OptimisticStore, input: OptimisticRemoveInput) {
  const messages = draft.message[input.sessionID]
  if (messages) draft.message[input.sessionID] = MessageOrder.remove(messages, input.messageID)
  delete draft.part[input.messageID]
}

function setOptimisticAdd(setStore: (...args: unknown[]) => void, input: OptimisticAddInput) {
  setStore("message", input.sessionID, (messages: Message[] | undefined) => {
    return MessageOrder.upsert(messages ?? [], input.message)
  })
  setStore("part", input.message.id, sortParts(input.parts))
}

function setOptimisticRemove(setStore: (...args: unknown[]) => void, input: OptimisticRemoveInput) {
  setStore("message", input.sessionID, (messages: Message[] | undefined) => {
    if (!messages) return messages
    return MessageOrder.remove(messages, input.messageID)
  })
  setStore("part", (part: Record<string, Part[] | undefined>) => {
    if (!(input.messageID in part)) return part
    const next = { ...part }
    delete next[input.messageID]
    return next
  })
}

export const { use: useSync, provider: SyncProvider } = createSimpleContext({
  name: "Sync",
  init: () => {
    const globalSync = useGlobalSync()
    const sdk = useSDK()
    const cache = globalSync.session.cache

    if (useSessionView()) {
      const params = useParams()
      createEffect(() => {
        if (!params.id) return
        onCleanup(globalSync.session.pin(sdk.directory, params.id))
      })
    }

    type Child = ReturnType<(typeof globalSync)["child"]>
    type Setter = Child[1]

    const current = createMemo(() => globalSync.child(sdk.directory))
    const target = (directory?: string) => {
      if (!directory || directory === sdk.directory) return current()
      return globalSync.child(directory)
    }
    const absolute = (path: string) => (current()[0].path.directory + "/" + path).replace("//", "/")
    const messagePageSize = 200

    const getSession = (sessionID: string) => {
      const store = current()[0]
      const match = Binary.search(store.session, sessionID, (s) => s.id)
      if (match.found) return store.session[match.index]
      return undefined
    }

    const evict = (directory: string, setStore: Setter, sessionIDs: string[]) => {
      if (sessionIDs.length === 0) return
      batch(() => {
        cache.clear(directory, sessionIDs)
        for (const sessionID of sessionIDs) {
          globalSync.todo.set(sessionID, undefined)
          globalSync.workflow.set(sessionID, undefined)
        }
        setStore(
          produce((draft) => {
            dropSessionCaches(draft, sessionIDs)
          }),
        )
      })
    }

    const touch = (directory: string, setStore: Setter, sessionID: string) => {
      const seen = cache.seen.get(directory) ?? new Set<string>()
      cache.seen.set(directory, seen)
      const stale = pickSessionCacheEvictions({
        seen,
        keep: sessionID,
        limit: SESSION_CACHE_LIMIT,
        preserve: globalSync.session.preserve(directory),
      })
      evict(directory, setStore, stale)
      return cache.track(directory, sessionID)
    }

    const fetchMessages = async (input: { client: typeof sdk.client; sessionID: string; limit: number }) => {
      const messages = await retry(() =>
        input.client.session.messages({ sessionID: input.sessionID, limit: input.limit }),
      )
      const items = (messages.data ?? []).filter((x) => !!x?.info?.id)
      const session = MessageOrder.sort(items.map((x) => x.info))
      const part = items.map((message) => ({ id: message.info.id, part: sortParts(message.parts) }))
      return {
        session,
        part,
        complete: session.length < input.limit,
      }
    }

    const loadMessages = async (input: {
      directory: string
      client: typeof sdk.client
      setStore: Setter
      sessionID: string
      limit: number
      valid: () => boolean
    }) => {
      const key = keyFor(input.directory, input.sessionID)
      if (!input.valid() || cache.meta.loading[key]) return false

      cache.setMeta("loading", key, true)
      try {
        const next = await settle(
          () => globalSync.message.revision(input.directory, input.sessionID),
          () => fetchMessages(input),
        )
        if (!next) return false
        if (!input.valid()) return false
        batch(() => {
          input.setStore("message", input.sessionID, reconcile(next.session, { key: "id" }))
          for (const p of next.part) {
            input.setStore("part", p.id, p.part)
          }
          confirm(globalSync.child(input.directory)[0], input.setStore, input.sessionID)
          cache.setMeta("limit", key, input.limit)
          cache.setMeta("complete", key, next.complete)
        })
        return true
      } finally {
        if (input.valid()) cache.setMeta("loading", key, false)
      }
    }

    return {
      get data() {
        return current()[0]
      },
      get set(): Setter {
        return current()[1]
      },
      get status() {
        return current()[0].status
      },
      get ready() {
        return current()[0].status !== "loading"
      },
      get project() {
        const store = current()[0]
        const match = Binary.search(globalSync.data.project, store.project, (p) => p.id)
        if (match.found) return globalSync.data.project[match.index]
        return undefined
      },
      session: {
        get: getSession,
        optimistic: {
          add(input: { directory?: string; sessionID: string; message: Message; parts: Part[] }) {
            globalSync.message.bump(input.directory ?? sdk.directory, input.sessionID)
            const [, setStore] = target(input.directory)
            setOptimisticAdd(setStore as (...args: unknown[]) => void, input)
          },
          remove(input: { directory?: string; sessionID: string; messageID: string }) {
            globalSync.message.bump(input.directory ?? sdk.directory, input.sessionID)
            const [, setStore] = target(input.directory)
            setOptimisticRemove(setStore as (...args: unknown[]) => void, input)
          },
        },
        addOptimisticMessage(input: {
          sessionID: string
          messageID: string
          parts: Part[]
          agent: string
          model: { providerID: string; modelID: string }
          variant?: string
        }) {
          const message: Message = {
            id: input.messageID,
            sessionID: input.sessionID,
            role: "user",
            time: { created: Date.now() },
            agent: input.agent,
            model: input.model,
            variant: input.variant,
          }
          globalSync.message.bump(sdk.directory, input.sessionID)
          const [, setStore] = target()
          setOptimisticAdd(setStore as (...args: unknown[]) => void, {
            sessionID: input.sessionID,
            message,
            parts: input.parts,
          })
        },
        async sync(sessionID: string) {
          const directory = sdk.directory
          const client = sdk.client
          const [store, setStore] = globalSync.child(directory)
          const key = keyFor(directory, sessionID)

          const valid = touch(directory, setStore, sessionID)

          const cached = store.message[sessionID]
          const hasSession = Binary.search(store.session, sessionID, (s) => s.id).found
          if (cached !== undefined && hasSession && cache.meta.limit[key] !== undefined) {
            const sorted = MessageOrder.sort(cached)
            if (sorted.some((message, index) => message.id !== cached[index]?.id)) {
              setStore("message", sessionID, reconcile(sorted, { key: "id" }))
            }
            return
          }

          return runInflight(cache.inflight, key, async () => {
            const limit = Math.max(cache.meta.limit[key] ?? messagePageSize, cached?.length ?? 0)
            const sessionReq = hasSession
              ? Promise.resolve()
              : retry(() => client.session.get({ sessionID })).then((session) => {
                  if (!valid()) return
                  const data = session.data
                  if (!data) return
                  setStore(
                    "session",
                    produce((draft) => {
                      const match = Binary.search(draft, sessionID, (s) => s.id)
                      if (match.found) {
                        draft[match.index] = data
                        return
                      }
                      draft.splice(match.index, 0, data)
                    }),
                  )
                })

            const [, loaded] = await Promise.all([
              sessionReq,
              loadMessages({
                directory,
                client,
                setStore,
                sessionID,
                limit,
                valid,
              }),
            ])
            if (loaded && valid()) cache.setMeta("at", key, Date.now())
          })
        },
        async reload(sessionID: string) {
          const directory = sdk.directory
          const client = sdk.client
          const [store, setStore] = globalSync.child(directory)
          const key = keyFor(directory, sessionID)
          const valid = touch(directory, setStore, sessionID)
          const limit = Math.max(cache.meta.limit[key] ?? messagePageSize, store.message[sessionID]?.length ?? 0)

          return runInflight(cache.inflight, `${key}\nreload`, async () => {
            const revision = globalSync.message.revision(directory, sessionID)
            const [session, status, loaded] = await Promise.all([
              retry(() => client.session.get({ sessionID })),
              retry(() => client.session.status()),
              loadMessages({
                directory,
                client,
                setStore,
                sessionID,
                limit,
                valid,
              }),
            ])
            if (!valid()) return
            if (revision !== globalSync.message.revision(directory, sessionID)) return
            batch(() => {
              if (session.data) {
                setStore(
                  "session",
                  produce((draft) => {
                    const match = Binary.search(draft, sessionID, (s) => s.id)
                    if (match.found) {
                      draft[match.index] = session.data!
                      return
                    }
                    draft.splice(match.index, 0, session.data!)
                  }),
                )
              }
              reconcileSessionStatus({
                store,
                setStore,
                status: status.data ?? {},
                keep: Object.keys(status.data ?? {}).filter((id) => id !== sessionID),
              })
              if (loaded) cache.setMeta("at", key, Date.now())
            })
          })
        },
        fresh(sessionID: string, ttl: number) {
          return Date.now() - (cache.meta.at[keyFor(sdk.directory, sessionID)] ?? 0) <= ttl
        },
        async diff(sessionID: string) {
          const directory = sdk.directory
          const client = sdk.client
          const [store, setStore] = globalSync.child(directory)
          const valid = touch(directory, setStore, sessionID)
          if (store.session_diff[sessionID] !== undefined) return

          const key = keyFor(directory, sessionID)
          return runInflight(cache.diff, key, () =>
            retry(() => client.session.diff({ sessionID })).then((diff) => {
              if (!valid()) return
              setStore("session_diff", sessionID, reconcile(diff.data ?? [], { key: "file" }))
            }),
          )
        },
        async todo(sessionID: string) {
          const directory = sdk.directory
          const client = sdk.client
          const [store, setStore] = globalSync.child(directory)
          const valid = touch(directory, setStore, sessionID)
          const existing = store.todo[sessionID]
          const cached = globalSync.data.session_todo[sessionID]
          if (existing !== undefined) {
            if (cached === undefined) {
              globalSync.todo.set(sessionID, existing)
            }
            return
          }

          if (cached !== undefined) {
            setStore("todo", sessionID, reconcile(cached, { key: "id" }))
          }

          const key = keyFor(directory, sessionID)
          return runInflight(cache.todo, key, () =>
            retry(() => client.session.todo({ sessionID })).then((todo) => {
              if (!valid()) return
              const list = todo.data ?? []
              setStore("todo", sessionID, reconcile(list, { key: "id" }))
              globalSync.todo.set(sessionID, list)
            }),
          )
        },
        async workflow(sessionID: string) {
          const directory = sdk.directory
          const client = sdk.client
          const [store, setStore] = globalSync.child(directory)
          const valid = touch(directory, setStore, sessionID)
          const existing = store.workflow[sessionID]
          const cached = globalSync.data.session_workflow[sessionID]
          if (existing !== undefined) {
            if (cached === undefined) {
              globalSync.workflow.set(sessionID, existing)
            }
            return
          }

          if (cached !== undefined) {
            setStore("workflow", sessionID, reconcile(cached))
          }

          const key = keyFor(directory, sessionID)
          return runInflight(cache.workflow, key, () =>
            retry(() => client.session.workflow({ sessionID })).then((res) => {
              if (!valid()) return
              const data = res.data ?? undefined
              if (!data) return
              setStore("workflow", sessionID, reconcile(data))
              globalSync.workflow.set(sessionID, data)
            }),
          )
        },
        history: {
          more(sessionID: string) {
            const store = current()[0]
            const key = keyFor(sdk.directory, sessionID)
            if (store.message[sessionID] === undefined) return false
            if (cache.meta.limit[key] === undefined) return false
            if (cache.meta.complete[key]) return false
            return true
          },
          loading(sessionID: string) {
            const key = keyFor(sdk.directory, sessionID)
            return cache.meta.loading[key] ?? false
          },
          async loadMore(sessionID: string, count?: number) {
            const directory = sdk.directory
            const client = sdk.client
            const [store, setStore] = globalSync.child(directory)
            const valid = touch(directory, setStore, sessionID)
            const key = keyFor(directory, sessionID)
            const step = count ?? messagePageSize
            if (cache.meta.loading[key]) return
            if (cache.meta.complete[key]) return

            const currentLimit = Math.max(
              cache.meta.limit[key] ?? messagePageSize,
              store.message[sessionID]?.length ?? 0,
            )
            await loadMessages({
              directory,
              client,
              setStore,
              sessionID,
              limit: currentLimit + step,
              valid,
            })
          },
        },
        evict(sessionID: string, directory = sdk.directory) {
          if (globalSync.session.preserve(directory).includes(sessionID)) return
          const [, setStore] = globalSync.child(directory)
          evict(directory, setStore, [sessionID])
        },
        fetch: async (count = 10) => {
          const directory = sdk.directory
          const client = sdk.client
          const [store, setStore] = globalSync.child(directory)
          setStore("limit", (x) => x + count)
          await client.session.list().then((x) => {
            const sessions = (x.data ?? []).filter((s) => !!s?.id).sort((a, b) => cmp(a.id, b.id))
            setStore(
              "session",
              reconcile(
                preserveSessions(
                  sessions.slice(0, store.limit),
                  [...sessions, ...store.session],
                  globalSync.session.preserve(directory),
                ),
                { key: "id" },
              ),
            )
          })
        },
        more: createMemo(() => current()[0].session.length >= current()[0].limit),
        archive: async (sessionID: string) => {
          const directory = sdk.directory
          const client = sdk.client
          const [, setStore] = globalSync.child(directory)
          await client.session.update({ sessionID, time: { archived: Date.now() } })
          evict(directory, setStore, [sessionID])
          setStore(
            produce((draft) => {
              const match = Binary.search(draft.session, sessionID, (s) => s.id)
              if (match.found) draft.session.splice(match.index, 1)
            }),
          )
        },
      },
      absolute,
      get directory() {
        return current()[0].path.directory
      },
    }
  },
})
