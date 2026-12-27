import type {
  AuthAccount,
  Config,
  OpencodeClient,
  Path,
  Project,
  ProviderAuthResponse,
  ProviderListResponse,
  Todo,
  WorkflowMetadata,
} from "@opencode-ai/sdk/v2/client"
import { showToast } from "@opencode-ai/ui/toast"
import { getFilename } from "@opencode-ai/util/path"
import {
  createContext,
  getOwner,
  Match,
  onCleanup,
  onMount,
  type ParentProps,
  Switch,
  untrack,
  useContext,
} from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { Persist, persisted } from "@/utils/persist"
import type { InitError } from "../pages/error"
import { useGlobalSDK } from "./global-sdk"
import { bootstrapDirectory, bootstrapGlobal } from "./global-sync/bootstrap"
import { createChildStoreManager } from "./global-sync/child-store"
import { applyDirectoryEvent, applyGlobalEvent, cleanupDroppedSessionCaches } from "./global-sync/event-reducer"
import { createRefreshQueue } from "./global-sync/queue"
import { createSessionCache, createSessionPins, preserveSessions } from "./global-sync/session-cache"
import { routeSessionEvent, sessionEventID } from "./global-sync/session-event-routing"
import { estimateRootSessionTotal, loadRootSessionsWithFallback } from "./global-sync/session-load"
import { trimSessions } from "./global-sync/session-trim"
import type { ProjectMeta } from "./global-sync/types"
import { SESSION_RECENT_LIMIT } from "./global-sync/types"
import { sanitizeProject } from "./global-sync/utils"
import { formatServerError } from "@/utils/server-errors"

type GlobalStore = {
  ready: boolean
  error?: InitError
  path: Path
  project: Project[]
  session_todo: {
    [sessionID: string]: Todo[]
  }
  session_workflow: {
    [sessionID: string]: WorkflowMetadata
  }
  provider: ProviderListResponse
  provider_auth: ProviderAuthResponse
  provider_accounts: AuthAccount[]
  config: Config
  reload: undefined | "pending" | "complete"
}

function createGlobalSync() {
  const globalSDK = useGlobalSDK()
  const language = useLanguage()
  const owner = getOwner()
  if (!owner) throw new Error("GlobalSync must be created within owner")

  const sdkCache = new Map<string, OpencodeClient>()
  const booting = new Map<string, Promise<void>>()
  const sessionLoads = new Map<string, Promise<boolean>>()
  const sessionMeta = new Map<string, { limit: number }>()
  const eventDirectories = new Map<string, string>()
  const cache = createSessionCache()
  onCleanup(cache.dispose)

  const [projectCache, setProjectCache, projectInit] = persisted(
    Persist.global("globalSync.project", ["globalSync.project.v1"]),
    createStore({ value: [] as Project[] }),
  )

  const [globalStore, setGlobalStore] = createStore<GlobalStore>({
    ready: false,
    path: { state: "", config: "", worktree: "", directory: "", home: "" },
    project: projectCache.value,
    session_todo: {},
    session_workflow: {},
    provider: { all: [], connected: [], default: {} },
    provider_auth: {},
    provider_accounts: [],
    config: {},
    reload: undefined,
  })

  let active = true
  let projectWritten = false
  const revisions = new Map<string, number>()
  const revision = (directory: string, sessionID: string) => revisions.get(`${directory}\n${sessionID}`) ?? 0
  const bump = (directory: string, sessionID: string) => {
    const key = `${directory}\n${sessionID}`
    revisions.set(key, (revisions.get(key) ?? 0) + 1)
  }

  onCleanup(() => {
    active = false
  })

  const cacheProjects = () => {
    setProjectCache(
      "value",
      untrack(() => globalStore.project.map(sanitizeProject)),
    )
  }

  const setProjects = (next: Project[] | ((draft: Project[]) => void)) => {
    projectWritten = true
    if (typeof next === "function") {
      setGlobalStore("project", produce(next))
      cacheProjects()
      return
    }
    setGlobalStore("project", next)
    cacheProjects()
  }

  const setBootStore = ((...input: unknown[]) => {
    if (input[0] === "project" && Array.isArray(input[1])) {
      setProjects(input[1] as Project[])
      return input[1]
    }
    return (setGlobalStore as (...args: unknown[]) => unknown)(...input)
  }) as typeof setGlobalStore

  const set = ((...input: unknown[]) => {
    if (input[0] === "project" && (Array.isArray(input[1]) || typeof input[1] === "function")) {
      setProjects(input[1] as Project[] | ((draft: Project[]) => void))
      return input[1]
    }
    return (setGlobalStore as (...args: unknown[]) => unknown)(...input)
  }) as typeof setGlobalStore

  if (projectInit instanceof Promise) {
    void projectInit.then(() => {
      if (!active) return
      if (projectWritten) return
      const cached = projectCache.value
      if (cached.length === 0) return
      setGlobalStore("project", cached)
    })
  }

  const setSessionTodo = (sessionID: string, todos: Todo[] | undefined) => {
    if (!sessionID) return
    if (!todos) {
      setGlobalStore(
        "session_todo",
        produce((draft) => {
          delete draft[sessionID]
        }),
      )
      return
    }
    setGlobalStore("session_todo", sessionID, reconcile(todos, { key: "id" }))
  }

  const setSessionWorkflow = (sessionID: string, workflow: WorkflowMetadata | undefined) => {
    if (!sessionID) return
    if (!workflow) {
      setGlobalStore(
        "session_workflow",
        produce((draft) => {
          delete draft[sessionID]
        }),
      )
      return
    }
    setGlobalStore("session_workflow", sessionID, reconcile(workflow))
  }

  const paused = () => untrack(() => globalStore.reload) !== undefined

  const queue = createRefreshQueue({
    paused,
    bootstrap,
    bootstrapInstance,
  })

  const children = createChildStoreManager({
    owner,
    isBooting: (directory) => booting.has(directory),
    isLoadingSessions: (directory) => sessionLoads.has(directory),
    onBootstrap: (directory) => {
      void bootstrapInstance(directory)
    },
    onDispose: (directory) => {
      cache.clear(directory)
      queue.clear(directory)
      sessionMeta.delete(directory)
      sdkCache.delete(directory)
      for (const [sessionID, target] of eventDirectories) {
        if (target === directory) eventDirectories.delete(sessionID)
      }
    },
  })

  const session = createSessionPins(children)

  const sdkFor = (directory: string) => {
    const cached = sdkCache.get(directory)
    if (cached) return cached
    const sdk = globalSDK.createClient({
      directory,
      throwOnError: true,
    })
    sdkCache.set(directory, sdk)
    return sdk
  }

  async function loadSessions(directory: string) {
    const pending = sessionLoads.get(directory)
    if (pending) return pending

    children.pin(directory)
    const [store, setStore] = children.child(directory, { bootstrap: false })
    const meta = sessionMeta.get(directory)
    if (meta && meta.limit >= store.limit) {
      const preserve = session.preserve(directory)
      const next = preserveSessions(
        trimSessions(store.session, { limit: store.limit, permission: store.permission }),
        store.session,
        preserve,
      )
      if (next.length !== store.session.length) {
        setStore("session", reconcile(next, { key: "id" }))
        cache.clear(
          directory,
          cleanupDroppedSessionCaches(store, setStore, next, setSessionTodo, setSessionWorkflow, preserve),
        )
      }
      children.unpin(directory)
      return true
    }

    const limit = Math.max(store.limit + SESSION_RECENT_LIMIT, SESSION_RECENT_LIMIT)
    const promise = loadRootSessionsWithFallback({
      directory,
      limit,
      list: (query) => globalSDK.client.session.list(query, { throwOnError: true }),
    })
      .then((x) => {
        const nonArchived = (x.data ?? [])
          .filter((s) => !!s?.id)
          .filter((s) => !s.time?.archived)
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        const limit = Math.min(store.limit, x.limit - SESSION_RECENT_LIMIT)
        const childSessions = store.session.filter((s) => !!s.parentID)
        const preserve = session.preserve(directory)
        const sessions = preserveSessions(
          trimSessions([...nonArchived, ...childSessions], { limit, permission: store.permission }),
          [...nonArchived, ...store.session],
          preserve,
        )
        setStore(
          "sessionTotal",
          estimateRootSessionTotal({
            count: Math.max(nonArchived.length, sessions.filter((session) => !session.parentID).length),
            rawCount: x.data?.length ?? 0,
            limit: x.limit,
            limited: x.limited,
          }),
        )
        setStore("sessionMore", x.limited && (x.data?.length ?? 0) >= x.limit)
        setStore("session", reconcile(sessions, { key: "id" }))
        cache.clear(
          directory,
          cleanupDroppedSessionCaches(store, setStore, sessions, setSessionTodo, setSessionWorkflow, preserve),
        )
        sessionMeta.set(directory, { limit })
        return true
      })
      .catch((err) => {
        console.error("Failed to load sessions", err)
        const project = getFilename(directory)
        showToast({
          variant: "error",
          title: language.t("toast.session.listFailed.title", { project }),
          description: formatServerError(err, language.t),
        })
        return false
      })

    sessionLoads.set(directory, promise)
    promise.finally(() => {
      sessionLoads.delete(directory)
      children.unpin(directory)
    })
    return promise
  }

  async function bootstrapInstance(directory: string) {
    if (!directory) return
    const pending = booting.get(directory)
    if (pending) return pending

    children.pin(directory)
    const promise = (async () => {
      const child = children.ensureChild(directory)
      const cache = children.vcsCache.get(directory)
      if (!cache) return
      const sdk = sdkFor(directory)
      await bootstrapDirectory({
        directory,
        sdk,
        store: child[0],
        setStore: child[1],
        vcsCache: cache,
        loadSessions: (directory) => loadSessions(directory).then(() => undefined),
        translate: language.t,
      })
    })()

    booting.set(directory, promise)
    promise.finally(() => {
      booting.delete(directory)
      children.unpin(directory)
    })
    return promise
  }

  const unsub = globalSDK.event.listen((e) => {
    const directory = e.name
    const event = e.details

    if (directory === "global") {
      applyGlobalEvent({
        event,
        project: globalStore.project,
        refresh: queue.refresh,
        setGlobalProject: setProjects,
      })
      if (event.type === "server.connected" || event.type === "global.disposed") {
        for (const directory of Object.keys(children.children)) {
          queue.push(directory)
        }
      }
      return
    }

    const sessionID = sessionEventID(event)
    const cached = sessionID ? eventDirectories.get(sessionID) : undefined
    if (sessionID && cached && !children.children[cached]) eventDirectories.delete(sessionID)
    const routed = routeSessionEvent({
      event,
      directory,
      directories: Object.keys(children.children),
      owns: (target, sessionID) =>
        children.children[target]?.[0].session.some((session) => session.id === sessionID) ?? false,
      cached: cached && children.children[cached] ? cached : undefined,
    })
    if (routed.sessionID) eventDirectories.set(routed.sessionID, routed.directory)
    const existing = children.children[routed.directory]
    if (!existing) return
    children.mark(routed.directory)
    const [store, setStore] = existing
    applyDirectoryEvent({
      event,
      directory: routed.directory,
      store,
      setStore,
      push: queue.push,
      setSessionTodo,
      setSessionWorkflow,
      preserve: session.preserve(routed.directory),
      cache,
      vcsCache: children.vcsCache.get(routed.directory),
      loadLsp: () => {
        sdkFor(routed.directory)
          .lsp.status()
          .then((x) => setStore("lsp", x.data ?? []))
      },
    })
    if (
      routed.sessionID &&
      [
        "message.updated",
        "message.removed",
        "message.part.updated",
        "message.part.removed",
        "message.part.delta",
        "session.status",
        "session.updated",
        "session.deleted",
      ].includes(event.type)
    ) {
      bump(routed.directory, routed.sessionID)
    }
    if (event.type === "session.deleted") {
      eventDirectories.delete(event.properties.info.id)
    }
  })

  onCleanup(unsub)
  onCleanup(() => {
    queue.dispose()
  })
  onCleanup(() => {
    for (const directory of Object.keys(children.children)) {
      children.disposeDirectory(directory)
    }
  })

  async function bootstrap() {
    await bootstrapGlobal({
      globalSDK: globalSDK.client,
      connectErrorTitle: language.t("dialog.server.add.error"),
      connectErrorDescription: language.t("error.globalSync.connectFailed", {
        url: globalSDK.url,
      }),
      requestFailedTitle: language.t("common.requestFailed"),
      translate: language.t,
      formatMoreCount: (count) => language.t("common.moreCountSuffix", { count }),
      setGlobalStore: setBootStore,
    })
  }

  onMount(() => {
    void bootstrap()
  })

  const projectApi = {
    loadSessions,
    meta(directory: string, patch: ProjectMeta) {
      children.projectMeta(directory, patch)
    },
    icon(directory: string, value: string | undefined) {
      children.projectIcon(directory, value)
    },
    dispose(directory: string) {
      children.disposeDirectory(directory)
    },
  }

  const updateConfig = async (config: Config) => {
    setGlobalStore("reload", "pending")
    return globalSDK.client.global.config
      .update({ config })
      .then(bootstrap)
      .then(() => {
        queue.refresh()
        setGlobalStore("reload", undefined)
        queue.refresh()
      })
      .catch((error) => {
        setGlobalStore("reload", undefined)
        throw error
      })
  }

  return {
    data: globalStore,
    set,
    get ready() {
      return globalStore.ready
    },
    get error() {
      return globalStore.error
    },
    child: children.child,
    peek: children.peek,
    bootstrap,
    updateConfig,
    project: projectApi,
    session: { ...session, cache },
    todo: {
      set: setSessionTodo,
    },
    workflow: {
      set: setSessionWorkflow,
    },
    message: {
      revision,
      bump,
    },
  }
}

const GlobalSyncContext = createContext<ReturnType<typeof createGlobalSync>>()

export function GlobalSyncProvider(props: ParentProps) {
  const value = createGlobalSync()
  return (
    <Switch>
      <Match when={value.ready}>
        <GlobalSyncContext.Provider value={value}>{props.children}</GlobalSyncContext.Provider>
      </Match>
    </Switch>
  )
}

export function useGlobalSync() {
  const context = useContext(GlobalSyncContext)
  if (!context) throw new Error("useGlobalSync must be used within GlobalSyncProvider")
  return context
}

export { canDisposeDirectory, pickDirectoriesToEvict } from "./global-sync/eviction"
export { estimateRootSessionTotal, loadRootSessionsWithFallback } from "./global-sync/session-load"
