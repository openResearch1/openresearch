import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import {
  createComponent,
  createContext,
  createMemo,
  createRoot,
  getOwner,
  onCleanup,
  runWithOwner,
  useContext,
} from "solid-js"
import { createStore } from "solid-js/store"
import type { Event } from "@opencode-ai/sdk/v2/client"

type Terminal = ReturnType<typeof import("./terminal").useTerminal>
type File = ReturnType<typeof import("./file").useFile>
type Events = { [K in Event["type"]]: Extract<Event, { type: K }> }

// Isolate module mocks and use Solid's reactive browser runtime, not its SSR stubs.
if (!process.env.OPENCODE_TEST_RETAINED_PROVIDERS) {
  test("retained provider browser regressions", async () => {
    const child = Bun.spawn([process.execPath, "--conditions=browser", "test", import.meta.path], {
      cwd: import.meta.dir + "/../..",
      env: { ...process.env, OPENCODE_TEST_RETAINED_PROVIDERS: "1" },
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

if (process.env.OPENCODE_TEST_RETAINED_PROVIDERS) {
  const marker = createContext("shell")
  const cleanup: VoidFunction[] = []
  const initializers = new Map<string, () => unknown>()
  const requests: { directory: string; revision: number; owner: string }[] = []
  const opened: string[] = []
  const tabs: (() => string)[] = []
  const remove = mock(async () => ({}))
  const [server, setServer] = createStore({ revision: 0 })
  const global = {
    event: createGlobalEmitter<Record<string, Event>>(),
    createClient(opts: { directory: string }) {
      const revision = server.revision
      const owner = useContext(marker)
      return {
        pty: {
          create: async () => {
            requests.push({ directory: opts.directory, revision, owner })
            return { data: { id: crypto.randomUUID(), title: "Terminal 1" } }
          },
          update: async () => ({}),
          remove,
        },
        file: {
          read: async () => ({ data: { type: "text", content: "content" } }),
          list: async () => ({ data: [] }),
        },
      }
    },
  }
  let current: {
    params: { dir: string; id?: string }
    search: { draft?: string }
    state: { active: boolean }
    sdk: {
      directory: string
      client: ReturnType<typeof global.createClient>
      event: ReturnType<typeof createGlobalEmitter<Events>>
    }
  }
  let terminal: typeof import("./terminal")

  beforeAll(async () => {
    mock.module("@solidjs/router", () => ({
      useParams: () => current.params,
      useSearchParams: () => [current.search],
    }))
    mock.module("@opencode-ai/ui/context", () => ({
      createSimpleContext: (input: { name: string; init: () => unknown }) => {
        initializers.set(input.name, input.init)
        return { use: () => undefined, provider: () => undefined }
      },
    }))
    mock.module("@opencode-ai/ui/toast", () => ({ showToast: () => undefined }))
    mock.module("./sdk", () => ({ useSDK: () => current.sdk }))
    mock.module("./global-sdk", () => ({ useGlobalSDK: () => global }))
    mock.module("./platform", () => ({ usePlatform: () => ({ platform: "web" }) }))
    mock.module("./sync", () => ({ useSync: () => ({}) }))
    mock.module("./language", () => ({ useLanguage: () => ({ t: (key: string) => key }) }))
    mock.module("./layout", () => ({
      useLayout: () => ({
        view: (key: string) => ({ terminal: { open: () => opened.push(key) } }),
        tabs: (key: () => string) => {
          tabs.push(key)
          return { all: () => [] }
        },
      }),
    }))
    const session = await import("./session-view")
    mock.module("./session-view", () => ({
      ...session,
      useSessionActive: () => {
        const state = current.state
        return () => state.active
      },
    }))
    terminal = await import("./terminal")
    await import("./file")
  })

  beforeEach(() => {
    requests.length = 0
    opened.length = 0
    tabs.length = 0
    remove.mockClear()
    setServer("revision", 0)
  })

  afterEach(() => {
    cleanup
      .splice(0)
      .reverse()
      .forEach((dispose) => dispose())
    global.event.clear()
  })

  function shell(pooled = true) {
    return createRoot((dispose) => {
      cleanup.push(dispose)
      const result = { owner: getOwner(), dispose }
      if (!pooled) return result
      createComponent(terminal.WorkspaceTerminalProvider, {
        get children() {
          result.owner = getOwner()
          return undefined
        },
      })
      return result
    })
  }

  function mount(
    root: ReturnType<typeof shell>,
    directory: string,
    opts: { id?: string; draft?: string; active?: boolean; file?: boolean } = {},
  ) {
    return runWithOwner(root.owner, () =>
      createRoot((dispose) => {
        cleanup.push(dispose)
        const [state, setState] = createStore({ active: opts.active ?? true })
        const [params, setParams] = createStore({ dir: btoa(directory), id: opts.id })
        const [search, setSearch] = createStore({ draft: opts.draft })
        const client = createMemo(() => global.createClient({ directory }))
        const event = createGlobalEmitter<Events>()
        onCleanup(global.event.on(directory, (data) => event.emit(data.type, data)))
        current = {
          params,
          search,
          state,
          sdk: {
            directory,
            get client() {
              return client()
            },
            event,
          },
        }
        const value = { terminal: undefined as Terminal | undefined, file: undefined as File | undefined }
        createComponent(marker.Provider, {
          value: "view",
          get children() {
            value.terminal = initializers.get("Terminal")!() as Terminal
            if (opts.file) value.file = initializers.get("File")!() as File
            return undefined
          },
        })
        return { ...value, dispose, setState, setParams, setSearch }
      }),
    )!
  }

  function created(directory: string, id = crypto.randomUUID()) {
    global.event.emit(directory, {
      type: "pty.created",
      properties: {
        info: {
          id,
          title: "SSH server 1",
          type: "remote",
          remote_server_id: "server",
          command: "ssh",
          args: [],
          cwd: directory,
          status: "running",
          pid: 1,
        },
      },
    })
    return id
  }

  describe("workspace terminal pool", () => {
    test("shares terminal state and opens only the foreground view, including drafts", () => {
      const root = shell()
      const directory = crypto.randomUUID()
      const first = mount(root, directory, { id: "one", active: false })
      const second = mount(root, directory, { draft: "two" })
      const id = created(directory)
      expect(first.terminal!.all()).toBe(second.terminal!.all())
      expect(first.terminal!.all().map((pty) => pty.id)).toEqual([id])
      expect(opened).toEqual([`${btoa(directory)}/draft-two`])
      created(directory, id)
      expect(second.terminal!.all()).toHaveLength(1)
      first.setState("active", true)
      second.setState("active", false)
      created(directory)
      expect(opened.at(-1)).toBe(`${btoa(directory)}/one`)
    })

    test("retains buffers and events after the originating SDK is disposed, with a current shell-owned client", async () => {
      const root = shell()
      const directory = crypto.randomUUID()
      const first = mount(root, directory)
      const id = created(directory)
      first.terminal!.update({ id, buffer: "retained", cursor: 4, scrollY: 2 })
      first.dispose()
      const background = created(directory)
      expect(opened).toHaveLength(1)
      setServer("revision", 1)
      const second = mount(root, directory, { id: "two" })
      expect(second.terminal!.all()[0]).toMatchObject({ id, buffer: "retained", cursor: 4, scrollY: 2 })
      expect(second.terminal!.all()[1].id).toBe(background)
      second.terminal!.new()
      await Promise.resolve()
      expect(requests).toEqual([{ directory, revision: 1, owner: "shell" }])
      global.event.emit(directory, { type: "pty.exited", properties: { id, exitCode: 0 } })
      expect(second.terminal!.all().some((pty) => pty.id === id)).toBe(false)
      expect(remove).not.toHaveBeenCalled()
    })

    test("keeps SDK directories fixed and separates shell pools", async () => {
      const first = shell()
      const directory = crypto.randomUUID()
      const left = mount(first, directory)
      const right = mount(first, `${directory}/other`)
      const isolated = mount(shell(), directory)
      left.terminal!.new()
      right.terminal!.new()
      await Promise.resolve()
      expect(requests.map((request) => request.directory)).toEqual([directory, `${directory}/other`])
      expect(left.terminal!.all()).toHaveLength(1)
      expect(right.terminal!.all()).toHaveLength(1)
      expect(isolated.terminal!.all()).toHaveLength(0)
    })

    test("evicts only unreferenced workspaces and never deletes PTYs on eviction or shell disposal", () => {
      const root = shell()
      const directory = crypto.randomUUID()
      const views = Array.from({ length: 21 }, (_, index) => mount(root, `${directory}/${index}`))
      const id = created(`${directory}/0`)
      expect(views[0].terminal!.all()).toHaveLength(1)
      const retained = views[0].terminal!.all()
      views[0].setParams("id", "promoted")
      expect(views[0].terminal!.all()).toBe(retained)
      views[0].dispose()
      global.event.emit(`${directory}/0`, { type: "pty.exited", properties: { id, exitCode: 0 } })
      const next = mount(root, `${directory}/0`)
      expect(next.terminal!.all()).not.toBe(retained)
      expect(next.terminal!.all()[0].id).toBe(id)
      root.dispose()
      global.event.emit(`${directory}/0`, { type: "pty.exited", properties: { id, exitCode: 0 } })
      expect(next.terminal!.all()[0].id).toBe(id)
      expect(remove).not.toHaveBeenCalled()
    })

    test("preserves standalone provider behavior without a pool", () => {
      const root = shell(false)
      const directory = crypto.randomUUID()
      const first = mount(root, directory)
      const second = mount(root, directory)
      const id = created(directory)
      expect(first.terminal!.all()).not.toBe(second.terminal!.all())
      expect(first.terminal!.active()).toBe(id)
      expect(second.terminal!.active()).toBe(id)
      first.dispose()
      global.event.emit(directory, { type: "pty.exited", properties: { id, exitCode: 0 } })
      expect(first.terminal!.all()).toHaveLength(1)
      expect(second.terminal!.all()).toHaveLength(0)
      expect(remove).not.toHaveBeenCalled()
    })

    test("clears shared workspace state without deleting backend PTYs", () => {
      const root = shell()
      const directory = crypto.randomUUID()
      const first = mount(root, directory)
      const second = mount(root, directory)
      created(directory)
      terminal.clearWorkspaceTerminals(btoa(directory))
      expect(first.terminal!.all()).toEqual([])
      expect(second.terminal!.all()).toEqual([])
      expect(second.terminal!.active()).toBeUndefined()
      expect(remove).not.toHaveBeenCalled()
    })
  })

  describe("retained file providers", () => {
    test("mounting or disposing another provider cannot reset a provider's content LRU", async () => {
      const root = shell()
      const directory = crypto.randomUUID()
      const first = mount(root, directory, { file: true })
      await Promise.all(Array.from({ length: 40 }, (_, index) => first.file!.load(`file-${index}`)))
      const second = mount(root, directory, { file: true })
      await second.file!.load("file-0")
      await first.file!.load("file-40")
      expect(first.file!.get("file-0")?.loaded).toBe(false)
      expect(second.file!.get("file-0")?.loaded).toBe(true)
      second.dispose()
      await first.file!.load("file-41")
      expect(first.file!.get("file-1")?.loaded).toBe(false)
    })

    test("uses draft storage identities for tabs, selections, and scroll without changing backend IDs", () => {
      const root = shell()
      const directory = crypto.randomUUID()
      const first = mount(root, directory, { draft: "one", file: true })
      const second = mount(root, directory, { draft: "two", file: true })
      first.file!.setScrollTop("file.ts", 100)
      first.file!.setSelectedLines("file.ts", { start: 2, end: 3 })
      second.file!.setScrollTop("file.ts", 200)
      expect(second.file!.selectedLines("file.ts")).toBeUndefined()
      first.dispose()
      const restored = mount(root, directory, { draft: "one", file: true })
      expect(restored.file!.scrollTop("file.ts")).toBe(100)
      expect(restored.file!.selectedLines("file.ts")).toEqual({ start: 2, end: 3 })
      expect(tabs.map((key) => key())).toEqual([
        `${btoa(directory)}/draft-one`,
        `${btoa(directory)}/draft-two`,
        `${btoa(directory)}/draft-one`,
      ])
      expect(current.params.id).toBeUndefined()
      restored.setParams("id", "session")
      expect(tabs.at(-1)!()).toBe(`${btoa(directory)}/session`)
      expect(restored.file!.scrollTop("file.ts")).toBeUndefined()
      expect(current.params.id).toBe("session")
    })
  })
}
