import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createComponent, createContext, createRoot, useContext } from "solid-js"
import { createStore } from "solid-js/store"
import { isServer } from "solid-js/web"
import type { Prompt } from "@/context/prompt"
import type { SessionView } from "@/context/session-view"
import { Worktree } from "@/utils/worktree"

// Isolate module stubs and use the same reactive runtime as the UI.
if (isServer) {
  test("prompt keepalive browser regressions", async () => {
    const child = Bun.spawn([process.execPath, "--conditions=browser", "test", import.meta.path], {
      cwd: new URL("../../..", import.meta.url).pathname,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, output] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(code, output).toBe(0)
  })
} else {
  let usePrompt: typeof import("@/context/prompt").usePrompt
  let useComments: typeof import("@/context/comments").useComments
  let createPromptSubmit: typeof import("./submit").createPromptSubmit
  let createPromptAttachments: typeof import("./attachments").createPromptAttachments
  let useSessionScope: typeof import("@/context/session-view").useSessionScope

  const contexts = new Map<string, { init: () => unknown; value?: unknown }>()
  const owner = createContext(false)
  const [route, setRoute] = createStore({ dir: "", id: undefined as string | undefined, draft: "a" })
  const [state, setState] = createStore({ active: true, variant: "high", agent: "agent-a", fast: true })
  const created = { current: Promise.resolve({ data: { id: "session-a" } }) }
  const sent = { current: Promise.resolve({ data: undefined }) }
  const requests: unknown[] = []
  const promotions: string[] = []
  const navigations: string[] = []
  const handoffs: unknown[] = []
  const frames: FrameRequestCallback[] = []
  let view: SessionView | undefined
  let activity = () => state.active
  let directory: string

  beforeAll(async () => {
    mock.module("@solidjs/router", () => ({
      useParams: () => route,
      useSearchParams: () => [route, setRoute],
      useNavigate: () => (href: string) => navigations.push(href),
    }))
    mock.module("@opencode-ai/ui/context", () => ({
      createSimpleContext: (input: { name: string; init: () => unknown }) => {
        contexts.set(input.name, { init: input.init })
        return { use: () => contexts.get(input.name)!.value, provider: () => undefined }
      },
    }))
    mock.module("@/context/platform", () => ({
      usePlatform: () => {
        expect(useContext(owner)).toBe(true)
        return { platform: "web" }
      },
    }))
    mock.module("@opencode-ai/ui/toast", () => ({ showToast: () => undefined }))
    mock.module("@/context/language", () => ({ useLanguage: () => ({ t: (key: string) => key }) }))

    const session = await import("@/context/session-view")
    useSessionScope = session.useSessionScope
    mock.module("@/context/session-view", () => ({
      useSessionScope,
      useSessionActive: () => activity,
      useSessionView: () => view,
    }))

    usePrompt = (await import("@/context/prompt")).usePrompt
    useComments = (await import("@/context/comments")).useComments

    const send = (input: unknown) => {
      requests.push(input)
      return sent.current
    }
    const client = {
      worktree: { create: async () => ({ data: { directory: `${directory}/worktree` } }) },
      session: {
        create: () => created.current,
        promptAsync: send,
        shell: send,
        remoteTask: send,
        command: send,
      },
    }
    mock.module("@/context/sdk", () => ({
      useSDK: () => ({ directory, client, createClient: () => client }),
    }))
    mock.module("@/context/local", () => ({
      useLocal: () => ({
        model: {
          current: () => ({ id: "model", provider: { id: "provider" } }),
          variant: { current: () => state.variant },
          fast: { available: () => true, enabled: () => state.fast },
        },
        agent: { current: () => ({ name: state.agent }) },
      }),
    }))
    mock.module("@/context/sync", () => ({
      useSync: () => ({
        data: { command: [{ name: "review" }] },
        session: { optimistic: { add: () => undefined, remove: () => undefined } },
        set: () => undefined,
      }),
    }))
    mock.module("@/context/global-sync", () => ({
      useGlobalSync: () => ({ child: () => [{}, () => undefined] }),
    }))
    mock.module("@/context/permission", () => ({
      usePermission: () => ({ enableAutoAccept: () => undefined }),
    }))
    mock.module("@/context/layout", () => ({
      useLayout: () => ({ handoff: { setTabs: (...args: unknown[]) => handoffs.push(args) } }),
    }))

    createPromptSubmit = (await import("./submit")).createPromptSubmit
    createPromptAttachments = (await import("./attachments")).createPromptAttachments
  })

  beforeEach(() => {
    directory = `/repo/${crypto.randomUUID()}`
    setRoute({ dir: btoa(directory), id: undefined, draft: "a" })
    setState({ active: true, variant: "high", agent: "agent-a", fast: true })
    activity = () => state.active
    created.current = Promise.resolve({ data: { id: "session-a" } })
    sent.current = Promise.resolve({ data: undefined })
    requests.length = 0
    promotions.length = 0
    navigations.length = 0
    handoffs.length = 0
    frames.length = 0
    view = {
      id: "tab-a",
      active: () => state.active,
      promote: (href) => {
        promotions.push(href)
        const [, dir, , id] = href.split("/")
        setRoute({ dir, id })
      },
    }
  })

  function text(content: string): Prompt {
    return [{ type: "text", content, start: 0, end: content.length }]
  }

  function setup() {
    return createRoot((dispose) => {
      createComponent(owner.Provider, {
        value: true,
        get children() {
          for (const name of ["Prompt", "Comments"]) {
            const context = contexts.get(name)!
            context.value = context.init()
          }
          return undefined
        },
      })
      return { dispose, prompt: usePrompt(), comments: useComments(), scope: useSessionScope() }
    })
  }

  function submit(opts: Partial<Parameters<typeof createPromptSubmit>[0]> = {}) {
    return createPromptSubmit({
      info: () => (route.id ? { id: route.id } : undefined),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      ...opts,
    })
  }

  async function flush() {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  describe("prompt keepalive storage", () => {
    test("isolates draft prompts and comments and reserves backend IDs for real sessions", () => {
      const ctx = setup()
      try {
        expect(ctx.scope()).toBe("draft-a")
        ctx.prompt.set(text("draft A"), 3)
        ctx.comments.add({ file: "a.ts", comment: "comment A", selection: { start: 1, end: 2 } })
        setRoute("draft", "b")
        expect(ctx.scope()).toBe("draft-b")
        expect(ctx.prompt.dirty()).toBe(false)
        expect(ctx.comments.all()).toEqual([])
        ctx.prompt.set(text("draft B"))
        setRoute("draft", "a")
        expect(ctx.prompt.current()).toEqual(text("draft A"))
        expect(ctx.prompt.cursor()).toBe(3)
        expect(ctx.comments.all()[0]?.comment).toBe("comment A")
        setRoute("id", "session-a")
        expect(ctx.scope()).toBe("session-a")
        expect(ctx.prompt.dirty()).toBe(false)
        expect(ctx.comments.all()).toEqual([])
      } finally {
        ctx.dispose()
      }
    })

    test("captured storage still reads and writes its original scope after disposal", () => {
      const ctx = setup()
      const draft = ctx.prompt.capture()
      const comments = ctx.comments.capture()
      ctx.dispose()
      draft.set(text("restored"))
      comments.add({ file: "a.ts", comment: "restored", selection: { start: 1, end: 1 } })
      expect(draft.current()).toEqual(text("restored"))
      const next = setup()
      try {
        expect(next.prompt.current()).toEqual(text("restored"))
        expect(next.comments.all()[0]?.comment).toBe("restored")
      } finally {
        next.dispose()
      }
    })
  })

  describe("prompt keepalive submission", () => {
    test("active creation promotes through the view and only legacy callers navigate", async () => {
      const ctx = setup()
      try {
        ctx.prompt.set(text("original"))
        await submit().handleSubmit(new Event("submit"))
        expect(promotions).toHaveLength(1)
        expect(navigations).toEqual([])
        // The retained tab owns draft handoff; legacy layout handoff is not shared across views.
        expect(handoffs).toHaveLength(0)
        setRoute({ id: undefined, draft: "b" })
        view = undefined
        ctx.prompt.set(text("legacy"))
        await submit().handleSubmit(new Event("submit"))
        expect(navigations).toHaveLength(1)
        expect(promotions).toHaveLength(1)
      } finally {
        ctx.dispose()
      }
    })

    for (const mode of ["normal", "shell", "ssh", "remote-task", "command"] as const) {
      test(`${mode} restores into its promoted session without stealing the URL or changing another draft`, async () => {
        const ctx = setup()
        const creation = Promise.withResolvers<{ data: { id: string } }>()
        const failure = Promise.withResolvers<{ data: undefined }>()
        created.current = creation.promise
        sent.current = failure.promise
        const value = mode === "command" ? "/review original" : "original"
        ctx.prompt.set(text(value))
        ctx.prompt.context.add({ type: "file", path: "a.ts", comment: "original comment", commentID: "comment-a" })
        ctx.comments.add({ file: "a.ts", comment: "original comment", selection: { start: 1, end: 1 } })
        const draft = ctx.prompt.capture()
        const comments = ctx.comments.capture()
        const notified = mock(() => undefined)
        try {
          const pending = submit({
            mode: () => (mode === "command" ? "normal" : mode),
            remoteServerId: () => "server-a",
            remoteTaskAvailable: () => true,
            agent: () => state.agent,
            onSubmit: notified,
          }).handleSubmit(new Event("submit"))
          setState({ active: false, variant: "low", agent: "agent-b", fast: false })
          expect(ctx.scope()).toBe("draft-a")
          creation.resolve({ data: { id: "session-a" } })
          await pending
          await flush()
          expect(promotions).toHaveLength(1)
          expect(promotions[0]).toEndWith("/session/session-a")
          expect(navigations).toEqual([])
          expect(handoffs).toEqual([])
          expect(notified).not.toHaveBeenCalled()
          expect(requests).toHaveLength(1)
          expect(requests[0]).toMatchObject({ sessionID: "session-a", agent: "agent-a" })
          if (mode === "normal" || mode === "command") {
            expect(requests[0]).toMatchObject({ variant: "high", serviceTier: "priority" })
          }
          expect(draft.dirty()).toBe(false)
          expect(comments.all()).toEqual([])
          setRoute({ id: undefined, draft: "b" })
          ctx.prompt.set(text("draft B"))
          ctx.comments.add({ file: "b.ts", comment: "comment B", selection: { start: 2, end: 2 } })
          failure.reject(new Error("send failed"))
          await flush()
          expect(draft.dirty()).toBe(false)
          expect(comments.all()).toEqual([])
          expect(ctx.prompt.current()).toEqual(text("draft B"))
          expect(ctx.comments.all()[0]?.comment).toBe("comment B")
          setRoute("id", "session-a")
          expect(ctx.prompt.current()).toEqual(text(value))
          expect(ctx.prompt.context.items()[0]?.comment).toBe("original comment")
          expect(ctx.comments.all()[0]?.comment).toBe("original comment")
        } finally {
          ctx.dispose()
        }
      })
    }

    for (const replacement of ["before", "after"] as const) {
      test(`restores to a new worktree when the original provider is disposed and the replacement mounts ${replacement} failure`, async () => {
        const ctx = setup()
        const creation = Promise.withResolvers<{ data: { id: string } }>()
        const failure = Promise.withResolvers<{ data: undefined }>()
        created.current = creation.promise
        sent.current = failure.promise
        ctx.prompt.set(text("original"))
        ctx.prompt.context.add({ type: "file", path: "a.ts", comment: "original comment", commentID: "comment-a" })
        ctx.prompt.context.add({ type: "file", path: "b.ts" })
        ctx.comments.add({ file: "a.ts", comment: "original comment", selection: { start: 1, end: 1 } })
        const pending = submit({ newSessionWorktree: () => "create" }).handleSubmit(new Event("submit"))
        ctx.dispose()
        setState("active", false)
        creation.resolve({ data: { id: "session-a" } })
        await pending
        expect(route.dir).toBe(btoa(`${directory}/worktree`))
        expect(requests).toHaveLength(0)
        Worktree.ready(`${directory}/worktree`)
        await flush()
        expect(requests).toHaveLength(1)
        const mounted = replacement === "before" ? setup() : undefined
        failure.reject(new Error("send failed"))
        await flush()
        const next = mounted ?? setup()
        try {
          expect(next.prompt.current()).toEqual(text("original"))
          expect(next.prompt.context.items().map((item) => item.path)).toEqual(["a.ts", "b.ts"])
          expect(next.comments.all()[0]?.comment).toBe("original comment")
          expect(navigations).toEqual([])
          expect(handoffs).toEqual([])
          setRoute({ dir: btoa(directory), id: undefined })
          expect(next.prompt.dirty()).toBe(false)
          expect(next.comments.all()).toEqual([])
        } finally {
          next.dispose()
        }
      })
    }

    test("a failed first send is visible in the active promoted session", async () => {
      const ctx = setup()
      const failure = Promise.withResolvers<{ data: undefined }>()
      sent.current = failure.promise
      ctx.prompt.set(text("original"))
      try {
        await submit().handleSubmit(new Event("submit"))
        expect(route.id).toBe("session-a")
        expect(ctx.prompt.dirty()).toBe(false)
        failure.reject(new Error("send failed"))
        await flush()
        expect(ctx.prompt.current()).toEqual(text("original"))
      } finally {
        ctx.dispose()
      }
    })

    test("rechecks activity when a delayed failure-restoration focus runs", async () => {
      const ctx = setup()
      const editor = document.createElement("div")
      const other = document.createElement("input")
      const frame = globalThis.requestAnimationFrame
      globalThis.requestAnimationFrame = (callback) => frames.push(callback)
      document.body.append(editor, other)
      editor.contentEditable = "true"
      const failure = Promise.withResolvers<{ data: undefined }>()
      sent.current = failure.promise
      setRoute("id", "session-a")
      ctx.prompt.set(text("original"))
      try {
        await submit({ editor: () => editor }).handleSubmit(new Event("submit"))
        failure.reject(new Error("send failed"))
        await flush()
        expect(frames).toHaveLength(1)
        setState("active", false)
        other.focus()
        frames.forEach((callback) => callback(0))
        expect(document.activeElement).toBe(other)
        expect(ctx.prompt.current()).toEqual(text("original"))
      } finally {
        globalThis.requestAnimationFrame = frame
        editor.remove()
        other.remove()
        ctx.dispose()
      }
    })
  })

  describe("prompt keepalive attachments", () => {
    test("file reads attach to their original draft after promotion without changing focus", async () => {
      const ctx = setup()
      const draft = ctx.prompt.capture()
      const focus = mock(() => undefined)
      const input = createRoot((dispose) => ({
        dispose,
        attachments: createPromptAttachments({
          editor: () => undefined,
          isFocused: () => true,
          isDialogActive: () => false,
          setDraggingType: () => undefined,
          focusEditor: focus,
          addPart: () => false,
        }),
      }))
      try {
        const data = new DataTransfer()
        data.items.add(new File(["image A"], "a.png", { type: "image/png" }))
        data.items.add(new File(["image B"], "b.png", { type: "image/png" }))
        const event = new ClipboardEvent("paste", { cancelable: true })
        Object.defineProperty(event, "clipboardData", { value: data })
        const pending = input.attachments.handlePaste(event)
        setRoute("id", "session-a")
        setState("active", false)
        ctx.prompt.set(text("session draft"))
        await pending
        await flush()
        expect(
          draft
            .current()
            .flatMap((part) => (part.type === "image" ? part.filename : []))
            .sort(),
        ).toEqual(["a.png", "b.png"])
        expect(ctx.prompt.current()).toEqual(text("session draft"))
        expect(focus).not.toHaveBeenCalled()
      } finally {
        input.dispose()
        ctx.dispose()
      }
    })

    test("only the active prompt handles document drop and drag events", async () => {
      const ctx = setup()
      const parts: unknown[][] = [[], []]
      const overlays: unknown[][] = [[], []]
      const focus = [mock(() => undefined), mock(() => undefined)]
      const disposals = [true, false].map((enabled, index) => {
        activity = () => enabled
        return createRoot((dispose) => {
          createPromptAttachments({
            editor: () => undefined,
            isFocused: () => false,
            isDialogActive: () => false,
            setDraggingType: (value) => overlays[index].push(value),
            focusEditor: focus[index],
            addPart: (value) => {
              parts[index].push(value)
              return true
            },
          })
          return dispose
        })
      })
      try {
        await flush()
        const data = new DataTransfer()
        data.setData("text/plain", "file:a.ts")
        for (const type of ["dragover", "drop"]) {
          const event = new DragEvent(type, { cancelable: true })
          Object.defineProperty(event, "dataTransfer", { value: data })
          document.dispatchEvent(event)
        }
        expect(parts[0]).toEqual([{ type: "file", path: "a.ts", content: "@a.ts", start: 0, end: 0 }])
        expect(parts[1]).toEqual([])
        expect(overlays[0]).toContain("@mention")
        expect(overlays[1]).not.toContain("@mention")
        expect(focus[0]).toHaveBeenCalledTimes(1)
        expect(focus[1]).not.toHaveBeenCalled()
      } finally {
        disposals.forEach((dispose) => dispose())
        ctx.dispose()
      }
    })
  })
}
