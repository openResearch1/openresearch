import { useBeforeLeave, useLocation, useNavigate, type LocationChange, type NavigateOptions } from "@solidjs/router"
import {
  batch,
  createContext,
  createMemo,
  createRenderEffect,
  on,
  onCleanup,
  untrack,
  useContext,
  type ParentProps,
} from "solid-js"
import { createStore, produce } from "solid-js/store"

import type { Session } from "@opencode-ai/sdk/v2/client"
import { showToast } from "@opencode-ai/ui/toast"
import { base64Encode } from "@opencode-ai/util/encode"

import { useGlobalSDK } from "./global-sdk"
import { useGlobalSync } from "./global-sync"
import { useLanguage } from "./language"
import { useLayout } from "./layout"
import { usePlatform } from "./platform"
import { useServer, type ServerConnection } from "./server"
import { workspaceKey } from "@/pages/layout/helpers"
import { Persist, persisted } from "@/utils/persist"
import {
  restoreSessionTabs,
  sessionTabHref,
  sessionTabKey,
  sessionTabRoute,
  warmSessionTabs,
  type SessionTab,
  type SessionSelection,
} from "@/utils/session-tabs"

export type { SessionTab } from "@/utils/session-tabs"

type Route = NonNullable<ReturnType<typeof sessionTabRoute>> & { root?: string }

function createSessionTabs() {
  const location = useLocation()
  const navigate = useNavigate()
  const server = useServer()
  const sdk = useGlobalSDK()
  const sync = useGlobalSync()
  const layout = useLayout()
  const language = useLanguage()
  const key = server.key
  let disposed = false
  let destination: string | undefined
  let queued = false
  let pending: VoidFunction | undefined
  let version = 0
  let resolving = false
  const closed = new Set<string>()
  const alive = () => !disposed && server.key === key
  onCleanup(() => {
    disposed = true
    pending = undefined
  })
  const [store, setStore, , ready] = persisted(
    { ...Persist.global(`session-tabs.v1:${server.key}`), migrate: restoreSessionTabs },
    createStore<{ all: SessionTab[] }>({ all: [] }),
  )
  const [state, setState] = createStore({
    hot: [] as string[],
    revision: 0,
    busy: {} as Record<string, boolean>,
    selected: undefined as string | undefined,
    href: "",
  })
  // Router sources must be immutable snapshots, not mutable Solid store proxies.
  const locations = new Map<string, LocationChange>()
  const inflight = new Map<string, Promise<Session | undefined>>()
  const removed = new Set<string>()
  const parents = new Map<string, string | undefined>()
  const href = () => location.pathname + location.search + location.hash
  const route = createMemo(() => sessionTabRoute(location.pathname + location.search + location.hash))
  const selection = createMemo(() => store.all.find((tab) => tab.id === state.selected)?.id)
  // Keep pending views mounted, but never expose a stale session as the active URL.
  const active = () => (alive() && state.href === href() ? selection() : undefined)

  const info = (directory: string, id: string) => sync.peek(directory)?.session.find((session) => session.id === id)

  const ancestry = (directory: string, session: string): { root?: string; missing?: string } => {
    const seen = new Map<string, string | undefined>()
    let id = session
    while (!seen.has(id)) {
      const key = sessionTabKey({ directory, session: id })
      const session = info(directory, id)
      if (removed.has(id) || session?.time.archived || (!session && !parents.has(key))) return { missing: id }
      const parent = session ? session.parentID : parents.get(key)
      // Cached metadata supersedes retained edges, including reparenting into an incomplete chain.
      if (session && parents.has(key)) parents.set(key, parent)
      seen.set(id, parent)
      if (!parent) {
        seen.forEach((parent, id) => parents.set(sessionTabKey({ directory, session: id }), parent))
        return { root: id }
      }
      id = parent
    }
    return {}
  }

  const resolve = async (next: Route, valid: () => boolean): Promise<Route | undefined> => {
    if (!next.session) return next
    while (valid()) {
      const chain = ancestry(next.directory, next.session)
      if (chain.root) return { ...next, root: chain.root }
      const id = chain.missing
      if (!id) throw new Error("Cyclic session ancestry")
      const key = sessionTabKey({ directory: next.directory, session: id })
      const request =
        inflight.get(key) ??
        sdk.client.session
          .get({ directory: next.directory, sessionID: id }, { throwOnError: true })
          .then((result) => result.data)
          .finally(() => inflight.delete(key))
      inflight.set(key, request)
      const session = await request
      if (!valid()) return
      if (!session || session.id !== id || session.time.archived || removed.has(id)) {
        throw new Error("Session is unavailable")
      }
      const [, set] = sync.child(next.directory, { bootstrap: false })
      set("session", (all) =>
        all.some((item) => item.id === id)
          ? all
          : [...all, session].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      )
    }
  }

  const remove = (id: string) => {
    setStore("all", (all) => all.filter((tab) => tab.id !== id))
    setState("hot", (hot) => hot.filter((key) => key !== id))
    setState(
      produce((draft) => {
        delete draft.busy[id]
      }),
    )
    locations.delete(id)
  }

  // Repair legacy ownership using cached metadata only; cold tabs never trigger fetches.
  const consolidate = () => {
    if (!ready() || !alive()) return
    const groups = new Map<string, { tab: SessionTab; root?: string }[]>()
    store.all.forEach((tab) => {
      const root = tab.session ? (ancestry(tab.directory, tab.session).root ?? tab.root) : undefined
      const key = sessionTabKey({ ...tab, root })
      const group = groups.get(key) ?? []
      group.push({ tab, root })
      groups.set(key, group)
    })
    untrack(() =>
      batch(() => {
        const selected = selection()
        for (const group of groups.values()) {
          const { tab, root } =
            group.find((item) => item.root && item.tab.root === item.root) ??
            group.find((item) => item.tab.session === item.root) ??
            group[0]
          const source = group.find((item) => item.tab.id === selected)?.tab
          const changed = (tab.root ?? tab.session) !== (root ?? tab.session)
          const title = (root ? info(tab.directory, root)?.title : undefined) || (changed ? undefined : tab.title)
          if (root !== tab.root || title !== tab.title) {
            setStore("all", (item) => item.id === tab.id, { root, title })
          }
          if (source && source.id !== tab.id) {
            setState("selected", tab.id)
            setStore("all", (item) => item.id === tab.id, {
              session: source.session,
              draft: source.draft,
              href: source.href,
            })
            const snapshot = locations.get(source.id)
            if (snapshot) locations.set(tab.id, snapshot)
            setState("revision", (revision) => revision + 1)
            setState("hot", warmSessionTabs(state.hot, tab.id))
          }
          group.filter((item) => item.tab.id !== tab.id).forEach((item) => remove(item.tab.id))
        }
      }),
    )
  }

  useBeforeLeave((event) => {
    if (!alive() || typeof event.to !== "string" || sessionTabRoute(event.to)) return
    // Layout owns non-session navigation, including transitions that have not committed yet.
    destination = undefined
  })

  const redirect = () => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (!alive() || destination === undefined) return
      navigate(store.all.find((tab) => tab.id === destination)?.href ?? "/", { scroll: false })
    })
  }

  const select = (id: string) => {
    if (!alive()) return
    const tab = store.all.find((tab) => tab.id === id)
    if (!tab) return
    destination = undefined
    closed.clear()
    navigate(tab.href, { scroll: false, state: locations.get(id)?.state })
  }
  const close = (id: string) => {
    if (!alive()) return
    const index = store.all.findIndex((tab) => tab.id === id)
    if (index < 0) return
    version++
    const selected = selection() === id || destination === id
    const next = store.all[index + 1] ?? store.all[index - 1]
    closed.add(sessionTabKey(store.all[index]))
    if (selected) destination = next?.id ?? ""
    if (resolving && !selected && destination === undefined) destination = selection() ?? ""
    batch(() => remove(id))
    // Closing a tab never deletes a session, draft, or workspace PTY.
    if (selected || resolving) redirect()
  }
  const removeProject = (directories: string[]) => {
    if (!alive()) return
    const keys = new Set(directories.map(workspaceKey))
    batch(() => {
      store.all.filter((tab) => keys.has(workspaceKey(tab.directory))).forEach((tab) => close(tab.id))
      parents.forEach((_, key) => {
        if (keys.has(workspaceKey(JSON.parse(key)[0]))) parents.delete(key)
      })
      // A pending deep link may not have committed a tab yet.
      const current = route()
      if (!resolving || !current || !keys.has(workspaceKey(current.directory))) return
      version++
      destination ??= selection() ?? ""
      redirect()
    })
  }
  const replace = (id: string, href: string) => {
    if (!alive()) return
    const tab = store.all.find((tab) => tab.id === id)
    const next: Route | undefined = sessionTabRoute(href)
    if (!tab || !next) return
    // Promotion creates a root; canonicalization preserves this view's existing owner.
    next.root = next.session === tab.session ? tab.root : next.session
    const selected = active() === id
    const duplicate = store.all.find((tab) => tab.id !== id && sessionTabKey(tab) === sessionTabKey(next))
    if (duplicate) {
      batch(() => {
        close(id)
        if (!selected) return
        setStore("all", (tab) => tab.id === duplicate.id, next)
        locations.set(duplicate.id, { value: href, scroll: false })
        setState("revision", (revision) => revision + 1)
        select(duplicate.id)
      })
      return
    }
    batch(() => {
      if (!tab.session && next.session) {
        const source = layout.tabs(`${base64Encode(tab.directory)}${tab.draft ? `/draft-${tab.draft}` : ""}`)
        const target = layout.tabs(`${base64Encode(next.directory)}/${next.session}`)
        if (target.all().length === 0 && source.all().length > 0) {
          target.setAll([...source.all()])
          target.setActive(source.active())
          source.setAll([])
          source.setActive(undefined)
        }
      }
      setStore("all", (tab) => tab.id === id, { ...next, title: undefined })
      if (selected) setState("href", href)
      locations.set(id, { value: href, scroll: false })
      setState("revision", (revision) => revision + 1)
      if (selected) navigate(href, { replace: true, scroll: false })
    })
  }

  createRenderEffect(consolidate)
  createRenderEffect(
    on(
      () => [ready(), href(), location.state] as const,
      ([loaded, url, value]) => {
        if (!loaded || !alive()) return
        const current = ++version
        resolving = false
        if (url === "/" && pending) {
          const action = pending
          pending = undefined
          action()
          return
        }
        const next = sessionTabRoute(url)
        if (!next) {
          setState("selected", undefined)
          destination = undefined
          closed.clear()
          return
        }
        const valid = () => alive() && current === version && href() === url
        const commit = (next: Route | undefined) => {
          if (!next || !valid()) return
          resolving = false
          if (destination !== undefined && closed.has(sessionTabKey(next))) {
            redirect()
            return
          }
          destination = undefined
          closed.clear()
          untrack(() =>
            batch(() => {
              consolidate()
              const tab = store.all.find((tab) => sessionTabKey(tab) === sessionTabKey(next))
              const id = tab?.id ?? crypto.randomUUID()
              if (!tab) setStore("all", store.all.length, { id, ...next })
              if (tab && (tab.href !== next.href || tab.root !== next.root)) {
                setStore("all", (tab) => tab.id === id, next)
              }
              locations.set(id, { value: url, state: value, scroll: false })
              setState({ selected: id, href: url })
              setState("revision", (revision) => revision + 1)
              setState("hot", warmSessionTabs(state.hot, id))
            }),
          )
        }
        const root = next.session ? ancestry(next.directory, next.session).root : undefined
        if (!next.session || root) return commit({ ...next, root })
        resolving = true
        void resolve(next, valid)
          .then(commit)
          .catch((error) => {
            if (!valid()) return
            const root = next.session ? ancestry(next.directory, next.session).root : undefined
            if (root) return commit({ ...next, root })
            resolving = false
            showToast({
              variant: "error",
              title: language.t("common.requestFailed"),
              description: error instanceof Error ? error.message : String(error),
            })
            navigate(store.all.find((tab) => tab.id === selection())?.href ?? "/", { replace: true, scroll: false })
          })
      },
    ),
  )

  onCleanup(
    sdk.event.listen((event) => {
      if (!alive()) return
      const data = event.details
      if (data.type === "project.deleted") {
        const project = data.properties
        removeProject([
          project.worktree,
          ...project.sandboxes,
          ...[...store.all, route()].flatMap((tab) =>
            tab && sync.peek(tab.directory)?.project === project.id ? [tab.directory] : [],
          ),
        ])
        return
      }
      if (data.type === "session.status") {
        store.all
          .filter((tab) => (tab.root ?? tab.session) === data.properties.sessionID)
          .forEach((tab) => {
            setState("busy", tab.id, data.properties.status.type !== "idle")
          })
        return
      }
      if (data.type !== "session.updated" && data.type !== "session.deleted") return
      const info = data.properties.info
      const deleted = data.type === "session.deleted" || !!info.time.archived
      if (deleted) removed.add(info.id)
      if (!deleted) removed.delete(info.id)
      store.all
        .filter((tab) => (tab.root ?? tab.session) === info.id || tab.session === info.id)
        .forEach((tab) => {
          const root = tab.root ?? tab.session
          if (deleted) {
            if (root === info.id) return close(tab.id)
            if (!root) return
            const href = `/${base64Encode(tab.directory)}/session/${root}`
            const selected = active() === tab.id
            batch(() => {
              setStore("all", (item) => item.id === tab.id, { session: root, href })
              locations.set(tab.id, { value: href, scroll: false })
              setState("revision", (revision) => revision + 1)
              if (selected) {
                version++
                navigate(href, { replace: true, scroll: false })
              }
            })
            return
          }
          if (root !== info.id || tab.title === info.title) return
          setStore("all", (item) => item.id === tab.id, "title", info.title)
        })
    }),
  )

  const home = (action: VoidFunction) => {
    if (!alive()) return
    destination = undefined
    closed.clear()
    if (location.pathname + location.search + location.hash === "/") return action()
    pending = action
    navigate("/", { scroll: false })
  }

  return {
    all: () => store.all,
    selection: (id: string) => store.all.find((tab) => tab.id === id)?.selection,
    setSelection(id: string, value: Partial<SessionSelection>) {
      if (!alive() || !store.all.some((tab) => tab.id === id)) return
      setStore(
        "all",
        (tab) => tab.id === id,
        "selection",
        (previous) => ({
          model: {},
          variant: {},
          initialized: false,
          ...previous,
          ...value,
        }),
      )
    },
    active,
    hot: () => state.hot,
    location: (id: string) => {
      state.revision
      return locations.get(id)!
    },
    select,
    close,
    removeProject,
    promote: replace,
    home,
    switchServer(key: ServerConnection.Key) {
      home(() => server.setActive(key))
    },
    navigate(id: string, to: string | number, options?: Partial<NavigateOptions>) {
      if (!alive()) return
      const tab = store.all.find((tab) => tab.id === id)
      if (!tab) return
      const next = typeof to === "string" ? sessionTabRoute(to) : undefined
      // Directory canonicalization belongs to this view, including while hidden.
      if (
        next &&
        options?.replace &&
        next.directory !== tab.directory &&
        next.session === tab.session &&
        next.draft === tab.draft
      ) {
        replace(id, to as string)
        return
      }
      if (active() !== id) return
      destination = undefined
      closed.clear()
      if (typeof to === "number") return navigate(to)
      navigate(to, { ...options, resolve: false, scroll: false })
    },
    new(directory?: string) {
      if (!alive()) return
      destination = undefined
      closed.clear()
      const target =
        directory ?? route()?.directory ?? store.all.at(-1)?.directory ?? layout.projects.list()[0]?.worktree
      if (!target) return navigate("/")
      navigate(sessionTabHref(target, crypto.randomUUID()), { scroll: false })
    },
    move(id: string, index: number) {
      if (!alive()) return
      const tab = store.all.find((tab) => tab.id === id)
      if (!tab) return
      setStore("all", (all) => {
        const next = all.filter((tab) => tab.id !== id)
        next.splice(Math.max(0, Math.min(index, next.length)), 0, tab)
        return next
      })
    },
    report(id: string, title: string | undefined, busy: boolean) {
      if (!alive()) return
      const tab = store.all.find((tab) => tab.id === id)
      if (!tab) return
      if (title && title !== tab.title) setStore("all", (tab) => tab.id === id, "title", title)
      if (state.busy[id] !== busy) setState("busy", id, busy)
    },
    title: (tab: SessionTab) => tab.title || tab.root || tab.session || language.t("command.session.new"),
    busy: (tab: SessionTab) => state.busy[tab.id] ?? false,
  }
}

const Context = createContext<ReturnType<typeof createSessionTabs>>()

export function SessionTabsProvider(props: ParentProps) {
  if (usePlatform().platform !== "web") return props.children
  const value = createSessionTabs()
  return <Context.Provider value={value}>{props.children}</Context.Provider>
}

export function useSessionTabs() {
  return useContext(Context)
}
