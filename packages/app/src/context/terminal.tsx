import { useParams } from "@solidjs/router"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import {
  batch,
  createComponent,
  createContext,
  createEffect,
  createMemo,
  createRoot,
  getOwner,
  on,
  onCleanup,
  untrack,
  useContext,
  type ParentProps,
} from "solid-js"
import { createStore, produce } from "solid-js/store"

import type { Event } from "@opencode-ai/sdk/v2/client"
import { createSimpleContext } from "@opencode-ai/ui/context"

import { useSDK } from "./sdk"
import { useGlobalSDK } from "./global-sdk"
import type { Platform } from "./platform"
import { useLayout } from "./layout"
import { useSessionActive, useSessionScope } from "./session-view"
import { Persist, persisted, removePersisted } from "@/utils/persist"

export type LocalPTY = {
  id: string
  title: string
  titleNumber: number
  type?: "local" | "remote"
  remoteServerId?: string
  remoteLabel?: string
  rows?: number
  cols?: number
  buffer?: string
  scrollY?: number
  cursor?: number
}

const WORKSPACE_KEY = "__workspace__"
const MAX_TERMINAL_SESSIONS = 20

export function getWorkspaceTerminalCacheKey(dir: string) {
  return `${dir}:${WORKSPACE_KEY}`
}

export function getLegacyTerminalStorageKeys(dir: string, legacySessionID?: string) {
  if (!legacySessionID) return [`${dir}/terminal.v1`]
  return [`${dir}/terminal/${legacySessionID}.v1`, `${dir}/terminal.v1`]
}

type TerminalSession = ReturnType<typeof createWorkspaceTerminalSession>

type TerminalCacheEntry = {
  value: TerminalSession
  dispose: VoidFunction
  refs: number
}

const caches = new Set<Map<string, TerminalCacheEntry>>()
const WorkspaceTerminalContext = createContext<ReturnType<typeof createTerminalCache>>()

function createTerminalCache(load: (dir: string, directory: string, id?: string) => TerminalSession) {
  const owner = getOwner()
  const cache = new Map<string, TerminalCacheEntry>()
  caches.add(cache)

  onCleanup(() => {
    caches.delete(cache)
    for (const entry of cache.values()) entry.dispose()
    cache.clear()
  })

  const prune = () => {
    for (const [key, entry] of cache) {
      if (cache.size <= MAX_TERMINAL_SESSIONS) return
      if (entry.refs) continue
      entry.dispose()
      cache.delete(key)
    }
  }

  return (dir: string, directory: string, id?: string) => {
    const key = getWorkspaceTerminalCacheKey(dir)
    // Anchor roots to the cache owner, not the view or memo acquiring them.
    const entry =
      cache.get(key) ?? createRoot((dispose) => ({ value: load(dir, directory, id), dispose, refs: 0 }), owner)
    cache.delete(key)
    cache.set(key, entry)
    entry.refs++
    prune()
    onCleanup(() => {
      entry.refs--
      prune()
    })
    return entry.value
  }
}

export function WorkspaceTerminalProvider(props: ParentProps) {
  const sdk = useGlobalSDK()
  const cache = createTerminalCache((dir, directory, id) => {
    // The originating view may unmount; keep its directory but not its SDK lifetime.
    const client = createMemo(() => sdk.createClient({ directory, throwOnError: true }))
    const event = createGlobalEmitter<{ [K in Event["type"]]: Extract<Event, { type: K }> }>()
    const value = createWorkspaceTerminalSession(
      {
        get client() {
          return client()
        },
        event,
      },
      dir,
      id,
    )
    onCleanup(
      sdk.event.on(directory, (data) => {
        if (data.type === "pty.created") value.attachRemote(data.properties.info)
        event.emit(data.type, data)
      }),
    )
    return value
  })
  return createComponent(WorkspaceTerminalContext.Provider, {
    value: cache,
    get children() {
      return props.children
    },
  })
}

const trimTerminal = (pty: LocalPTY) => {
  if (!pty.buffer && pty.cursor === undefined && pty.scrollY === undefined) return pty
  return {
    ...pty,
    buffer: undefined,
    cursor: undefined,
    scrollY: undefined,
  }
}

export function clearWorkspaceTerminals(dir: string, sessionIDs?: string[], platform?: Platform) {
  const key = getWorkspaceTerminalCacheKey(dir)
  for (const cache of caches) {
    const entry = cache.get(key)
    entry?.value.clear()
  }

  removePersisted(Persist.workspace(dir, "terminal"), platform)

  const legacy = new Set(getLegacyTerminalStorageKeys(dir))
  for (const id of sessionIDs ?? []) {
    for (const key of getLegacyTerminalStorageKeys(dir, id)) {
      legacy.add(key)
    }
  }
  for (const key of legacy) {
    removePersisted({ key }, platform)
  }
}

function createWorkspaceTerminalSession(
  sdk: Pick<ReturnType<typeof useSDK>, "client" | "event">,
  dir: string,
  legacySessionID?: string,
) {
  const legacy = getLegacyTerminalStorageKeys(dir, legacySessionID)

  const numberFromTitle = (title: string) => {
    const match = title.match(/^Terminal (\d+)$/)
    if (!match) return
    const value = Number(match[1])
    if (!Number.isFinite(value) || value <= 0) return
    return value
  }

  const [store, setStore, _, ready] = persisted(
    Persist.workspace(dir, "terminal", legacy),
    createStore<{
      active?: string
      all: LocalPTY[]
    }>({
      all: [],
    }),
  )

  const pickNextTerminalNumber = () => {
    const existingTitleNumbers = new Set(
      store.all.flatMap((pty) => {
        const direct = Number.isFinite(pty.titleNumber) && pty.titleNumber > 0 ? pty.titleNumber : undefined
        if (direct !== undefined) return [direct]
        const parsed = numberFromTitle(pty.title)
        if (parsed === undefined) return []
        return [parsed]
      }),
    )

    return (
      Array.from({ length: existingTitleNumbers.size + 1 }, (_, index) => index + 1).find(
        (number) => !existingTitleNumbers.has(number),
      ) ?? 1
    )
  }

  const pickNextRemoteNumber = (serverId: string, label?: string) => {
    const existing = new Set(
      store.all.flatMap((pty) => {
        if (pty.remoteServerId !== serverId) return []
        if (!label) return []
        if (pty.title === `SSH ${label}`) return [1]
        const prefix = `SSH ${label} `
        if (!pty.title.startsWith(prefix)) return []
        const value = Number(pty.title.slice(prefix.length))
        if (!Number.isFinite(value) || value <= 0) return []
        return [value]
      }),
    )

    return (
      Array.from({ length: existing.size + 1 }, (_, index) => index + 1).find((number) => !existing.has(number)) ?? 1
    )
  }

  const removeExited = (id: string) => {
    const all = store.all
    const index = all.findIndex((x) => x.id === id)
    if (index === -1) return
    const active = store.active === id ? (index === 0 ? all[1]?.id : all[0]?.id) : store.active
    batch(() => {
      setStore("active", active)
      setStore(
        "all",
        produce((draft) => {
          draft.splice(index, 1)
        }),
      )
    })
  }

  const unsub = sdk.event.on("pty.exited", (event: { properties: { id: string } }) => {
    removeExited(event.properties.id)
  })
  onCleanup(unsub)

  const meta = { migrated: false }

  createEffect(() => {
    if (!ready()) return
    if (meta.migrated) return
    meta.migrated = true

    setStore("all", (all) => {
      const next = all.map((pty) => {
        const direct = Number.isFinite(pty.titleNumber) && pty.titleNumber > 0 ? pty.titleNumber : undefined
        if (direct !== undefined) return pty
        const parsed = numberFromTitle(pty.title)
        if (parsed === undefined) return pty
        return { ...pty, titleNumber: parsed }
      })
      if (next.every((pty, index) => pty === all[index])) return all
      return next
    })
  })

  return {
    ready,
    all: createMemo(() => store.all),
    active: createMemo(() => store.active),
    clear() {
      batch(() => {
        setStore("active", undefined)
        setStore("all", [])
      })
    },
    new() {
      const nextNumber = pickNextTerminalNumber()

      sdk.client.pty
        .create({ title: `Terminal ${nextNumber}` })
        .then((pty: { data?: { id?: string; title?: string } }) => {
          const id = pty.data?.id
          if (!id) return
          const newTerminal = {
            id,
            title: pty.data?.title ?? "Terminal",
            titleNumber: nextNumber,
            type: "local" as const,
          }
          setStore("all", store.all.length, newTerminal)
          setStore("active", id)
        })
        .catch((error: unknown) => {
          console.error("Failed to create terminal", error)
        })
    },
    newRemote(serverId: string, label?: string) {
      const nextNumber = pickNextTerminalNumber()
      const title = label ? `SSH ${label} ${pickNextRemoteNumber(serverId, label)}` : `SSH ${nextNumber}`

      sdk.client.pty
        .createRemote({ serverId, title })
        .then(
          (pty: {
            data?: {
              id?: string
              title?: string
              remote_server_id?: string
              remote_label?: string
              type?: "local" | "remote"
            }
          }) => {
            const id = pty.data?.id
            if (!id) return
            if (store.all.some((item) => item.id === id)) {
              setStore("active", id)
              return
            }
            setStore("all", store.all.length, {
              id,
              title: pty.data?.title ?? title,
              titleNumber: nextNumber,
              type: pty.data?.type ?? "remote",
              remoteServerId: pty.data?.remote_server_id ?? serverId,
              remoteLabel: pty.data?.remote_label ?? label,
            })
            setStore("active", id)
          },
        )
        .catch((error: unknown) => {
          console.error("Failed to create remote terminal", error)
        })
    },
    update(pty: Partial<LocalPTY> & { id: string }) {
      const index = store.all.findIndex((x) => x.id === pty.id)
      const previous = index >= 0 ? store.all[index] : undefined
      if (index >= 0) {
        setStore("all", index, (item) => ({ ...item, ...pty }))
      }
      sdk.client.pty
        .update({
          ptyID: pty.id,
          title: pty.title,
          size: pty.cols && pty.rows ? { rows: pty.rows, cols: pty.cols } : undefined,
        })
        .catch((error: unknown) => {
          if (previous) {
            const currentIndex = store.all.findIndex((item) => item.id === pty.id)
            if (currentIndex >= 0) setStore("all", currentIndex, previous)
          }
          console.error("Failed to update terminal", error)
        })
    },
    trim(id: string) {
      const index = store.all.findIndex((x) => x.id === id)
      if (index === -1) return
      setStore("all", index, (pty) => trimTerminal(pty))
    },
    trimAll() {
      setStore("all", (all) => {
        const next = all.map(trimTerminal)
        if (next.every((pty, index) => pty === all[index])) return all
        return next
      })
    },
    attachRemote(pty: {
      id: string
      title: string
      type?: "local" | "remote"
      remote_server_id?: string
      remote_label?: string
    }) {
      if (pty.type !== "remote") return
      const existing = store.all.findIndex((item) => item.id === pty.id)
      if (existing >= 0) {
        setStore("active", pty.id)
        return
      }
      setStore("all", store.all.length, {
        id: pty.id,
        title: pty.title,
        titleNumber: pickNextTerminalNumber(),
        type: "remote",
        remoteServerId: pty.remote_server_id,
        remoteLabel: pty.remote_label,
      })
      setStore("active", pty.id)
    },
    async clone(id: string) {
      const index = store.all.findIndex((x) => x.id === id)
      const pty = store.all[index]
      if (!pty) return
      const clone = await (
        pty.remoteServerId
          ? sdk.client.pty.createRemote({
              serverId: pty.remoteServerId,
              title: pty.title,
            })
          : sdk.client.pty.create({
              title: pty.title,
            })
      ).catch((error: unknown) => {
        console.error("Failed to clone terminal", error)
        return undefined
      })
      if (!clone?.data) return

      const active = store.active === pty.id

      batch(() => {
        setStore("all", index, {
          id: clone.data.id,
          title: clone.data.title ?? pty.title,
          titleNumber: pty.titleNumber,
          type: pty.type,
          remoteServerId: pty.remoteServerId,
          remoteLabel: pty.remoteLabel,
          // New PTY process, so start clean.
          buffer: undefined,
          cursor: undefined,
          scrollY: undefined,
          rows: undefined,
          cols: undefined,
        })
        if (active) {
          setStore("active", clone.data.id)
        }
      })
    },
    open(id: string) {
      setStore("active", id)
    },
    next() {
      const index = store.all.findIndex((x) => x.id === store.active)
      if (index === -1) return
      const nextIndex = (index + 1) % store.all.length
      setStore("active", store.all[nextIndex]?.id)
    },
    previous() {
      const index = store.all.findIndex((x) => x.id === store.active)
      if (index === -1) return
      const prevIndex = index === 0 ? store.all.length - 1 : index - 1
      setStore("active", store.all[prevIndex]?.id)
    },
    async close(id: string) {
      const index = store.all.findIndex((f) => f.id === id)
      if (index !== -1) {
        batch(() => {
          if (store.active === id) {
            const next = index > 0 ? store.all[index - 1]?.id : store.all[1]?.id
            setStore("active", next)
          }
          setStore(
            "all",
            produce((all) => {
              all.splice(index, 1)
            }),
          )
        })
      }

      await sdk.client.pty.remove({ ptyID: id }).catch((error: unknown) => {
        console.error("Failed to close terminal", error)
      })
    },
    move(id: string, to: number) {
      const index = store.all.findIndex((f) => f.id === id)
      if (index === -1) return
      setStore(
        "all",
        produce((all) => {
          all.splice(to, 0, all.splice(index, 1)[0])
        }),
      )
    },
  }
}

export const { use: useTerminal, provider: TerminalProvider } = createSimpleContext({
  name: "Terminal",
  gate: false,
  init: () => {
    const sdk = useSDK()
    const layout = useLayout()
    const params = useParams()
    const active = useSessionActive()
    const session = useSessionScope()
    const pool = useContext(WorkspaceTerminalContext)
    const cache = pool ?? createTerminalCache((dir, _, id) => createWorkspaceTerminalSession(sdk, dir, id))
    const workspace = createMemo(() =>
      cache(
        params.dir!,
        sdk.directory,
        untrack(() => params.id),
      ),
    )

    const unsubCreated = sdk.event.on(
      "pty.created",
      (event: {
        properties: {
          info?: {
            id: string
            title: string
            type?: "local" | "remote"
            remote_server_id?: string
            remote_label?: string
          }
        }
      }) => {
        const info = event.properties.info
        if (!info || info.type !== "remote") return
        if (!pool) workspace().attachRemote(info)
        if (!active() || !params.dir) return
        layout.view(`${params.dir}${session() ? "/" + session() : ""}`).terminal.open()
      },
    )
    onCleanup(unsubCreated)

    createEffect(
      on(
        () => ({ dir: params.dir, id: params.id, workspace: workspace() }),
        (next, prev) => {
          if (pool) return
          if (!prev?.dir) return
          if (next.dir === prev.dir && next.id === prev.id) return
          if (next.dir === prev.dir && next.id) return
          prev.workspace.trimAll()
        },
        { defer: true },
      ),
    )

    return {
      ready: () => workspace().ready(),
      all: () => workspace().all(),
      active: () => workspace().active(),
      new: () => workspace().new(),
      newRemote: (serverId: string, label?: string) => workspace().newRemote(serverId, label),
      update: (pty: Partial<LocalPTY> & { id: string }) => workspace().update(pty),
      trim: (id: string) => workspace().trim(id),
      trimAll: () => workspace().trimAll(),
      clone: (id: string) => workspace().clone(id),
      open: (id: string) => workspace().open(id),
      close: (id: string) => workspace().close(id),
      move: (id: string, to: number) => workspace().move(id, to),
      next: () => workspace().next(),
      previous: () => workspace().previous(),
    }
  },
})
