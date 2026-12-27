import { afterEach, beforeAll, expect, mock, test } from "bun:test"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { createComponent, createContext, createRoot, getOwner, onCleanup, runWithOwner, useContext } from "solid-js"
import { createStore } from "solid-js/store"

import { createOpencodeClient, type Event, type Message, type Part, type Session } from "@opencode-ai/sdk/v2/client"

import { createSessionCache, createSessionPins, sessionCacheKey } from "./global-sync/session-cache"
import * as Outbox from "./global-sync/outbox"
import type { State } from "./global-sync/types"

// Keep dependency mocks isolated and exercise the providers with Solid's browser runtime.
if (!process.env.OPENCODE_TEST_SYNC_CACHE) {
  test("shared SyncProvider cache regressions", async () => {
    const child = Bun.spawn([process.execPath, "--conditions=browser", "test", import.meta.path], {
      cwd: import.meta.dir + "/../..",
      env: { ...process.env, OPENCODE_TEST_SYNC_CACHE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, output: code ? stdout + stderr : "" }).toEqual({ code: 0, output: "" })
  })
}

if (process.env.OPENCODE_TEST_SYNC_CACHE) {
  const cleanup: VoidFunction[] = []
  const context = createContext<ReturnType<typeof shell>>()
  const params = createContext<{ id?: string }>()
  let sync: typeof import("./sync")
  let sdk: typeof import("./sdk")
  let reducer: typeof import("./global-sync/event-reducer")

  beforeAll(async () => {
    mock.module("@solidjs/router", () => ({ useParams: () => useContext(params) }))
    // A JSX-free context wrapper; the SDK and Sync provider implementations are unchanged.
    mock.module("@opencode-ai/ui/context", () => ({
      createSimpleContext: (input: { init: (props: object) => unknown }) => {
        const context = createContext<unknown>()
        return {
          provider: (props: { children?: unknown }) =>
            createComponent(context.Provider, {
              value: input.init(props),
              get children() {
                return props.children as undefined
              },
            }),
          use: () => useContext(context),
        }
      },
    }))
    mock.module("@opencode-ai/ui/toast", () => ({ showToast() {} }))
    mock.module("./global-sync", () => ({ useGlobalSync: () => useContext(context)!.global }))
    mock.module("./global-sdk", () => ({ useGlobalSDK: () => useContext(context)!.sdk }))
    mock.module("./session-view", () => ({ useSessionView: () => useContext(params) }))
    sync = await import("./sync")
    sdk = await import("./sdk")
    reducer = await import("./global-sync/event-reducer")
  })

  afterEach(() => {
    cleanup
      .splice(0)
      .reverse()
      .forEach((dispose) => dispose())
  })

  function info(id: string, directory = "/repo") {
    return { id, directory, time: { created: 1, updated: 1 } } as Session
  }

  function messages(id: string, count: number) {
    return Array.from({ length: count }, (_, index) => ({
      info: {
        id: `${id}_${index}`,
        sessionID: id,
        role: "user",
        time: { created: index },
        agent: "assistant",
        model: { providerID: "openai", modelID: "gpt" },
      } satisfies Message,
      parts: [
        { id: `part_${id}_${index}`, sessionID: id, messageID: `${id}_${index}`, type: "text", text: id },
      ] satisfies Part[],
    }))
  }

  function shell() {
    return createRoot((dispose) => {
      cleanup.push(dispose)
      const owner = getOwner()
      const cache = createSessionCache()
      onCleanup(cache.dispose)
      const stores = new Map<string, ReturnType<typeof createStore<State>>>()
      const pins = createSessionPins({ pin() {}, unpin() {} })
      const requests: { directory: string; id: string; limit: number }[] = []
      const pending: Promise<void>[] = []
      const global = {
        session: { ...pins, cache },
        child(directory: string) {
          const existing = stores.get(directory)
          if (existing) return existing
          const store = createStore<State>({
            status: "complete",
            path: { directory, state: "", config: "", worktree: "", home: "" },
            agent: [],
            command: [],
            project: "",
            projectMeta: undefined,
            icon: undefined,
            provider: { all: [], connected: [], default: {} },
            config: {},
            mcp: {},
            lsp: [],
            vcs: undefined,
            session: [],
            sessionTotal: 0,
            limit: 100,
            message: {},
            outbox: {},
            part: {},
            session_diff: {},
            session_status: {},
            todo: {},
            workflow: {},
            permission: {},
            question: {},
          })
          stores.set(directory, store)
          return store
        },
        data: { project: [], session_todo: {}, session_workflow: {} },
        todo: { set() {} },
        workflow: { set() {} },
        message: { revision: () => 0, bump() {} },
      }
      return {
        owner,
        dispose,
        global,
        requests,
        pending,
        sdk: {
          event: createGlobalEmitter<Record<string, Event>>(),
          createClient(opts: { directory: string }) {
            return createOpencodeClient({
              ...opts,
              baseUrl: "http://opencode.test",
              fetch: (async (request: Request) => {
                const url = new URL(request.url)
                const id = url.pathname.split("/")[2]
                const directory = request.headers.get("x-opencode-directory")!
                if (url.pathname.endsWith("/message")) {
                  const limit = Number(url.searchParams.get("limit"))
                  requests.push({ directory, id, limit })
                  await pending.shift()
                  return Response.json(messages(id, limit))
                }
                if (url.pathname.endsWith("/status")) return Response.json({})
                return Response.json(info(id, directory))
              }) as typeof fetch,
            })
          },
        },
      }
    })
  }

  function mount(root: ReturnType<typeof shell>, id?: string, directory = "/repo") {
    return runWithOwner(root.owner, () =>
      createRoot((dispose) => {
        cleanup.push(dispose)
        const [state, setState] = createStore({ directory })
        const value: { sync?: ReturnType<typeof sync.useSync> } = {}
        createComponent(context.Provider, {
          value: root,
          get children() {
            return createComponent(params.Provider, {
              value: { id },
              get children() {
                return createComponent(sdk.SDKProvider, {
                  directory: () => state.directory,
                  get children() {
                    return createComponent(sync.SyncProvider, {
                      get children() {
                        value.sync = sync.useSync()
                        return undefined
                      },
                    })
                  },
                })
              },
            })
          },
        })
        return { sync: value.sync!, dispose, setState }
      }),
    )!
  }

  test("a failed instruction survives a reload and tab change, and retry reuses its ID", async () => {
    const root = shell()
    const first = mount(root, "A")
    await first.sync.session.sync("A")
    const requests: { messageID: string }[] = []
    const client = createOpencodeClient({
      baseUrl: "http://opencode.test",
      fetch: (async (req: Request) => {
        requests.push(await req.json())
        return new Response(null, { status: requests.length === 1 ? 503 : 204 })
      }) as typeof fetch,
    })
    const item: Outbox.Outgoing = {
      message: { ...messages("A", 1)[0].info, id: "msg_new" },
      parts: [{ type: "text", id: "prt_new", messageID: "msg_new", sessionID: "A", text: "steer" }],
      request: [{ type: "text", text: "steer" }],
      priority: "urgent",
      runID: "run",
    }
    await Outbox.send(client, first.sync.set, item)
    expect(first.sync.data.outbox.A[0].failed).toBe(true)
    first.dispose()
    const second = mount(root, "B")
    await second.sync.session.reload("A")
    expect(second.sync.data.outbox.B).toBeUndefined()
    const retry = second.sync.data.outbox.A[0]
    expect(retry.parts).toEqual(item.parts)
    await Outbox.send(client, second.sync.set, { ...retry, failed: false })
    expect(second.sync.data.outbox.A).toHaveLength(1)
    expect(second.sync.data.outbox.A[0].failed).toBe(false)
    expect(requests.map((req) => req.messageID)).toEqual(["msg_new", "msg_new"])
  })

  test("provider B reuses A's 400-message history and freshness without fetching or truncating", async () => {
    const root = shell()
    const first = mount(root, "A")
    await first.sync.session.sync("A")
    await first.sync.session.history.loadMore("A")
    const retained = first.sync.data.message.A
    expect(retained).toHaveLength(400)

    const second = mount(root, "B")
    await second.sync.session.sync("A")
    expect(second.sync.data.message.A).toBe(retained)
    expect(second.sync.data.message.A).toHaveLength(400)
    expect(second.sync.session.fresh("A", 60_000)).toBe(true)
    expect(second.sync.session.history.more("A")).toBe(true)
    expect(root.requests.map((request) => request.limit)).toEqual([200, 400])

    first.dispose()
    await second.sync.session.reload("A")
    expect(root.requests.map((request) => request.limit)).toEqual([200, 400, 400])
    expect(second.sync.data.message.A).toHaveLength(400)
  })

  test("45 sequential provider lifetimes share one bounded LRU and preserve a hot session", async () => {
    const root = shell()
    const hot = mount(root, "hot")
    await hot.sync.session.sync("hot")
    for (let index = 0; index < 45; index++) {
      const view = mount(root, `session_${index}`)
      await view.sync.session.sync(`session_${index}`)
      view.dispose()
      expect(Object.keys(hot.sync.data.message).length).toBeLessThanOrEqual(40)
    }

    expect(hot.sync.data.message.hot).toHaveLength(200)
    expect(hot.sync.data.message.session_0).toBeUndefined()
    expect(Object.keys(hot.sync.data.part)).toHaveLength(40 * 200)
    expect(root.global.session.cache.seen.get("/repo")?.size).toBe(40)
    expect(Object.keys(root.global.session.cache.meta.limit)).toHaveLength(40)
    expect(root.global.session.cache.inflight.size).toBe(0)
  })

  test("providers deduplicate in-flight requests and share loading state after the initiating view unmounts", async () => {
    const root = shell()
    const deferred = Promise.withResolvers<void>()
    root.pending.push(deferred.promise)
    const first = mount(root, "A")
    const second = mount(root, "B")
    const left = first.sync.session.sync("A")
    const right = second.sync.session.sync("A")
    expect(second.sync.session.history.loading("A")).toBe(true)
    first.dispose()
    deferred.resolve()
    await Promise.all([left, right])

    expect(root.requests).toEqual([{ directory: "/repo", id: "A", limit: 200 }])
    expect(second.sync.session.history.loading("A")).toBe(false)
    expect(second.sync.data.message.A).toHaveLength(200)
  })

  test("request clients stay bound to their captured directory and independent shells do not share metadata", async () => {
    const root = shell()
    const deferred = Promise.withResolvers<void>()
    root.pending.push(deferred.promise)
    const view = mount(root)
    const pending = view.sync.session.sync("A")
    view.setState("directory", "/other")
    await view.sync.session.sync("A")
    deferred.resolve()
    await pending
    expect(root.requests.map((request) => request.directory)).toEqual(["/repo", "/other"])
    expect(root.global.child("/repo")[0].message.A).toHaveLength(200)
    expect(view.sync.data.message.A).toHaveLength(200)

    const isolated = shell()
    await mount(isolated).sync.session.sync("A")
    expect(isolated.requests).toHaveLength(1)
  })

  test.each(["session.deleted", "session.updated"])(
    "%s invalidates pinned in-flight data and shared metadata",
    async (type) => {
      const root = shell()
      const view = mount(root, "A")
      const deferred = Promise.withResolvers<void>()
      root.pending.push(deferred.promise)
      const pending = view.sync.session.sync("A")
      const session = info("A")
      view.sync.set("session", [session])
      reducer.applyDirectoryEvent({
        directory: "/repo",
        event: { type, properties: { info: { ...session, time: { ...session.time, archived: 2 } } } },
        store: view.sync.data,
        setStore: view.sync.set,
        preserve: root.global.session.preserve("/repo"),
        cache: root.global.session.cache,
        push() {},
        loadLsp() {},
      })
      deferred.resolve()
      await pending

      expect(view.sync.session.get("A")).toBeUndefined()
      expect(view.sync.data.message.A).toBeUndefined()
      expect(view.sync.session.fresh("A", 60_000)).toBe(false)
      expect(root.global.session.cache.meta.limit[sessionCacheKey("/repo", "A")]).toBeUndefined()
    },
  )

  test("late evicted responses cannot overwrite a replacement entry or clear its in-flight request", async () => {
    const root = shell()
    const view = mount(root)
    const old = Promise.withResolvers<void>()
    const next = Promise.withResolvers<void>()
    root.pending.push(old.promise, next.promise)
    const first = view.sync.session.sync("A")
    view.sync.session.evict("A")
    const second = view.sync.session.sync("A")
    old.resolve()
    await first

    expect(view.sync.data.message.A).toBeUndefined()
    expect(view.sync.session.history.loading("A")).toBe(true)
    expect(root.global.session.cache.inflight.size).toBe(1)
    next.resolve()
    await second
    expect(view.sync.data.message.A).toHaveLength(200)
    expect(view.sync.session.history.loading("A")).toBe(false)

    root.dispose()
    expect(root.global.session.cache.seen.size).toBe(0)
    expect(Object.keys(root.global.session.cache.meta.limit)).toEqual([])
  })
}
