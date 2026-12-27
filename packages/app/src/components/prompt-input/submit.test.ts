import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createStore } from "solid-js/store"
import type { Outgoing } from "@/context/global-sync/outbox"
import type { Prompt } from "@/context/prompt"

let createPromptSubmit: typeof import("./submit").createPromptSubmit

const createdClients: string[] = []
const createdSessions: string[] = []
const enabledAutoAccept: Array<{ sessionID: string; directory: string }> = []
const optimistic: Array<{
  message: {
    agent: string
    model: { providerID: string; modelID: string }
    variant?: string
    serviceTier?: "default" | "priority"
  }
}> = []
const sentShell: string[] = []
const sentPrompts: Array<{ serviceTier?: "default" | "priority" }> = []
const [store, set] = createStore({ outbox: {} as Record<string, Outgoing[]> })
const sentCommands: Array<{ serviceTier?: "default" | "priority" }> = []
const syncedDirectories: string[] = []

let params: { id?: string } = {}
let selected = "/repo/worktree-a"
let variant: string | undefined
let fast = false
let eligible = false
let commands: Array<{ name: string }> = []
let text = "ls"

const promptValue = (): Prompt => [{ type: "text", content: text, start: 0, end: text.length }]

const clientFor = (directory: string) => {
  createdClients.push(directory)
  return {
    session: {
      create: async () => {
        createdSessions.push(directory)
        return { data: { id: `session-${createdSessions.length}` } }
      },
      shell: async () => {
        sentShell.push(directory)
        return { data: undefined }
      },
      prompt: async () => ({ data: undefined }),
      promptAsync: async (input: { serviceTier?: "default" | "priority" }) => {
        sentPrompts.push(input)
        return { data: undefined }
      },
      command: async (input: { serviceTier?: "default" | "priority" }) => {
        sentCommands.push(input)
        return { data: undefined }
      },
      abort: async () => ({ data: undefined }),
    },
    worktree: {
      create: async () => ({ data: { directory: `${directory}/new` } }),
    },
  }
}

beforeAll(async () => {
  const rootClient = clientFor("/repo/main")

  mock.module("@solidjs/router", () => ({
    useNavigate: () => () => undefined,
    useParams: () => params,
    useSearchParams: () => [{}],
  }))

  mock.module("@opencode-ai/sdk/v2/client", () => ({
    createOpencodeClient: (input: { directory: string }) => {
      createdClients.push(input.directory)
      return clientFor(input.directory)
    },
  }))

  mock.module("@opencode-ai/ui/toast", () => ({
    showToast: () => 0,
  }))

  mock.module("@opencode-ai/util/encode", () => ({
    base64Encode: (value: string) => value,
  }))

  mock.module("@/context/local", () => ({
    useLocal: () => ({
      model: {
        current: () => ({ id: "model", provider: { id: "provider" }, capabilities: { fast: eligible } }),
        variant: { current: () => variant },
        fast: {
          available: () => eligible,
          enabled: () => fast,
        },
      },
      agent: {
        current: () => ({ name: "agent" }),
      },
    }),
  }))

  mock.module("@/context/permission", () => ({
    usePermission: () => ({
      enableAutoAccept(sessionID: string, directory: string) {
        enabledAutoAccept.push({ sessionID, directory })
      },
    }),
  }))

  const draft = {
    current: () => promptValue(),
    reset: () => undefined,
    set: () => undefined,
    context: {
      add: () => undefined,
      remove: () => undefined,
      items: () => [],
    },
  }
  mock.module("@/context/prompt", () => ({ usePrompt: () => ({ ...draft, capture: () => draft }) }))
  const notes = { all: () => [], clear: () => undefined, replace: () => undefined }
  mock.module("@/context/comments", () => ({ useComments: () => ({ capture: () => notes }) }))

  mock.module("@/context/layout", () => ({
    useLayout: () => ({
      handoff: {
        setTabs: () => undefined,
      },
    }),
  }))

  mock.module("@/context/sdk", () => ({
    useSDK: () => {
      const sdk = {
        directory: "/repo/main",
        client: rootClient,
        url: "http://localhost:4096",
        createClient(opts: any) {
          return clientFor(opts.directory)
        },
      }
      return sdk
    },
  }))

  mock.module("@/context/sync", () => ({
    useSync: () => ({
      data: { command: commands, message: {}, outbox: store.outbox },
      session: {
        optimistic: {
          add: (value: {
            message: {
              agent: string
              model: { providerID: string; modelID: string }
              variant?: string
              serviceTier?: "default" | "priority"
            }
          }) => {
            optimistic.push(value)
          },
          remove: () => undefined,
        },
      },
      set,
    }),
  }))

  mock.module("@/context/global-sync", () => ({
    useGlobalSync: () => ({
      child: (directory: string) => {
        syncedDirectories.push(directory)
        return [{}, () => undefined]
      },
    }),
  }))

  mock.module("@/context/platform", () => ({
    usePlatform: () => ({
      fetch: fetch,
    }),
  }))

  mock.module("@/context/language", () => ({
    useLanguage: () => ({
      t: (key: string) => key,
    }),
  }))

  const mod = await import("./submit")
  createPromptSubmit = mod.createPromptSubmit
})

beforeEach(() => {
  createdClients.length = 0
  createdSessions.length = 0
  enabledAutoAccept.length = 0
  optimistic.length = 0
  params = {}
  sentShell.length = 0
  sentPrompts.length = 0
  set("outbox", "session-1", [])
  sentCommands.length = 0
  syncedDirectories.length = 0
  selected = "/repo/worktree-a"
  variant = undefined
  fast = false
  eligible = false
  commands = []
  text = "ls"
})

const normal = (run?: string) =>
  createPromptSubmit({
    info: () => ({ id: "session-1" }),
    imageAttachments: () => [],
    commentCount: () => 0,
    autoAccept: () => false,
    mode: () => "normal",
    working: () => !!run,
    run: () => run,
    editor: () => undefined,
    queueScroll: () => undefined,
    promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
    addToHistory: () => undefined,
    resetHistoryNavigation: () => undefined,
    setMode: () => undefined,
    setPopover: () => undefined,
  })

test("steering previews appear in order before either request resolves", async () => {
  params = { id: "session-1" }
  const submit = normal("active")
  text = "first"
  const first = submit.handleSubmit(new Event("submit"))
  text = "second"
  const second = submit.handleSubmit(new Event("submit"), "urgent")
  const items = store.outbox["session-1"]
  expect(items.map((item) => item.parts[0])).toMatchObject([{ text: "first" }, { text: "second" }])
  await Promise.all([first, second])
  expect(sentPrompts).toMatchObject([
    { sessionID: "session-1", messageID: items[0].message.id, steering: { runID: "active", priority: "normal" } },
    { sessionID: "session-1", messageID: items[1].message.id, steering: { runID: "active", priority: "urgent" } },
  ])
  expect(store.outbox["session-1"]).toHaveLength(2)
  expect(optimistic).toHaveLength(0)
})

describe("prompt submit worktree selection", () => {
  test("reads the latest worktree accessor value per submit", async () => {
    const submit = createPromptSubmit({
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    selected = "/repo/worktree-b"
    await submit.handleSubmit(event)

    expect(createdClients).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(createdSessions).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(sentShell).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(syncedDirectories).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
  })

  test("applies auto-accept to newly created sessions", async () => {
    const submit = createPromptSubmit({
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => true,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(enabledAutoAccept).toEqual([{ sessionID: "session-1", directory: "/repo/worktree-a" }])
  })

  test("includes the selected variant on optimistic prompts", async () => {
    params = { id: "session-1" }
    variant = "high"

    const submit = createPromptSubmit({
      info: () => ({ id: "session-1" }),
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
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(optimistic).toHaveLength(1)
    expect(optimistic[0]).toMatchObject({
      message: {
        agent: "agent",
        model: { providerID: "provider", modelID: "model" },
        variant: "high",
      },
    })
  })

  test("uses a pinned agent for Controller prompts", async () => {
    params = { id: "session-1" }

    const submit = createPromptSubmit({
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      agent: () => "controller",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
    })

    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(optimistic[0]?.message.agent).toBe("controller")
  })
})

describe("prompt submit Fast mode", () => {
  test("sends priority for eligible models when Fast mode is enabled", async () => {
    params = { id: "session-1" }
    eligible = true
    fast = true

    await normal().handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await Promise.resolve()

    expect(sentPrompts[0]?.serviceTier).toBe("priority")
    expect(optimistic[0]?.message.serviceTier).toBe("priority")
  })

  test("sends default for eligible models when Fast mode is disabled", async () => {
    params = { id: "session-1" }
    eligible = true

    await normal().handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await Promise.resolve()

    expect(sentPrompts[0]?.serviceTier).toBe("default")
    expect(optimistic[0]?.message.serviceTier).toBe("default")
  })

  test("omits service tier for unsupported models while preserving the preference", async () => {
    params = { id: "session-1" }
    fast = true

    await normal().handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await Promise.resolve()

    expect(fast).toBe(true)
    expect(sentPrompts[0]).not.toHaveProperty("serviceTier")
    expect(optimistic[0]?.message).not.toHaveProperty("serviceTier")
  })

  test("includes service tier in custom command requests", async () => {
    params = { id: "session-1" }
    eligible = true
    fast = true
    commands = [{ name: "review" }]
    text = "/review changes"

    await normal().handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(sentCommands[0]?.serviceTier).toBe("priority")
  })
})
