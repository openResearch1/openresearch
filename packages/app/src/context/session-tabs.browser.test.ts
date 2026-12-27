import path from "node:path"
import { mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { batch, createComponent, createEffect, createRoot, getOwner, onCleanup, Show, type ParentProps } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { isServer, render } from "solid-js/web"

import { base64Decode, base64Encode } from "@opencode-ai/util/encode"
import type { Event as SDKEvent, Session, SessionStatus } from "@opencode-ai/sdk/v2/client"

import { Persist } from "../utils/persist"
import { SESSION_VIEW_LIMIT, sessionTabHref, type SessionSelection } from "../utils/session-tabs"
import { createChildStoreManager } from "./global-sync/child-store"
import { createSessionPins, preserveSessions } from "./global-sync/session-cache"
import { trimSessions } from "./global-sync/session-trim"
import { MAX_DIR_STORES } from "./global-sync/types"
import type { ServerConnection } from "./server"
import type { SessionView } from "./session-view"

const root = process.env.OPENCODE_TEST_SESSION_TABS_ROOT ?? path.resolve(import.meta.dir, "../..")
const dependencies = new Map(
  Object.entries({
    "context/global-sdk": "useGlobalSDK",
    "context/global-sync": "useGlobalSync",
    "context/language": "useLanguage",
    "context/layout": "useLayout",
    "context/platform": "usePlatform",
    "context/server": "useServer",
    "context/sync": "useSync",
    "context/terminal": "WorkspaceTerminalProvider",
    "pages/directory-layout": "default",
    "pages/error": "ErrorPage",
  }).map(([name, value]) => [path.join(root, "src", `${name}.tsx`), value]),
)

// Compile the actual providers and deck, and isolate dependency mocks from other suites.
if (!process.env.OPENCODE_TEST_SESSION_TABS_ROOT) {
  test("session tabs and deck browser-runtime integration", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "session-tabs-"))
    try {
      await symlink(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction")
      const plugin = import.meta.resolve("vite-plugin-solid")
      const babel = await import(Bun.resolveSync("@babel/core", plugin))
      const build = await Bun.build({
        entrypoints: [import.meta.path],
        outdir: dir,
        target: "bun",
        conditions: ["browser"],
        // Bun currently bundles Zod with broken namespace references.
        external: ["zod"],
        sourcemap: "inline",
        plugins: [
          {
            name: "solid-browser-tests",
            setup(build) {
              build.onResolve({ filter: /^(?:\.|@\/)/ }, (args) => {
                const resolved = Bun.resolveSync(args.path, path.dirname(args.importer))
                if (dependencies.has(resolved)) return { path: resolved, namespace: "session-tabs-mock" }
              })
              build.onLoad({ filter: /.*/, namespace: "session-tabs-mock" }, (args) => ({
                contents: `export ${dependencies.get(args.path) === "default" ? "default function" : `function ${dependencies.get(args.path)}`} (...args) {
                return globalThis[Symbol.for("session-tabs-mocks")].get(${JSON.stringify(args.path)})(...args)
              }`,
                loader: "js",
              }))
              build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => ({
                contents: (
                  await babel.transformAsync(await Bun.file(args.path).text(), {
                    filename: args.path,
                    babelrc: false,
                    configFile: false,
                    presets: [
                      [Bun.resolveSync("babel-preset-solid", plugin), { generate: "dom", hydratable: false }],
                      Bun.resolveSync("@babel/preset-typescript", plugin),
                    ],
                  })
                ).code,
                loader: "js",
              }))
            },
          },
        ],
      })
      expect(build.success, build.logs.join("\n")).toBe(true)
      const child = Bun.spawn(
        [
          process.execPath,
          "--conditions=browser",
          "test",
          "--preload",
          path.join(root, "happydom.ts"),
          build.outputs[0].path,
        ],
        {
          cwd: root,
          env: { ...process.env, OPENCODE_TEST_SESSION_TABS_ROOT: root },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(code, stdout + stderr).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
}

if (process.env.OPENCODE_TEST_SESSION_TABS_ROOT) {
  const { Route, Router, useLocation, useNavigate, useParams, useSearchParams } = await import("@solidjs/router")
  let provider: typeof import("./session-tabs")
  let deck: typeof import("../components/session-deck")
  let session: typeof import("./session-view")
  const event = createRoot((dispose) => {
    afterAll(dispose)
    return createGlobalEmitter<Record<string, SDKEvent>>()
  })
  const cleanup: VoidFunction[] = []
  const errors: unknown[] = []
  const directories: { id: string; disposed: number }[] = []
  const terminals = { mounted: 0, disposed: 0 }
  const config = { key: "", platform: "web", metadata: false, projects: [{ worktree: "/work/project" }] }
  const switches: { key: string; href: string }[] = []
  let outer: ReturnType<typeof useLocation>
  const [files, setFiles] = createStore<Record<string, { all?: string[]; active?: string }>>({})
  const writes: string[] = []
  const layout = {
    projects: { list: () => config.projects },
    tabs(key: string | (() => string)) {
      const id = () => (typeof key === "string" ? key : key())
      return {
        all: () => files[id()]?.all ?? [],
        active: () => files[id()]?.active,
        setAll(all: string[]) {
          writes.push(id())
          setFiles(id(), { all })
        },
        setActive(active: string | undefined) {
          writes.push(id())
          setFiles(id(), { active })
        },
      }
    },
  }
  const directory = "/work/project"
  const prefix = `/${base64Encode(directory)}/session`
  const href = (id: string) => `${prefix}/${id}`
  const selection: SessionSelection = {
    agent: "plan",
    model: {
      build: { providerID: "fixture", modelID: "one" },
      plan: { providerID: "fixture", modelID: "two" },
    },
    variant: { "fixture/one": "high", "fixture/two": null },
    initialized: true,
  }
  const storage = () => `opencode.global.dat:session-tabs.v1:${config.key}`
  const metadata = (id: string, parentID?: string, title = "", dir = directory): Session => ({
    id,
    parentID,
    title,
    directory: dir,
    projectID: "project",
    slug: id,
    version: "1",
    time: { created: 1, updated: 1 },
  })
  const stores = new Map<
    string,
    ReturnType<typeof createStore<{ session: Session[]; session_status: Record<string, SessionStatus> }>>
  >()
  const requests: { directory: string; sessionID: string }[] = []
  const responses = new Map<string, Promise<{ data: Session }>>()
  let manager: ReturnType<typeof createChildStoreManager> | undefined
  let pins = createSessionPins({ pin() {}, unpin() {} })
  const manage = () =>
    createRoot((dispose) => {
      const current = createChildStoreManager({
        owner: getOwner()!,
        isBooting: () => false,
        isLoadingSessions: () => false,
        onBootstrap() {},
        onDispose() {},
      })
      manager = current
      pins = createSessionPins(current)
      cleanup.push(() => {
        Object.keys(current.children).forEach((directory) => current.disposeDirectory(directory))
        dispose()
      })
      return current
    })
  const child = (dir: string) => {
    const cached = stores.get(dir)
    if (cached) return cached
    const store = createStore({
      session: ["a", "b", "c", "d", "e", "f", "g", "existing", "promoted", "late"].map((id) =>
        metadata(id, undefined, "", dir),
      ),
      session_status: {} as Record<string, SessionStatus>,
    })
    stores.set(dir, store)
    return store
  }
  const seed = (...sessions: Session[]) => {
    sessions.forEach((session) => {
      child(session.directory)[1]("session", (all) =>
        [...all.filter((item) => item.id !== session.id), session].sort((a, b) => a.id.localeCompare(b.id)),
      )
    })
  }

  function Probe() {
    const view = session.useSessionView()!
    const location = useLocation()
    const params = useParams()
    if (config.metadata) createComponent(deck.SessionTabInfo, {})
    const [search, query] = useSearchParams()
    const [state, setState] = createStore({ count: 0 })
    const node = document.createElement("section")
    const input = document.createElement("textarea")
    const output = document.createElement("output")
    node.append(input, output)
    const record = {
      view,
      location,
      params,
      search,
      query,
      scope: session.useSessionScope(),
      navigate: useNavigate(),
      owner: getOwner(),
      node,
      input,
      output,
      state,
      increment: () => setState("count", (count) => count + 1),
      disposed: 0,
      seen: [] as string[],
    }
    records.push(record)
    createEffect(() => record.seen.push(location.pathname + location.search + location.hash))
    createEffect(() => {
      output.textContent = `${params.dir}:${params.id ?? search.draft}:${state.count}`
    })
    onCleanup(() => record.disposed++)
    return node
  }

  const records: {
    view: SessionView
    location: ReturnType<typeof useLocation>
    params: ReturnType<typeof useParams>
    search: ReturnType<typeof useSearchParams>[0]
    query: ReturnType<typeof useSearchParams>[1]
    scope: () => string | undefined
    navigate: ReturnType<typeof useNavigate>
    owner: ReturnType<typeof getOwner>
    node: HTMLElement
    input: HTMLTextAreaElement
    output: HTMLOutputElement
    state: { count: number }
    increment: VoidFunction
    disposed: number
    seen: string[]
  }[] = []

  beforeAll(async () => {
    ;(window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL("http://localhost")
    Reflect.set(
      globalThis,
      Symbol.for("session-tabs-mocks"),
      new Map(
        Object.entries({
          "context/global-sdk": () => ({
            event,
            client: {
              session: {
                get(input: { directory: string; sessionID: string }) {
                  requests.push(input)
                  return (
                    responses.get(input.sessionID) ??
                    Promise.resolve({ data: metadata(input.sessionID, undefined, "", input.directory) })
                  )
                },
              },
            },
          }),
          "context/global-sync": () => ({
            child: manager?.child ?? child,
            peek: manager?.peek ?? ((dir: string) => stores.get(dir)?.[0]),
            session: pins,
          }),
          "context/language": () => ({ t: () => "New session" }),
          "context/layout": () => layout,
          "context/platform": () => ({ platform: config.platform }),
          "context/server": () => ({
            get key() {
              return config.key
            },
            setActive(key: ServerConnection.Key) {
              switches.push({ key, href: outer.pathname + outer.search + outer.hash })
              config.key = key
            },
          }),
          "context/sync": () => {
            const params = useParams()
            const data = () => manager?.peek(base64Decode(params.dir!)) ?? child(base64Decode(params.dir!))[0]
            return {
              get data() {
                return data()
              },
              session: {
                get: (id: string) => data().session.find((item) => item.id === id),
              },
            }
          },
          "context/terminal": (props: ParentProps) => {
            terminals.mounted++
            onCleanup(() => terminals.disposed++)
            return props.children
          },
          "pages/directory-layout": (props: ParentProps) => {
            const record = { id: session.useSessionView()!.id, disposed: 0 }
            directories.push(record)
            onCleanup(() => record.disposed++)
            return props.children
          },
          "pages/error": (props: { error: unknown }) => {
            errors.push(props.error)
            return document.createTextNode(String(props.error))
          },
        }).map(([name, value]) => [path.join(root, "src", `${name}.tsx`), value]),
      ),
    )
    provider = await import("./session-tabs")
    session = await import("./session-view")
    deck = await import("../components/session-deck")
  })

  beforeEach(() => {
    config.key = crypto.randomUUID()
    config.platform = "web"
    config.metadata = false
    config.projects = [{ worktree: directory }]
    records.length = 0
    directories.length = 0
    errors.length = 0
    terminals.mounted = 0
    terminals.disposed = 0
    switches.length = 0
    writes.length = 0
    stores.clear()
    child(directory)
    manager = undefined
    pins = createSessionPins({ pin() {}, unpin() {} })
    requests.length = 0
    responses.clear()
    setFiles(reconcile({}))
  })

  afterEach(() => {
    cleanup
      .splice(0)
      .reverse()
      .forEach((dispose) => dispose())
    event.clear()
    expect(errors).toEqual([])
  })

  async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  async function mount(url = href("a"), raw?: string) {
    expect(isServer).toBe(false)
    if (raw !== undefined) localStorage.setItem(storage(), raw)
    window.history.replaceState(null, "", `http://localhost${url}`)
    const host = document.createElement("main")
    document.body.append(host)
    cleanup.push(() => host.remove())
    const context = {} as {
      tabs: NonNullable<ReturnType<typeof provider.useSessionTabs>>
      navigate: ReturnType<typeof useNavigate>
      location: ReturnType<typeof useLocation>
    }
    const [state, setState] = createStore({ mounted: true })
    const dispose = render(
      () =>
        createComponent(Router, {
          root: (props: ParentProps) => {
            context.navigate = useNavigate()
            context.location = useLocation()
            outer = context.location
            return createComponent(Show, {
              keyed: true,
              get when() {
                return state.mounted
              },
              get children() {
                return createComponent(provider.SessionTabsProvider, {
                  get children() {
                    context.tabs = provider.useSessionTabs()!
                    return createComponent(deck.SessionDeck, {
                      component: Probe,
                      get children() {
                        return props.children
                      },
                    })
                  },
                })
              },
            })
          },
          get children() {
            return createComponent(Route, {
              path: "*",
              component: () => {
                const node = document.createElement("aside")
                node.dataset.fallback = "true"
                return node
              },
            })
          },
        }),
      host,
    )
    cleanup.push(dispose)
    await flush()
    expect(errors).toEqual([])
    return {
      ...context,
      host,
      dispose,
      unmount: () => setState("mounted", false),
      layout,
      current: () => records.findLast((record) => record.view.id === context.tabs.active())!,
      async go(to: string) {
        context.navigate(to)
        await flush()
      },
      async select(id: string) {
        context.tabs.select(id)
        await flush()
      },
    }
  }

  describe("SessionDeck router isolation", () => {
    test("A/B/A retains DOM, local state, owners, and independent route contexts", async () => {
      const app = await mount()
      const a = app.current()
      a.input.value = "unsent A"
      a.increment()
      const target = `/${base64Encode("/work/other")}/session/b?x=2#b`
      await app.go(target)
      const b = app.current()
      b.input.value = "unsent B"
      expect(b.owner).not.toBe(a.owner)
      expect(a.params.id).toBe("a")
      expect(a.params.dir).toBe(base64Encode(directory))
      expect(a.seen).toEqual([href("a")])
      expect(b.params.id).toBe("b")
      expect(b.search.x).toBe("2")
      expect(a.node.isConnected).toBe(true)
      expect(a.node.closest("[role=tabpanel]")?.getAttribute("aria-hidden")).toBe("true")
      expect((a.node.closest("[role=tabpanel]") as HTMLElement).style.display).toBe("none")
      expect(a.node.closest("[role=tabpanel]")?.hasAttribute("inert")).toBe(true)
      await app.select(a.view.id)
      expect(app.current()).toBe(a)
      expect(app.current().input).toBe(a.input)
      expect(a.input.value).toBe("unsent A")
      expect(a.state.count).toBe(1)
      expect(a.output.textContent).toEndWith(":a:1")
      expect(a.node.closest("[role=tabpanel]")?.getAttribute("aria-hidden")).toBe("false")
      expect(a.node.closest("[role=tabpanel]")?.hasAttribute("inert")).toBe(false)
      expect(b.input.value).toBe("unsent B")
      expect(b.location.pathname + b.location.search + b.location.hash).toBe(target)
      expect(records).toHaveLength(2)
      expect(records.map((record) => record.disposed)).toEqual([0, 0])
      expect(terminals).toEqual({ mounted: 1, disposed: 0 })
      await app.go("/settings")
      expect(app.tabs.active()).toBeUndefined()
      expect(app.host.querySelector("[data-fallback]")).not.toBeNull()
      expect(a.node.isConnected).toBe(true)
      expect(b.node.isConnected).toBe(true)
      await app.select(a.view.id)
      expect(app.current()).toBe(a)
      expect(records).toHaveLength(2)
    })

    test("inner navigate forwards exactly once to the outer router without mutating its origin", async () => {
      const app = await mount()
      const a = app.current()
      const push = spyOn(window.history, "pushState")
      cleanup.push(() => push.mockRestore())
      a.navigate(href("b"), { state: { source: "A" }, scroll: true })
      await flush()
      expect(push).toHaveBeenCalledTimes(1)
      expect(app.location.pathname).toBe(href("b"))
      expect(window.location.pathname).toBe(href("b"))
      expect(app.current().location.state).toMatchObject({ source: "A" })
      expect(a.location.pathname).toBe(href("a"))
      expect(a.params.id).toBe("a")
      expect(a.seen).toEqual([href("a")])
      expect(app.tabs.all()).toHaveLength(2)
      await app.select(a.view.id)
      expect(app.current()).toBe(a)
    })

    test("native anchor clicks are owned only by the outer router", async () => {
      const app = await mount()
      const a = app.current()
      await app.go(href("b"))
      const b = app.current()
      const push = spyOn(window.history, "pushState")
      cleanup.push(() => push.mockRestore())
      const link = document.createElement("a")
      link.href = href("c")
      b.node.append(link)
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
      await flush()
      expect(push).toHaveBeenCalledTimes(1)
      expect(app.current().params.id).toBe("c")
      expect(a.seen).toEqual([href("a")])
      expect(b.seen).toEqual([href("b")])
      expect(app.tabs.all()).toHaveLength(3)
    })

    test("inactive string, query, hash, and history navigation cannot steal the outer URL", async () => {
      const app = await mount()
      const a = app.current()
      await app.go(href("b"))
      const b = app.current()
      const go = spyOn(window.history, "go").mockImplementation(() => undefined)
      cleanup.push(() => go.mockRestore())
      a.navigate(href("c"))
      a.navigate(`${href("a")}#stale`, { replace: true })
      a.query({ stale: "true" })
      a.navigate(-1)
      await flush()
      expect(go).not.toHaveBeenCalled()
      expect(app.current()).toBe(b)
      expect(window.location.pathname + window.location.search + window.location.hash).toBe(href("b"))
      expect(a.seen).toEqual([href("a")])
      expect(app.tabs.all()).toHaveLength(2)
      b.navigate(-1)
      expect(go).toHaveBeenCalledTimes(1)
      expect(go).toHaveBeenCalledWith(-1)
    })

    test("native hash/state updates reach only the active panel and survive selection", async () => {
      const app = await mount(`${href("a")}#message-a`)
      const a = app.current()
      await app.go(`${href("b")}#message-b`)
      const b = app.current()
      window.history.replaceState({ message: "next" }, "", `${href("b")}#message-next`)
      window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }))
      await flush()
      expect(app.location.hash).toBe("#message-next")
      expect(app.tabs.location(b.view.id).value).toBe(`${href("b")}#message-next`)
      expect(b.location.hash).toBe("#message-next")
      expect(b.location.state).toMatchObject({ message: "next" })
      expect(a.location.hash).toBe("#message-a")
      expect(a.seen).toEqual([`${href("a")}#message-a`])
      b.query({ mode: "diff" })
      await flush()
      expect(app.location.search).toBe("?mode=diff")
      expect(b.search.mode).toBe("diff")
      expect(a.search.mode).toBeUndefined()
      await app.select(a.view.id)
      expect(app.location.hash).toBe("#message-a")
      await app.select(b.view.id)
      expect(app.location.hash).toBe("#message-next")
      expect(app.location.search).toBe("?mode=diff")
    })

    test("same-URL state updates reach the active view and survive A/B/A selection", async () => {
      const app = await mount()
      const a = app.current()
      app.navigate(href("a"), { state: { selection: 3 }, replace: true })
      await flush()
      expect(app.location.state).toMatchObject({ selection: 3 })
      expect(a.location.state).toMatchObject({ selection: 3 })
      expect(app.tabs.all()).toHaveLength(1)
      await app.go(href("b"))
      await app.select(a.view.id)
      expect(app.current()).toBe(a)
      expect(app.location.state).toMatchObject({ selection: 3 })
    })

    test("hidden directory canonicalization replaces only that view's route without selecting it", async () => {
      const app = await mount()
      const a = app.current()
      app.tabs.setSelection(a.view.id, selection)
      await app.go(href("b"))
      const b = app.current()
      const target = `/${base64Encode("/work/canonical")}/session/a`
      a.navigate(target, { replace: true })
      await flush()
      expect(app.current()).toBe(b)
      expect(app.location.pathname).toBe(href("b"))
      expect(app.tabs.all().find((tab) => tab.id === a.view.id)?.directory).toBe("/work/canonical")
      expect(a.params.dir).toBe(base64Encode("/work/canonical"))
      expect(a.params.id).toBe("a")
      expect(a.disposed).toBe(0)
      expect(app.tabs.selection(a.view.id)).toEqual(selection)
      await app.select(a.view.id)
      expect(app.current()).toBe(a)
      expect(app.location.pathname).toBe(target)
    })

    test("LRU eviction disposes only the evicted view owner and cold selection remounts it", async () => {
      const app = await mount()
      const a = app.current()
      await app.go(href("b"))
      const b = app.current()
      await app.select(a.view.id)
      for (const id of ["c", "d", "e", "f", "g"]) await app.go(href(id))
      expect(app.tabs.hot()).toHaveLength(SESSION_VIEW_LIMIT)
      expect(app.tabs.all()).toHaveLength(7)
      expect(b.disposed).toBe(1)
      expect(b.node.isConnected).toBe(false)
      expect(a.disposed).toBe(0)
      expect(a.node.isConnected).toBe(true)
      expect(directories.filter((record) => record.disposed).map((record) => record.id)).toEqual([b.view.id])
      expect(terminals).toEqual({ mounted: 1, disposed: 0 })
      await app.select(b.view.id)
      expect(app.current().view.id).toBe(b.view.id)
      expect(app.current().node).not.toBe(b.node)
      expect(app.current().owner).not.toBe(b.owner)
      expect(a.disposed).toBe(1)
      app.dispose()
      expect(records.every((record) => record.disposed === 1)).toBe(true)
      expect(directories.every((record) => record.disposed === 1)).toBe(true)
      expect(terminals).toEqual({ mounted: 1, disposed: 1 })
    })

    test.each([true, false])("draft promotion retains tab and DOM identity (active: %s)", async (active) => {
      const app = await mount(sessionTabHref(directory, "draft-a"))
      const draft = app.current()
      app.tabs.setSelection(draft.view.id, selection)
      draft.input.value = "unsent"
      draft.increment()
      expect(draft.scope()).toBe("draft-draft-a")
      if (!active) await app.go(href("b"))
      const selected = app.tabs.active()
      draft.view.promote(href("promoted"))
      await flush()
      expect(app.tabs.all().find((tab) => tab.id === draft.view.id)).toMatchObject({
        session: "promoted",
        href: href("promoted"),
        selection,
      })
      expect(draft.params.id).toBe("promoted")
      expect(draft.scope()).toBe("promoted")
      expect(draft.disposed).toBe(0)
      expect(draft.node.isConnected).toBe(true)
      expect(draft.input.value).toBe("unsent")
      expect(draft.state.count).toBe(1)
      expect(app.tabs.active()).toBe(selected)
      expect(app.location.pathname).toBe(href(active ? "promoted" : "b"))
      await app.select(draft.view.id)
      expect(app.current()).toBe(draft)
      expect(app.location.pathname).toBe(href("promoted"))
      expect(app.location.search).toBe("")
      expect(
        JSON.parse(localStorage.getItem(storage())!).all.find((tab: { id: string }) => tab.id === draft.view.id),
      ).toMatchObject({ id: draft.view.id, selection })
    })

    test.each([
      { active: true, cross: false },
      { active: false, cross: false },
      { active: true, cross: true },
      { active: false, cross: true },
    ])("draft file tabs move only into their promoted session: %j", async (input) => {
      const app = await mount(sessionTabHref(directory, "a"))
      const a = app.current()
      const source = app.layout.tabs(`${base64Encode(directory)}/draft-a`)
      source.setAll(["file://a.ts", "file://b.ts"])
      source.setActive("file://b.ts")
      await app.go(sessionTabHref(directory, "b"))
      const b = app.current()
      const other = app.layout.tabs(`${base64Encode(directory)}/draft-b`)
      other.setAll(["file://other.ts"])
      other.setActive("file://other.ts")
      const workspace = app.layout.tabs(base64Encode(directory))
      workspace.setAll(["file://workspace.ts"])
      workspace.setActive("file://workspace.ts")
      const destination = input.cross ? "/work/other" : directory
      const target = app.layout.tabs(`${base64Encode(destination)}/promoted`)
      if (input.active) await app.select(a.view.id)
      const selected = app.tabs.active()
      a.view.promote(`/${base64Encode(destination)}/session/promoted`)
      await flush()
      expect(target.all()).toEqual(["file://a.ts", "file://b.ts"])
      expect(target.active()).toBe("file://b.ts")
      expect(source.all()).toEqual([])
      expect(source.active()).toBeUndefined()
      expect(other.all()).toEqual(["file://other.ts"])
      expect(other.active()).toBe("file://other.ts")
      expect(workspace.all()).toEqual(["file://workspace.ts"])
      expect(workspace.active()).toBe("file://workspace.ts")
      expect(app.tabs.active()).toBe(selected)
      expect(a.disposed).toBe(0)
      expect(a.params.id).toBe("promoted")
      expect(a.params.dir).toBe(base64Encode(destination))
      expect(app.current()).toBe(input.active ? a : b)
      expect(app.location.pathname + app.location.search).toBe(
        input.active ? `/${base64Encode(destination)}/session/promoted` : sessionTabHref(directory, "b"),
      )
    })

    test.each([true, false])(
      "promotion into an already-open session disposes only the draft (active: %s)",
      async (active) => {
        const app = await mount(href("existing"))
        const existing = app.current()
        existing.input.value = "retained session"
        await app.go(sessionTabHref(directory, "draft-a"))
        const draft = app.current()
        if (!active) await app.select(existing.view.id)
        draft.view.promote(href("existing"))
        await flush()
        expect(app.tabs.all().map((tab) => tab.id)).toEqual([existing.view.id])
        expect(app.current()).toBe(existing)
        expect(existing.input.value).toBe("retained session")
        expect(existing.disposed).toBe(0)
        expect(draft.disposed).toBe(1)
        expect(app.tabs.location(draft.view.id)).toBeUndefined()
      },
    )
  })

  describe("root session ownership", () => {
    test("switching among forty titled saved tabs does not rewrite unchanged persistence", async () => {
      const all = Array.from({ length: 40 }, (_, index) => ({
        id: `tab-${index}`,
        session: `root-${index}`,
        root: `root-${index}`,
        href: href(`root-${index}`),
        title: `Root ${index}`,
      }))
      seed(...all.map((tab) => metadata(tab.session, undefined, tab.title)))
      const app = await mount(all[0].href, JSON.stringify({ all }))
      const original = localStorage.setItem
      const set = mock(original)
      Object.defineProperty(localStorage, "setItem", { configurable: true, value: set })
      cleanup.push(() => Object.defineProperty(localStorage, "setItem", { configurable: true, value: original }))
      for (const id of ["tab-1", "tab-0", "tab-1"]) await app.select(id)
      event.emit(directory, {
        type: "session.updated",
        properties: { info: metadata("root-1", undefined, all[1].title) },
      })
      expect(set.mock.calls.filter(([key]) => key === storage())).toHaveLength(0)
      await app.go(`${all[1].href}#message`)
      expect(set.mock.calls.filter(([key]) => key === storage())).toHaveLength(1)
    })

    test("forty cold restored directories allocate no child stores or hot roots and remain evictable", async () => {
      const manager = manage()
      const all = Array.from({ length: 40 }, (_, index) => ({
        id: `tab-${index}`,
        directory: `/cold/${index}`,
        root: `root-${index}`,
        href: `/${base64Encode(`/cold/${index}`)}/session/root-${index}`,
        title: `Root ${index}`,
      }))
      const app = await mount("/", JSON.stringify({ all }))
      expect(app.tabs.all()).toHaveLength(40)
      expect(app.tabs.hot()).toEqual([])
      expect(records).toHaveLength(0)
      expect(Object.keys(manager.children)).toEqual([])
      expect(manager.vcsCache.size + manager.metaCache.size + manager.iconCache.size).toBe(0)
      createRoot((dispose) => {
        all.forEach((tab) => expect(manager.peek(tab.directory)).toBeUndefined())
        dispose()
      })
      expect(Object.keys(manager.children)).toEqual([])
      all.forEach((tab) => manager.child(tab.directory, { bootstrap: false }))
      expect(Object.keys(manager.children)).toHaveLength(MAX_DIR_STORES)
      expect(all.some((tab) => manager.pinned(tab.directory))).toBe(false)
      const last = all.at(-1)!.directory
      createRoot((dispose) => {
        expect(manager.peek(last)).toBe(manager.children[last][0])
        expect(manager.pinned(last)).toBe(false)
        expect(manager.disposeDirectory(last)).toBe(true)
        expect(manager.peek(last)).toBeUndefined()
        dispose()
      })
      expect(requests).toEqual([])
      expect(records).toHaveLength(0)
    })

    test("peek observes a newly created directory without acquiring its lifetime", async () => {
      const manager = manage()
      const app = await mount(
        "/",
        JSON.stringify({
          all: [
            { id: "root", href: href("a") },
            { id: "child", href: href("child") },
          ],
        }),
      )
      expect(Object.keys(manager.children)).toEqual([])
      manager.child(directory, { bootstrap: false })[1]("session", [metadata("a"), metadata("child", "a")])
      await flush()
      expect(app.tabs.all().map((tab) => tab.id)).toEqual(["root"])
      expect(manager.pinned(directory)).toBe(false)
      expect(manager.disposeDirectory(directory)).toBe(true)
      expect(app.tabs.hot()).toEqual([])
      expect(requests).toEqual([])
    })

    test("resolved hot ancestry survives trimming but cached reparenting takes precedence", async () => {
      seed(metadata("a", undefined, "Root A"), metadata("parent", "a"), metadata("grand", "parent"))
      const app = await mount(href("grand"))
      const a = app.current()
      await app.go(href("b"))
      child(directory)[1]("session", (all) => all.filter((item) => !["a", "parent"].includes(item.id)))
      await app.select(a.view.id)
      expect(requests).toEqual([])
      expect(app.current()).toBe(a)
      expect(app.tabs.all()[0]).toMatchObject({ root: "a", session: "grand", title: "Root A" })
      const lookup = Promise.withResolvers<{ data: Session }>()
      responses.set("unknown", lookup.promise)
      seed(metadata("parent", "unknown"))
      await app.go(href("b"))
      await app.select(a.view.id)
      expect(app.tabs.active()).toBeUndefined()
      expect(requests.map((request) => request.sessionID)).toEqual(["unknown"])
      lookup.resolve({ data: metadata("unknown", "b") })
      await flush()
      expect(app.current().params.id).toBe("grand")
      expect(app.tabs.all()).toHaveLength(1)
      expect(app.tabs.all()[0].root).toBe("b")
    })

    test("root metadata stays pinned for the hot view lifetime rather than just the displayed session", async () => {
      config.metadata = true
      const manager = manage()
      const [store, set] = manager.child(directory, { bootstrap: false })
      set("session", [
        metadata("a", undefined, "Root A"),
        metadata("b"),
        metadata("grand", "parent"),
        metadata("parent", "a"),
      ])
      set("session_status", "a", { type: "busy" })
      const app = await mount(href("grand"))
      const a = app.current()
      await app.go(href("b"))
      expect(pins.preserve(directory).toSorted()).toEqual(["a", "b"])
      set("session", (all) =>
        preserveSessions(trimSessions(all, { limit: 0, permission: {} }), all, pins.preserve(directory)),
      )
      expect(store.session.map((session) => session.id)).toEqual(["a", "b"])
      await app.select(a.view.id)
      expect(app.current()).toBe(a)
      expect(app.tabs.title(app.tabs.all()[0])).toBe("Root A")
      expect(app.tabs.busy(app.tabs.all()[0])).toBe(true)
      expect(requests).toEqual([])
      for (const id of ["c", "d", "e", "f", "g", "existing"]) await app.go(href(id))
      expect(a.disposed).toBe(1)
      expect(pins.preserve(directory)).not.toContain("a")
      app.dispose()
      expect(pins.preserve(directory)).toEqual([])
      expect(manager.pinned(directory)).toBe(false)
    })

    test("failed pending navigation returns to the committed tab's promoted URL instead of resurrecting its draft", async () => {
      const lookup = Promise.withResolvers<{ data: Session }>()
      responses.set("unknown", lookup.promise)
      const app = await mount(sessionTabHref(directory, "draft"))
      const draft = app.current()
      await app.go(href("unknown"))
      draft.view.promote(href("promoted"))
      await flush()
      expect(app.location.pathname).toBe(href("unknown"))
      expect(draft.params.id).toBe("promoted")
      lookup.reject(new Error("Metadata unavailable"))
      await flush()
      expect(app.location.pathname + app.location.search).toBe(href("promoted"))
      expect(app.current()).toBe(draft)
      expect(app.tabs.all()).toHaveLength(1)
      expect(app.tabs.all()[0]).toMatchObject({ id: draft.view.id, session: "promoted", root: "promoted" })
      expect(draft.disposed).toBe(0)
    })

    test("event-populated ancestry wins over a failed inflight metadata request", async () => {
      const lookup = Promise.withResolvers<{ data: Session }>()
      responses.set("grand", lookup.promise)
      const app = await mount()
      const a = app.current()
      await app.go(href("grand"))
      for (const info of [metadata("parent", "a"), metadata("grand", "parent")]) {
        seed(info)
        event.emit(directory, { type: "session.created", properties: { info } })
      }
      lookup.reject(new Error("Request failed after the session event"))
      await flush()
      expect(app.location.pathname).toBe(href("grand"))
      expect(app.current()).toBe(a)
      expect(a.params.id).toBe("grand")
      expect(app.tabs.all()).toHaveLength(1)
      expect(requests.map((request) => request.sessionID)).toEqual(["grand"])
    })

    test("root, child, grandchild, sibling and parent routes retain the top tab and inner owner", async () => {
      seed(
        metadata("a", undefined, "Root A"),
        metadata("child", "a", "Child"),
        metadata("grand", "child"),
        metadata("sibling", "a"),
      )
      const app = await mount()
      const a = app.current()
      a.increment()
      app.tabs.setSelection(a.view.id, selection)
      const tab = app.tabs.all()[0]
      for (const id of ["child", "grand", "sibling", "child", "a"]) {
        a.navigate(href(id))
        await flush()
        expect(app.current()).toBe(a)
        expect(a.params.id).toBe(id)
        expect(a.scope()).toBe(id)
        expect(a.state.count).toBe(1)
        expect(a.disposed).toBe(0)
        expect(a.node.isConnected).toBe(true)
        expect(app.tabs.all()).toHaveLength(1)
        expect(app.tabs.hot()).toEqual([a.view.id])
        expect(tab).toMatchObject({ id: a.view.id, root: "a", session: id, href: href(id) })
        expect(app.tabs.selection(a.view.id)).toEqual(selection)
        expect(app.tabs.title(tab)).toBe("Root A")
      }
      await app.go(href("b"))
      const b = app.current()
      expect(b.owner).not.toBe(a.owner)
      expect(app.tabs.all()).toHaveLength(2)
      await app.go(href("grand"))
      expect(app.current()).toBe(a)
      expect(b.params.id).toBe("b")
      await app.select(b.view.id)
      await app.select(a.view.id)
      expect(app.location.pathname).toBe(href("grand"))
      expect(app.current()).toBe(a)
      expect(records).toHaveLength(2)
      expect(requests).toEqual([])
    })

    test("native child and parent anchors plus history updates route only the root owner's panel", async () => {
      seed(metadata("child", "a"), metadata("grand", "child"))
      const app = await mount()
      const a = app.current()
      await app.go(href("b"))
      const b = app.current()
      const push = spyOn(window.history, "pushState")
      cleanup.push(() => push.mockRestore())
      for (const id of ["child", "grand", "a"]) {
        const link = document.createElement("a")
        link.href = href(id)
        app.current().node.append(link)
        link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
        await flush()
        expect(app.current()).toBe(a)
        expect(a.params.id).toBe(id)
        expect(app.tabs.all()).toHaveLength(2)
      }
      expect(push).toHaveBeenCalledTimes(3)
      window.history.replaceState({ message: "child" }, "", `${href("child")}?mode=diff#message-child`)
      window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }))
      await flush()
      expect(app.current()).toBe(a)
      expect(a.params.id).toBe("child")
      expect(a.search.mode).toBe("diff")
      expect(a.location.hash).toBe("#message-child")
      expect(a.location.state).toMatchObject({ message: "child" })
      expect(b.seen).toEqual([href("b")])
      await app.select(b.view.id)
      await app.select(a.view.id)
      expect(a.location.state).toMatchObject({ message: "child" })
      expect(records).toHaveLength(2)
    })

    test("missing child and ancestor metadata resolve without provisional tabs or stale active views", async () => {
      const first = Promise.withResolvers<{ data: Session }>()
      const second = Promise.withResolvers<{ data: Session }>()
      responses.set("child", first.promise)
      responses.set("parent", second.promise)
      const app = await mount()
      const a = app.current()
      await app.go(href("child"))
      expect(app.tabs.active()).toBeUndefined()
      expect(a.view.active()).toBe(false)
      expect(a.node.isConnected).toBe(true)
      expect(a.node.closest("[role=tabpanel]")?.hasAttribute("inert")).toBe(true)
      expect(a.params.id).toBe("a")
      expect(app.tabs.all()).toHaveLength(1)
      expect(records).toHaveLength(1)
      a.navigate(href("b"))
      expect(app.location.pathname).toBe(href("child"))
      first.resolve({ data: metadata("child", "parent") })
      await flush()
      expect(requests.map((request) => request.sessionID)).toEqual(["child", "parent"])
      expect(app.tabs.active()).toBeUndefined()
      expect(app.tabs.all()).toHaveLength(1)
      second.resolve({ data: metadata("parent", "a") })
      await flush()
      expect(app.current()).toBe(a)
      expect(a.params.id).toBe("child")
      expect(app.tabs.all()[0].root).toBe("a")
      expect(a.disposed).toBe(0)
      expect(requests.every((request) => request.directory === directory)).toBe(true)
      expect(child(directory)[0].session.find((item) => item.id === "parent")?.parentID).toBe("a")
    })

    test("cold deep links fetch only missing metadata through the root and share inflight lookups", async () => {
      const lookup = Promise.withResolvers<{ data: Session }>()
      responses.set("grand", lookup.promise)
      responses.set("child", Promise.resolve({ data: metadata("child", "root") }))
      responses.set("root", Promise.resolve({ data: metadata("root", undefined, "Root title") }))
      const app = await mount(href("grand"))
      expect(app.tabs.all()).toEqual([])
      expect(records).toHaveLength(0)
      await app.go(`${href("grand")}#latest`)
      expect(requests.map((request) => request.sessionID)).toEqual(["grand"])
      lookup.resolve({ data: metadata("grand", "child") })
      await flush()
      expect(requests.map((request) => request.sessionID)).toEqual(["grand", "child", "root"])
      expect(app.tabs.all()).toHaveLength(1)
      expect(app.tabs.all()[0]).toMatchObject({ root: "root", session: "grand", title: "Root title" })
      expect(app.current().params.id).toBe("grand")
      expect(app.current().location.hash).toBe("#latest")
      expect(records).toHaveLength(1)
    })

    test.each(["navigate", "close", "removeProject", "project.deleted", "dispose", "server"])(
      "late ancestry results cannot undo %s",
      async (action) => {
        const lookup = Promise.withResolvers<{ data: Session }>()
        responses.set("child", lookup.promise)
        const app = await mount()
        const a = app.current()
        await app.go(href("child"))
        if (action === "navigate") await app.go(href("b"))
        if (action === "close") app.tabs.close(a.view.id)
        if (action === "removeProject") app.tabs.removeProject([directory])
        if (action === "project.deleted") {
          event.emit("global", {
            type: "project.deleted",
            properties: { id: "project", worktree: directory, sandboxes: [], time: { created: 1, updated: 1 } },
          })
        }
        if (action === "dispose") {
          app.unmount()
          await app.go("/")
        }
        if (action === "server") app.tabs.switchServer("next-server" as ServerConnection.Key)
        await flush()
        const before = JSON.stringify(app.tabs.all())
        const url = app.location.pathname
        const count = records.length
        lookup.resolve({ data: metadata("child", "a") })
        await flush()
        expect(app.location.pathname).toBe(url)
        expect(JSON.stringify(app.tabs.all())).toBe(before)
        expect(records).toHaveLength(count)
        expect(child(directory)[0].session.some((item) => item.id === "child")).toBe(false)
        expect(url).toBe(action === "navigate" ? href("b") : "/")
      },
    )

    test("persisted root and child tabs coalesce into the root ID and reload its last child route", async () => {
      seed(metadata("a", undefined, "Root A"), metadata("child", "a", "Child title"))
      const app = await mount(
        href("child"),
        JSON.stringify({
          all: [
            { id: "legacy-child", href: href("child"), title: "Child title" },
            { id: "saved-root", href: href("a"), title: "Root A" },
            { id: "cold-b", href: href("b") },
          ],
        }),
      )
      expect(app.tabs.all().map((tab) => tab.id)).toEqual(["saved-root", "cold-b"])
      expect(app.tabs.active()).toBe("saved-root")
      expect(app.tabs.all()[0]).toMatchObject({ root: "a", session: "child", title: "Root A" })
      expect(app.tabs.hot()).toEqual(["saved-root"])
      expect(records).toHaveLength(1)
      expect(requests).toEqual([])
      app.dispose()
      stores.clear()
      responses.set("child", Promise.resolve({ data: metadata("child", "a") }))
      const restored = await mount(href("child"))
      expect(restored.tabs.active()).toBe("saved-root")
      expect(restored.tabs.all().map((tab) => tab.id)).toEqual(["saved-root", "cold-b"])
      expect(restored.tabs.all()[0]).toMatchObject({ root: "a", session: "child", title: "Root A" })
      expect(restored.current().params.id).toBe("child")
      expect(requests.map((request) => request.sessionID)).toEqual(["child"])
      await restored.go(href("a"))
      expect(restored.tabs.active()).toBe("saved-root")
      expect(restored.tabs.all()).toHaveLength(2)
    })

    test("cold legacy duplicates consolidate when cached ancestry arrives without fetching or mounting them", async () => {
      const app = await mount(
        "/",
        JSON.stringify({
          all: [
            { id: "legacy-child", href: href("child"), title: "Child" },
            { id: "saved-root", href: href("a") },
            { id: "cold-unknown", href: href("unknown") },
          ],
        }),
      )
      expect(app.tabs.all()).toHaveLength(3)
      seed(metadata("child", "a"))
      await flush()
      expect(app.tabs.all().map((tab) => tab.id)).toEqual(["saved-root", "cold-unknown"])
      expect(requests).toEqual([])
      expect(records).toHaveLength(0)
    })

    test("selecting the same pending persisted child does not cancel its lookup", async () => {
      const lookup = Promise.withResolvers<{ data: Session }>()
      responses.set("child", lookup.promise)
      const app = await mount(href("child"), JSON.stringify({ all: [{ id: "saved", href: href("child") }] }))
      await app.select("saved")
      lookup.resolve({ data: metadata("child", "a") })
      await flush()
      expect(app.tabs.active()).toBe("saved")
      expect(app.current().params.id).toBe("child")
      expect(app.tabs.all()).toHaveLength(1)
      expect(app.tabs.all()[0].root).toBe("a")
    })

    test("late cached ancestry merges an active duplicate into the existing hot root owner", async () => {
      seed(metadata("child"))
      const app = await mount()
      const a = app.current()
      a.increment()
      await app.go(`${href("child")}#message`)
      const duplicate = app.current()
      seed(metadata("child", "a"))
      await flush()
      expect(app.current()).toBe(a)
      expect(a.params.id).toBe("child")
      expect(a.location.hash).toBe("#message")
      expect(a.state.count).toBe(1)
      expect(a.disposed).toBe(0)
      expect(duplicate.disposed).toBe(1)
      expect(app.tabs.location(duplicate.view.id)).toBeUndefined()
      expect(app.tabs.all()).toHaveLength(1)
      expect(app.tabs.hot()).toEqual([a.view.id])
    })

    test("promotion into an existing owner displays the requested root rather than its saved child", async () => {
      seed(metadata("child", "a"))
      const app = await mount(href("child"))
      const a = app.current()
      await app.go(sessionTabHref(directory, "draft"))
      const draft = app.current()
      draft.view.promote(href("a"))
      await flush()
      expect(app.current()).toBe(a)
      expect(a.params.id).toBe("a")
      expect(a.disposed).toBe(0)
      expect(draft.disposed).toBe(1)
      expect(app.tabs.all()).toHaveLength(1)
    })

    test("hidden directory canonicalization preserves child ownership and the same hot view", async () => {
      const canonical = "/work/canonical"
      seed(metadata("child", "a"), metadata("child", "a", "", canonical))
      const app = await mount(href("child"))
      const a = app.current()
      await app.go(href("b"))
      const b = app.current()
      const target = `/${base64Encode(canonical)}/session/child`
      a.navigate(target, { replace: true })
      await flush()
      expect(app.current()).toBe(b)
      expect(app.tabs.all()[0]).toMatchObject({ id: a.view.id, directory: canonical, root: "a", session: "child" })
      expect(a.params.id).toBe("child")
      expect(a.params.dir).toBe(base64Encode(canonical))
      await app.select(a.view.id)
      expect(app.current()).toBe(a)
      expect(app.location.pathname).toBe(target)
      expect(a.disposed).toBe(0)
    })

    test.each([false, true])(
      "removed metadata cannot be resurrected by an inflight lookup (archived: %s)",
      async (archived) => {
        const lookup = Promise.withResolvers<{ data: Session }>()
        responses.set("child", lookup.promise)
        const app = await mount()
        const a = app.current()
        await app.go(href("child"))
        const info = metadata("child", "a")
        if (archived) info.time.archived = 2
        event.emit(directory, { type: archived ? "session.updated" : "session.deleted", properties: { info } })
        lookup.resolve({ data: metadata("child", "a") })
        await flush()
        expect(app.current()).toBe(a)
        expect(app.location.pathname).toBe(href("a"))
        expect(app.tabs.all()).toHaveLength(1)
        expect(child(directory)[0].session.some((item) => item.id === "child")).toBe(false)
      },
    )

    test("cyclic ancestry fails without inventing an owner or replacing the retained root", async () => {
      seed(metadata("child", "grand"), metadata("grand", "child"))
      const app = await mount()
      const a = app.current()
      await app.go(href("child"))
      expect(app.current()).toBe(a)
      expect(app.location.pathname).toBe(href("a"))
      expect(app.tabs.all()).toHaveLength(1)
      expect(requests).toEqual([])
    })

    test("tab metadata consistently follows the root rather than the displayed child", async () => {
      config.metadata = true
      seed(metadata("a", undefined, "Root A"), metadata("child", "a", "Child title"))
      child(directory)[1]("session_status", "a", { type: "busy" })
      const app = await mount(href("child"))
      const tab = app.tabs.all()[0]
      expect(app.tabs.title(tab)).toBe("Root A")
      expect(app.tabs.busy(tab)).toBe(true)
      child(directory)[1]("session_status", "child", { type: "idle" })
      event.emit(directory, { type: "session.status", properties: { sessionID: "child", status: { type: "idle" } } })
      expect(app.tabs.busy(tab)).toBe(true)
      seed(metadata("child", "a", "Renamed child"))
      event.emit(directory, { type: "session.updated", properties: { info: metadata("child", "a", "Renamed child") } })
      expect(app.tabs.title(tab)).toBe("Root A")
      seed(metadata("a", undefined, "Renamed root"))
      event.emit(directory, { type: "session.updated", properties: { info: metadata("a", undefined, "Renamed root") } })
      expect(app.tabs.title(tab)).toBe("Renamed root")
      child(directory)[1]("session_status", "a", { type: "idle" })
      event.emit(directory, { type: "session.status", properties: { sessionID: "a", status: { type: "idle" } } })
      expect(app.tabs.busy(tab)).toBe(false)
      child(directory)[1]("session_status", "child", { type: "busy" })
      event.emit(directory, { type: "session.status", properties: { sessionID: "child", status: { type: "busy" } } })
      expect(app.tabs.busy(tab)).toBe(false)
    })

    test("a child removal updates its hidden owner without stealing a pending unrelated navigation", async () => {
      seed(metadata("child", "a"))
      const lookup = Promise.withResolvers<{ data: Session }>()
      responses.set("next", lookup.promise)
      const app = await mount(href("child"))
      const a = app.current()
      await app.go(href("next"))
      child(directory)[1]("session", (all) => all.filter((item) => item.id !== "child"))
      event.emit(directory, { type: "session.deleted", properties: { info: metadata("child", "a") } })
      await flush()
      expect(app.location.pathname).toBe(href("next"))
      expect(app.tabs.active()).toBeUndefined()
      expect(a.params.id).toBe("a")
      lookup.resolve({ data: metadata("next", "b") })
      await flush()
      expect(app.current().params.id).toBe("next")
      expect(app.tabs.all().map((tab) => tab.root)).toEqual(["a", "b"])
      expect(a.disposed).toBe(0)
    })

    test.each([
      { archived: false, background: false },
      { archived: true, background: false },
      { archived: false, background: true },
      { archived: true, background: true },
    ])("removing a displayed child falls back to the root without closing its owner: %j", async (input) => {
      seed(metadata("a", undefined, "Root A"), metadata("child", "a"))
      const app = await mount(href("child"))
      const a = app.current()
      if (input.background) await app.go(href("b"))
      const selected = app.tabs.active()
      child(directory)[1]("session", (all) => all.filter((item) => item.id !== "child"))
      const info = metadata("child", "a")
      if (input.archived) info.time.archived = 2
      event.emit(directory, { type: input.archived ? "session.updated" : "session.deleted", properties: { info } })
      await flush()
      expect(app.tabs.active()).toBe(selected)
      expect(app.tabs.all()).toHaveLength(input.background ? 2 : 1)
      expect(app.tabs.all()[0]).toMatchObject({ id: a.view.id, session: "a", root: "a", title: "Root A" })
      expect(a.params.id).toBe("a")
      expect(a.disposed).toBe(0)
      expect(app.location.pathname).toBe(href(input.background ? "b" : "a"))
      event.emit(directory, { type: "session.deleted", properties: { info: metadata("a") } })
      await flush()
      expect(a.disposed).toBe(1)
      expect(app.tabs.all()).toHaveLength(input.background ? 1 : 0)
    })

    test("batched closing while displaying a descendant cannot resurrect its root or neighbor", async () => {
      seed(metadata("child", "a"))
      const app = await mount()
      const a = app.current()
      await app.go(href("b"))
      const b = app.current()
      await app.go(href("child"))
      batch(() => {
        app.tabs.close(a.view.id)
        app.tabs.close(b.view.id)
      })
      await flush()
      expect(app.tabs.all()).toEqual([])
      expect(app.tabs.hot()).toEqual([])
      expect(app.location.pathname).toBe("/")
      expect(records).toHaveLength(2)
    })
  })

  describe("project tab removal", () => {
    test.each(["root", "draft", "other"])(
      "removeProject closes normalized root, session, draft and cold tabs without deleting state (active: %s)",
      async (active) => {
        config.metadata = true
        const manager = manage()
        manager.child(directory, { bootstrap: false })[1]("session", [metadata("a"), metadata("child", "a")])
        const sandbox = "/sandboxes/deleted"
        const other = `${directory}/unrelated`
        const app = await mount(
          href("child"),
          JSON.stringify({
            all: [
              { id: "root", root: "a", href: href("child") },
              { id: "draft", href: sessionTabHref(`${directory}/`, "unsent") },
              { id: "workspace", href: prefix },
              { id: "cold", href: `/${base64Encode(sandbox)}/session/unknown` },
              { id: "other", href: sessionTabHref(other, "retained") },
              { id: "cold-other", href: `/${base64Encode(other)}/session/unknown` },
            ],
          }),
        )
        await app.select("draft")
        await app.select("other")
        const retained = app.current()
        retained.input.value = "Unrelated draft"
        await app.select(active)
        const closed = app.tabs.all().filter((tab) => !tab.id.includes("other"))
        app.tabs.report("draft", "Unsent draft", true)
        const source = layout.tabs(`${base64Encode(directory)}/draft-unsent`)
        source.setAll(["file://unsent.ts"])
        source.setActive("file://unsent.ts")
        const prompt = Persist.session(directory, "draft-unsent", "prompt")
        const key = `${prompt.storage}:${prompt.key}`
        localStorage.setItem(key, '{"prompt":"Unsent draft"}')
        cleanup.push(() => localStorage.removeItem(key))
        writes.length = 0
        const push = spyOn(window.history, "pushState")
        cleanup.push(() => push.mockRestore())
        expect(pins.preserve(directory)).toEqual(["a"])

        app.tabs.removeProject([`${directory}///`, `${sandbox}/`])
        expect(app.tabs.all().map((tab) => tab.id)).toEqual(["other", "cold-other"])
        expect(pins.preserve(directory)).toEqual([])
        expect(manager.pinned(directory)).toBe(false)
        expect(manager.disposeDirectory(directory)).toBe(true)
        await flush()

        expect(app.current()).toBe(retained)
        expect(retained.input.value).toBe("Unrelated draft")
        expect(app.location.pathname + app.location.search).toBe(sessionTabHref(other, "retained"))
        expect(push).toHaveBeenCalledTimes(active === "other" ? 0 : 1)
        expect(app.tabs.hot()).toEqual(["other"])
        closed.forEach((tab) => {
          expect(app.tabs.location(tab.id)).toBeUndefined()
          expect(app.tabs.busy(tab)).toBe(false)
        })
        expect(records).toHaveLength(3)
        expect(records.map((record) => record.disposed)).toEqual([1, 1, 0])
        expect(directories.map((record) => record.disposed)).toEqual([1, 1, 0])
        expect(terminals).toEqual({ mounted: 1, disposed: 0 })
        expect(Object.keys(manager.children)).toEqual([])
        expect(source.all()).toEqual(["file://unsent.ts"])
        expect(source.active()).toBe("file://unsent.ts")
        expect(localStorage.getItem(key)).toBe('{"prompt":"Unsent draft"}')
        expect(writes).toEqual([])
        expect(requests).toEqual([])
        expect(JSON.parse(localStorage.getItem(storage())!).all.map((tab: { id: string }) => tab.id)).toEqual([
          "other",
          "cold-other",
        ])
        app.tabs.removeProject([directory, sandbox])
        await flush()
        expect(push).toHaveBeenCalledTimes(active === "other" ? 0 : 1)
      },
    )

    test.each(["global", directory])(
      "project.deleted matches known worktree/sandboxes and cached project IDs without owning overview navigation: %s",
      async (scope) => {
        const manager = manage()
        const sandbox = "C:\\work\\sandbox"
        const alias = "/work/alias"
        const other = "/work/other"
        manager.child(alias, { bootstrap: false })[1]("project", "project")
        manager.child(other, { bootstrap: false })[1]("project", "other")
        const overview = `/${base64Encode(directory)}/sessions`
        const app = await mount(
          overview,
          JSON.stringify({
            all: [
              { id: "root", href: href("unknown") },
              { id: "sandbox", href: sessionTabHref(sandbox, "unsent") },
              { id: "alias", href: `/${base64Encode(alias)}/session/unknown` },
              { id: "other", href: sessionTabHref(other, "retained") },
              { id: "cold", href: sessionTabHref("/cold/other", "retained") },
            ],
          }),
        )
        event.emit(scope, {
          type: "project.deleted",
          properties: {
            id: "project",
            worktree: `${directory}/`,
            sandboxes: [`${sandbox}\\`],
            time: { created: 1, updated: 1 },
          },
        })
        await flush()
        expect(app.tabs.all().map((tab) => tab.id)).toEqual(["other", "cold"])
        expect(app.tabs.active()).toBeUndefined()
        expect(app.tabs.hot()).toEqual([])
        expect(app.location.pathname).toBe(overview)
        expect(Object.keys(manager.children)).toEqual([alias, other])
        expect([alias, other].some(manager.pinned)).toBe(false)
        expect(records).toHaveLength(0)
        expect(requests).toEqual([])
      },
    )

    test.each([false, true])(
      "project.deleted cancels a cached-project deep link before any view commits (persisted: %s)",
      async (persisted) => {
        const manager = manage()
        const alias = "/work/alias"
        const [store, set] = manager.child(alias, { bootstrap: false })
        set("project", "project")
        const lookup = Promise.withResolvers<{ data: Session }>()
        responses.set("unknown", lookup.promise)
        const url = `/${base64Encode(alias)}/session/unknown`
        const app = await mount(url, JSON.stringify({ all: persisted ? [{ id: "cold", href: url }] : [] }))
        expect(app.tabs.active()).toBeUndefined()
        expect(requests).toEqual([{ directory: alias, sessionID: "unknown" }])
        event.emit("global", {
          type: "project.deleted",
          properties: { id: "project", worktree: directory, sandboxes: [], time: { created: 1, updated: 1 } },
        })
        await flush()
        expect(app.location.pathname).toBe("/")
        lookup.resolve({ data: metadata("unknown", "missing-parent", "", alias) })
        await flush()
        expect(app.tabs.all()).toEqual([])
        expect(app.tabs.hot()).toEqual([])
        expect(app.location.pathname).toBe("/")
        expect(store.session).toEqual([])
        expect(records).toHaveLength(0)
        expect(requests).toEqual([{ directory: alias, sessionID: "unknown" }])
      },
    )

    test("Layout navigation supersedes a queued project-removal redirect", async () => {
      const app = await mount()
      const overview = `/${base64Encode("/work/other")}/sessions`
      batch(() => {
        app.tabs.removeProject([directory])
        app.navigate(overview)
      })
      await flush()
      expect(app.location.pathname).toBe(overview)
      expect(app.tabs.all()).toEqual([])
      expect(app.tabs.hot()).toEqual([])
      expect(records).toHaveLength(1)
      expect(records[0].disposed).toBe(1)
      expect(requests).toEqual([])
    })

    test("project removal ignores a stale provider after the server key changes", async () => {
      const app = await mount()
      const key = storage()
      const before = localStorage.getItem(key)
      config.key = crypto.randomUUID()
      const current = JSON.stringify({ all: [{ id: "other-server", href: href("a") }] })
      localStorage.setItem(storage(), current)
      app.tabs.removeProject([directory])
      event.emit("global", {
        type: "project.deleted",
        properties: { id: "project", worktree: directory, sandboxes: [], time: { created: 1, updated: 1 } },
      })
      await flush()
      expect(app.tabs.all()).toHaveLength(1)
      expect(app.location.pathname).toBe(href("a"))
      expect(localStorage.getItem(key)).toBe(before)
      expect(localStorage.getItem(storage())).toBe(current)
      expect(requests).toEqual([])
    })
  })

  describe("SessionTabsProvider lifecycle", () => {
    test("partial selection updates remain tab-local and explicit Default survives provider restoration", async () => {
      const app = await mount()
      const a = app.tabs.active()!
      await app.go(href("b"))
      const b = app.tabs.active()!
      app.tabs.setSelection(a, selection)
      app.tabs.setSelection(b, { variant: { "fixture/one": null } })
      app.tabs.setSelection(b, { agent: "build", initialized: true })
      expect(app.tabs.selection(a)).toEqual(selection)
      expect(app.tabs.selection(b)).toEqual({
        agent: "build",
        model: {},
        variant: { "fixture/one": null },
        initialized: true,
      })
      const saved = JSON.parse(localStorage.getItem(storage())!)
      app.dispose()
      const restored = await mount(href("b"))
      expect(restored.tabs.active()).toBe(b)
      expect(restored.tabs.selection(a)).toEqual(selection)
      expect(restored.tabs.selection(b)).toEqual(saved.all[1].selection)
      expect(restored.tabs.selection(b)?.variant).toHaveProperty("fixture/one", null)
    })

    test("selection is isolated by server even for the same stable ID and stale setters cannot write either scope", async () => {
      const key = config.key
      const first = await mount(href("a"), JSON.stringify({ all: [{ id: "same", href: href("a"), selection }] }))
      const previous = storage()
      const saved = localStorage.getItem(previous)
      config.key = crypto.randomUUID()
      const current = storage()
      const second = await mount(href("a"), JSON.stringify({ all: [{ id: "same", href: href("a") }] }))
      expect(second.tabs.selection("same")).toBeUndefined()
      second.tabs.setSelection("same", { variant: { "fixture/one": null }, initialized: true })
      const next = localStorage.getItem(current)
      first.tabs.setSelection("same", { agent: "stale", initialized: false })
      expect(localStorage.getItem(previous)).toBe(saved)
      expect(localStorage.getItem(current)).toBe(next)
      expect(first.tabs.selection("same")).toEqual(selection)
      second.dispose()
      first.dispose()
      config.key = key
      const restored = await mount()
      expect(restored.tabs.active()).toBe("same")
      expect(restored.tabs.selection("same")).toEqual(selection)
    })

    test("creates independent drafts, reorders and closes tabs without deleting other state", async () => {
      const app = await mount("/")
      expect(app.tabs.all()).toEqual([])
      expect(app.host.querySelector("[data-fallback]")).not.toBeNull()
      app.tabs.new()
      await flush()
      const a = app.current()
      app.tabs.new()
      await flush()
      const b = app.current()
      expect(a.search.draft).not.toBe(b.search.draft)
      expect(a.params.id).toBeUndefined()
      expect(b.params.id).toBeUndefined()
      app.tabs.move(b.view.id, -10)
      expect(app.tabs.all().map((tab) => tab.id)).toEqual([b.view.id, a.view.id])
      app.tabs.move(b.view.id, 100)
      expect(app.tabs.all().map((tab) => tab.id)).toEqual([a.view.id, b.view.id])
      app.tabs.report(a.view.id, "Draft A", true)
      const tab = app.tabs.all().find((tab) => tab.id === a.view.id)!
      expect(app.tabs.title(tab)).toBe("Draft A")
      expect(app.tabs.busy(tab)).toBe(true)
      app.tabs.close(a.view.id)
      await flush()
      expect(app.current()).toBe(b)
      expect(a.disposed).toBe(1)
      expect(app.tabs.location(a.view.id)).toBeUndefined()
      expect(app.tabs.busy(tab)).toBe(false)
      app.tabs.close(b.view.id)
      await flush()
      expect(app.location.pathname).toBe("/")
      expect(app.tabs.all()).toEqual([])
      expect(app.tabs.hot()).toEqual([])
      expect(b.disposed).toBe(1)
      expect(app.host.querySelector("[data-fallback]")).not.toBeNull()
    })

    test("closing the active tab selects its right neighbor, then its left neighbor", async () => {
      const app = await mount()
      const a = app.current()
      await app.go(href("b"))
      const b = app.current()
      await app.go(href("c"))
      const c = app.current()
      await app.select(b.view.id)
      app.tabs.close(b.view.id)
      await flush()
      expect(app.current()).toBe(c)
      app.tabs.close(c.view.id)
      await flush()
      expect(app.current()).toBe(a)
      expect(a.disposed).toBe(0)
    })

    test.each([
      { action: "close", remaining: false },
      { action: "close", remaining: true },
      { action: "deleted", remaining: false },
      { action: "deleted", remaining: true },
      { action: "archived", remaining: false },
      { action: "archived", remaining: true },
    ])("batched tab removals cannot resurrect their scheduled neighbor: %j", async (input) => {
      const app = await mount()
      const a = app.current()
      await app.go(href("b"))
      const b = app.current()
      if (input.remaining) await app.go(href("c"))
      const count = records.length
      await app.select(a.view.id)
      batch(() => {
        for (const view of [a, b]) {
          if (input.action === "close") {
            app.tabs.close(view.view.id)
            continue
          }
          const info = {
            id: view.params.id!,
            slug: `session-${view.params.id}`,
            projectID: "project",
            directory,
            title: view.params.id!,
            version: "1",
            time: { created: 0, updated: 1, archived: input.action === "archived" ? 2 : undefined },
          }
          event.emit(directory, {
            type: input.action === "deleted" ? "session.deleted" : "session.updated",
            properties: { info },
          })
        }
      })
      expect(app.tabs.all().map((tab) => tab.session)).toEqual(input.remaining ? ["c"] : [])
      await flush()
      expect(app.tabs.all().map((tab) => tab.session)).toEqual(input.remaining ? ["c"] : [])
      expect(app.location.pathname).toBe(input.remaining ? href("c") : "/")
      expect(app.tabs.hot()).toEqual(input.remaining ? [app.tabs.active()!] : [])
      expect(app.tabs.location(a.view.id)).toBeUndefined()
      expect(app.tabs.location(b.view.id)).toBeUndefined()
      expect(a.disposed).toBe(1)
      expect(b.disposed).toBe(1)
      expect(records).toHaveLength(count)
      expect(JSON.parse(localStorage.getItem(storage())!).all.map((tab: { session: string }) => tab.session)).toEqual(
        input.remaining ? ["c"] : [],
      )
    })

    test.each([
      ...(
        [
          "promote",
          "select",
          "close",
          "removeProject",
          "project.deleted",
          "navigate",
          "history",
          "new",
          "move",
          "report",
          "setSelection",
          "switchServer",
        ] as const
      ).map((action) => ({ action, switched: false })),
      { action: "promote" as const, switched: true },
      { action: "setSelection" as const, switched: true },
    ])("actions after provider disposal cannot navigate or write state: %j", async (input) => {
      const app = await mount(sessionTabHref(directory, "a"))
      const a = app.current()
      await app.go(sessionTabHref(directory, "b"))
      await app.select(a.view.id)
      const source = app.layout.tabs(`${base64Encode(directory)}/draft-a`)
      source.setAll(["file://unsent.ts"])
      source.setActive("file://unsent.ts")
      const key = storage()
      app.unmount()
      await app.go("/")
      if (input.switched) {
        config.key = crypto.randomUUID()
        localStorage.setItem(storage(), JSON.stringify({ all: [] }))
      }
      const snapshot = () =>
        JSON.stringify({
          all: app.tabs.all(),
          hot: app.tabs.hot(),
          locations: app.tabs.all().map((tab) => app.tabs.location(tab.id)),
          busy: app.tabs.all().map((tab) => app.tabs.busy(tab)),
          files,
          previous: localStorage.getItem(key),
          current: localStorage.getItem(storage()),
        })
      const before = snapshot()
      const persistence = { setItem: localStorage.setItem, removeItem: localStorage.removeItem }
      const set = mock(persistence.setItem)
      const remove = mock(persistence.removeItem)
      // Happy DOM's Storage proxy ignores assignments; define the write spies explicitly.
      Object.defineProperties(localStorage, {
        setItem: { configurable: true, value: set },
        removeItem: { configurable: true, value: remove },
      })
      const push = spyOn(window.history, "pushState")
      const replace = spyOn(window.history, "replaceState")
      const go = spyOn(window.history, "go").mockImplementation(() => undefined)
      cleanup.push(() => {
        Object.defineProperties(localStorage, {
          setItem: { configurable: true, value: persistence.setItem },
          removeItem: { configurable: true, value: persistence.removeItem },
        })
        ;[push, replace, go].forEach((spy) => spy.mockRestore())
      })
      writes.length = 0
      const actions = {
        promote: () => a.view.promote(href("late")),
        select: () => app.tabs.select(a.view.id),
        close: () => app.tabs.close(a.view.id),
        removeProject: () => app.tabs.removeProject([directory]),
        "project.deleted": () =>
          event.emit("global", {
            type: "project.deleted",
            properties: { id: "project", worktree: directory, sandboxes: [], time: { created: 1, updated: 1 } },
          }),
        navigate: () => app.tabs.navigate(a.view.id, href("late")),
        history: () => app.tabs.navigate(a.view.id, -1),
        new: () => app.tabs.new(directory),
        move: () => app.tabs.move(a.view.id, 1),
        report: () => app.tabs.report(a.view.id, "Late title", true),
        setSelection: () => app.tabs.setSelection(a.view.id, selection),
        switchServer: () => app.tabs.switchServer("late-server" as ServerConnection.Key),
      }
      actions[input.action]()
      await flush()
      expect(outer.pathname + outer.search + outer.hash).toBe("/")
      expect(window.location.pathname + window.location.search + window.location.hash).toBe("/")
      expect([set, remove, push, replace, go].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0])
      expect(writes).toEqual([])
      expect(switches).toEqual([])
      expect(snapshot()).toBe(before)
      expect(records.every((record) => record.disposed === 1)).toBe(true)
    })

    test.each(["/", `${href("a")}?mode=diff#message`])(
      "switchServer waits for the outer home route: %s",
      async (url) => {
        const app = await mount(url)
        const previous = config.key
        const next = crypto.randomUUID() as ServerConnection.Key
        app.tabs.switchServer(next)
        if (app.location.pathname !== "/") {
          expect(switches).toEqual([])
          expect(config.key).toBe(previous)
        }
        await flush()
        expect(switches).toEqual([{ key: next, href: "/" }])
        expect(app.location.pathname + app.location.search + app.location.hash).toBe("/")
        expect(window.location.pathname + window.location.search + window.location.hash).toBe("/")
        expect(config.key).toBe(next)
      },
    )

    test("SDK events update background metadata, close deleted or archived tabs, and unsubscribe on disposal", async () => {
      const app = await mount()
      const a = app.current()
      const tab = app.tabs.all()[0]
      await app.go(href("b"))
      const b = app.current()
      event.emit(directory, { type: "session.status", properties: { sessionID: "a", status: { type: "busy" } } })
      expect(app.tabs.busy(tab)).toBe(true)
      event.emit(directory, { type: "session.status", properties: { sessionID: "a", status: { type: "idle" } } })
      expect(app.tabs.busy(tab)).toBe(false)
      const info = {
        id: "a",
        slug: "session-a",
        projectID: "project",
        directory,
        title: "Updated A",
        version: "1",
        time: { created: 0, updated: 1 },
      }
      event.emit(directory, { type: "session.updated", properties: { info } })
      expect(app.tabs.title(tab)).toBe("Updated A")
      expect(app.current()).toBe(b)
      event.emit(directory, {
        type: "session.updated",
        properties: { info: { ...info, time: { ...info.time, archived: 2 } } },
      })
      await flush()
      expect(a.disposed).toBe(1)
      expect(app.current()).toBe(b)
      event.emit(directory, { type: "session.deleted", properties: { info: { ...info, id: "b" } } })
      await flush()
      expect(app.tabs.all()).toEqual([])
      expect(app.location.pathname).toBe("/")
      // Reopening the archived root requires an unarchive event first.
      event.emit(directory, { type: "session.updated", properties: { info } })
      await app.go(href("a"))
      app.dispose()
      const persisted = localStorage.getItem(storage())
      event.emit(directory, { type: "session.updated", properties: { info } })
      event.emit(directory, { type: "session.status", properties: { sessionID: "a", status: { type: "busy" } } })
      expect(app.tabs.title(app.tabs.all()[0])).toBe("a")
      expect(app.tabs.busy(app.tabs.all()[0])).toBe(false)
      expect(localStorage.getItem(storage())).toBe(persisted)
    })

    test("unknown or closed tab actions are no-ops and a missing workspace returns home", async () => {
      const app = await mount()
      const a = app.current()
      app.tabs.close(a.view.id)
      await flush()
      const saved = localStorage.getItem(storage())
      const original = localStorage.setItem
      const set = mock(original)
      Object.defineProperty(localStorage, "setItem", { configurable: true, value: set })
      cleanup.push(() => Object.defineProperty(localStorage, "setItem", { configurable: true, value: original }))
      app.tabs.setSelection(a.view.id, selection)
      app.tabs.setSelection("missing", selection)
      expect(app.tabs.selection(a.view.id)).toBeUndefined()
      expect(app.tabs.selection("missing")).toBeUndefined()
      expect(localStorage.getItem(storage())).toBe(saved)
      expect(set).not.toHaveBeenCalled()
      app.tabs.select(a.view.id)
      app.tabs.move(a.view.id, 0)
      app.tabs.report(a.view.id, "late", true)
      app.tabs.promote(a.view.id, href("late"))
      app.tabs.navigate(a.view.id, href("late"))
      app.tabs.close("missing")
      config.projects = []
      app.tabs.new()
      await flush()
      expect(app.tabs.all()).toEqual([])
      expect(app.location.pathname).toBe("/")
      expect(records).toHaveLength(1)
      expect(a.disposed).toBe(1)
    })

    test("restores and repairs corrupt persisted tabs without mounting cold views or persisting prompt text", async () => {
      const app = await mount(
        `${href("a")}?prompt=one-shot#message`,
        JSON.stringify({
          all: [
            null,
            { id: "invalid id", href: href("invalid") },
            { id: "external", href: "https://example.com/" },
            { id: "kept-a", href: `${href("a")}?prompt=old`, directory: "/forged", title: "Saved" },
            { id: "duplicate", href: href("a") },
            { id: "kept-a", href: href("b") },
            { id: "cold-b", href: href("b") },
          ],
        }),
      )
      expect(app.tabs.all().map((tab) => tab.id)).toEqual(["kept-a", "cold-b"])
      expect(app.tabs.active()).toBe("kept-a")
      expect(app.tabs.hot()).toEqual(["kept-a"])
      expect(records).toHaveLength(1)
      expect(app.current().search.prompt).toBe("one-shot")
      expect(app.tabs.all()[0]).toMatchObject({ directory, title: "Saved", href: `${href("a")}#message` })
      expect(localStorage.getItem(storage())).not.toContain("prompt")
      expect(localStorage.getItem(storage())).not.toContain("one-shot")
      await app.select("cold-b")
      expect(records).toHaveLength(2)
      expect(app.tabs.active()).toBe("cold-b")
      app.dispose()
      const restored = await mount(href("b"))
      expect(restored.tabs.all().map((tab) => tab.id)).toEqual(["kept-a", "cold-b"])
      expect(restored.tabs.hot()).toEqual(["cold-b"])
    })

    test.each(["{broken", "null", '{"all":42}'])("recovers from invalid persisted data: %s", async (raw) => {
      const app = await mount(href("a"), raw)
      expect(app.tabs.all()).toHaveLength(1)
      expect(app.current().params.id).toBe("a")
      expect(JSON.parse(localStorage.getItem(storage())!).all).toHaveLength(1)
    })

    test("one malformed persisted URL cannot prevent valid tabs from loading", async () => {
      const app = await mount(
        href("a"),
        JSON.stringify({
          all: [
            { id: "corrupt", href: "/\\[" },
            { id: "valid", href: href("a") },
          ],
        }),
      )
      expect(app.tabs.all().map((tab) => tab.id)).toEqual(["valid"])
      expect(app.current().params.id).toBe("a")
    })

    test("keeps persistence isolated by server and bypasses tabs entirely on desktop", async () => {
      const first = await mount()
      first.tabs.report(first.tabs.active()!, "Server A", true)
      first.dispose()
      config.key = crypto.randomUUID()
      const second = await mount(href("b"))
      expect(second.tabs.all().map((tab) => tab.session)).toEqual(["b"])
      expect(second.tabs.title(second.tabs.all()[0])).toBe("b")
      second.dispose()
      config.platform = "desktop"
      const desktop = await mount(href("c"))
      expect(desktop.tabs).toBeUndefined()
      expect(desktop.host.querySelector("[data-session-view]")).toBeNull()
      expect(desktop.host.querySelector("[data-fallback]")).not.toBeNull()
    })
  })
}
