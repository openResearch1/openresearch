import { describe, expect, test } from "bun:test"
import type {
  Message,
  Part,
  PermissionRequest,
  Project,
  QuestionRequest,
  Session,
  UserMessage,
  WorkflowMetadata,
} from "@opencode-ai/sdk/v2/client"
import { createStore } from "solid-js/store"
import type { State } from "./types"
import { reconcileSessionStatus } from "./bootstrap"
import { applyDirectoryEvent, applyGlobalEvent, cleanupDroppedSessionCaches } from "./event-reducer"
import * as Outbox from "./outbox"

const rootSession = (input: { id: string; parentID?: string; archived?: number }) =>
  ({
    id: input.id,
    parentID: input.parentID,
    time: {
      created: 1,
      updated: 1,
      archived: input.archived,
    },
  }) as Session

const userMessage = (id: string, sessionID: string, created = 1) =>
  ({
    id,
    sessionID,
    role: "user",
    time: { created },
    agent: "assistant",
    model: { providerID: "openai", modelID: "gpt" },
  }) as Message

const textPart = (id: string, sessionID: string, messageID: string) =>
  ({
    id,
    sessionID,
    messageID,
    type: "text",
    text: id,
  }) as Part

const permissionRequest = (id: string, sessionID: string, title = id) =>
  ({
    id,
    sessionID,
    permission: title,
    patterns: ["*"],
    metadata: {},
    always: [],
  }) as PermissionRequest

const questionRequest = (id: string, sessionID: string, title = id) =>
  ({
    id,
    sessionID,
    questions: [
      {
        question: title,
        header: title,
        options: [{ label: title, description: title }],
      },
    ],
  }) as QuestionRequest

const workflow = (id: string) =>
  ({
    action: "start",
    instance: {
      id,
      template_id: "template",
      flow_id: "flow",
      flow_title: "Flow",
      title: "Workflow",
      status: "running",
      current_index: 0,
      context: {},
      steps: [],
    },
  }) as WorkflowMetadata

const baseState = (input: Partial<State> = {}) =>
  ({
    status: "complete",
    agent: [],
    command: [],
    project: "",
    projectMeta: undefined,
    icon: undefined,
    provider: {} as State["provider"],
    config: {} as State["config"],
    path: { directory: "/tmp" } as State["path"],
    session: [],
    sessionTotal: 0,
    session_status: {},
    outbox: {},
    session_diff: {},
    todo: {},
    workflow: {},
    permission: {},
    question: {},
    mcp: {},
    lsp: [],
    vcs: undefined,
    limit: 10,
    message: {},
    part: {},
    ...input,
  }) as State

test("steering keeps one stable turn through delayed, duplicate and multipart events", () => {
  const sessionID = "ses_run"
  const first = userMessage("msg_first", sessionID)
  const preview = (id: string, after: string): Outbox.Outgoing => ({
    message: userMessage(id, sessionID) as UserMessage,
    parts: [textPart(`prt_${id}`, sessionID, id)],
    request: [{ type: "text", text: id }],
    priority: "normal",
    runID: "active",
    after,
  })
  const a = preview("msg_a", first.id)
  const b = preview("msg_b", a.message.id)
  const [store, setStore] = createStore(
    baseState({ message: { [sessionID]: [first] }, outbox: { [sessionID]: [a, b] } }),
  )
  const emit = (type: string, properties: unknown) =>
    applyDirectoryEvent({ event: { type, properties }, directory: "/tmp", store, setStore, push() {}, loadLsp() {} })
  const turns = () => Outbox.timeline(store.message[sessionID].filter((m) => m.role === "user"), store.outbox[sessionID])
  const keys = [first.id, a.message.id, b.message.id]
  expect(turns().keys).toEqual(keys)
  const info = { ...a.message, id: "msg_server", clientMessageID: a.message.id, initialPartCount: 2, time: { created: 3 } }
  emit("message.updated", { info })
  const part = textPart("prt_first", sessionID, info.id)
  emit("message.part.updated", { part })
  emit("message.part.updated", { part })
  expect(turns().keys).toEqual(keys)
  expect(turns().previews.get(a.message.id)?.parts).toEqual(a.parts)
  emit("message.part.updated", { part: textPart("prt_second", sessionID, info.id) })
  emit("message.updated", { info })
  expect(turns().keys).toEqual(keys)
  expect(turns().history.get(a.message.id)?.id).toBe(info.id)
  expect(turns().previews.has(a.message.id)).toBe(false)
  expect(store.part[info.id]).toHaveLength(2)
  expect(store.outbox[sessionID]).toEqual([b])
  emit("session.status", { sessionID, status: { type: "idle" } })
  expect(Outbox.issue(b, store.session_status[sessionID])).toBe("stopped")
  emit("message.updated", { info: userMessage("msg_next", sessionID, 5) })
  expect(turns().keys).toEqual([...keys, "msg_next"])
})

describe("applyGlobalEvent", () => {
  test("upserts project.updated in sorted position", () => {
    const project = [{ id: "a" }, { id: "c" }] as Project[]
    let refreshCount = 0
    applyGlobalEvent({
      event: { type: "project.updated", properties: { id: "b" } },
      project,
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject(next) {
        if (typeof next === "function") next(project)
      },
    })

    expect(project.map((x) => x.id)).toEqual(["a", "b", "c"])
    expect(refreshCount).toBe(0)
  })

  test("handles global.disposed by triggering refresh", () => {
    let refreshCount = 0
    applyGlobalEvent({
      event: { type: "global.disposed" },
      project: [],
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject() {},
    })

    expect(refreshCount).toBe(1)
  })

  test("handles server.connected by triggering refresh", () => {
    let refreshCount = 0
    applyGlobalEvent({
      event: { type: "server.connected" },
      project: [],
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject() {},
    })

    expect(refreshCount).toBe(1)
  })
})

describe("reconcileSessionStatus", () => {
  test("clears stale busy status omitted from full status map", () => {
    const [store, setStore] = createStore(
      baseState({
        session_status: {
          ses_1: { type: "busy" },
          ses_2: { type: "retry", attempt: 1, message: "retry", next: 2 },
        },
      }),
    )

    reconcileSessionStatus({
      store,
      setStore,
      status: {
        ses_2: { type: "busy" },
      },
    })

    expect(store.session_status.ses_1).toBeUndefined()
    expect(store.session_status.ses_2).toEqual({ type: "busy" })
  })

  test("preserves explicitly kept status when reconciling a partial refresh", () => {
    const [store, setStore] = createStore(
      baseState({
        session_status: {
          ses_1: { type: "busy" },
          ses_2: { type: "busy" },
        },
      }),
    )

    reconcileSessionStatus({
      store,
      setStore,
      status: {},
      keep: ["ses_2"],
    })

    expect(store.session_status.ses_1).toBeUndefined()
    expect(store.session_status.ses_2).toEqual({ type: "busy" })
  })
})

describe("applyDirectoryEvent", () => {
  test("inserts root sessions in sorted order and updates sessionTotal", () => {
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "b" })],
        sessionTotal: 1,
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: rootSession({ id: "a" }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session.map((x) => x.id)).toEqual(["a", "b"])
    expect(store.sessionTotal).toBe(2)

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: rootSession({ id: "c", parentID: "a" }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.sessionTotal).toBe(2)
  })

  test("cleans session caches when archived even if pinned", () => {
    const message = userMessage("msg_1", "ses_1")
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "ses_1" }), rootSession({ id: "ses_2" })],
        sessionTotal: 2,
        message: { ses_1: [message] },
        part: { [message.id]: [textPart("prt_1", "ses_1", message.id)] },
        session_diff: { ses_1: [] },
        todo: { ses_1: [] },
        workflow: { ses_1: workflow("ses_1") },
        permission: { ses_1: [] },
        question: { ses_1: [] },
        session_status: { ses_1: { type: "busy" } },
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.updated", properties: { info: rootSession({ id: "ses_1", archived: 10 }) } },
      preserve: ["ses_1"],
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session.map((x) => x.id)).toEqual(["ses_2"])
    expect(store.sessionTotal).toBe(1)
    expect(store.message.ses_1).toBeUndefined()
    expect(store.part[message.id]).toBeUndefined()
    expect(store.session_diff.ses_1).toBeUndefined()
    expect(store.todo.ses_1).toBeUndefined()
    expect(store.workflow.ses_1).toBeUndefined()
    expect(store.permission.ses_1).toBeUndefined()
    expect(store.question.ses_1).toBeUndefined()
    expect(store.session_status.ses_1).toBeUndefined()
  })

  test("cleans pinned session caches when deleted and decrements only root totals", () => {
    const cases = [
      { info: rootSession({ id: "ses_1" }), expectedTotal: 1 },
      { info: rootSession({ id: "ses_2", parentID: "ses_1" }), expectedTotal: 2 },
    ]

    for (const item of cases) {
      const message = userMessage("msg_1", item.info.id)
      const [store, setStore] = createStore(
        baseState({
          session: [
            rootSession({ id: "ses_1" }),
            rootSession({ id: "ses_2", parentID: "ses_1" }),
            rootSession({ id: "ses_3" }),
          ],
          sessionTotal: 2,
          message: { [item.info.id]: [message] },
          part: { [message.id]: [textPart("prt_1", item.info.id, message.id)] },
          session_diff: { [item.info.id]: [] },
          todo: { [item.info.id]: [] },
          workflow: { [item.info.id]: workflow(item.info.id) },
          permission: { [item.info.id]: [] },
          question: { [item.info.id]: [] },
          session_status: { [item.info.id]: { type: "busy" } },
        }),
      )

      applyDirectoryEvent({
        event: { type: "session.deleted", properties: { info: item.info } },
        preserve: [item.info.id],
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })

      expect(store.session.find((x) => x.id === item.info.id)).toBeUndefined()
      expect(store.sessionTotal).toBe(item.expectedTotal)
      expect(store.message[item.info.id]).toBeUndefined()
      expect(store.part[message.id]).toBeUndefined()
      expect(store.session_diff[item.info.id]).toBeUndefined()
      expect(store.todo[item.info.id]).toBeUndefined()
      expect(store.workflow[item.info.id]).toBeUndefined()
      expect(store.permission[item.info.id]).toBeUndefined()
      expect(store.question[item.info.id]).toBeUndefined()
      expect(store.session_status[item.info.id]).toBeUndefined()
    }
  })

  test("cleans caches for trimmed sessions on session.created", () => {
    const dropped = rootSession({ id: "ses_b" })
    const kept = rootSession({ id: "ses_a" })
    const message = userMessage("msg_1", dropped.id)
    const todos: string[] = []
    const [store, setStore] = createStore(
      baseState({
        limit: 1,
        session: [dropped],
        message: { [dropped.id]: [message] },
        part: { [message.id]: [textPart("prt_1", dropped.id, message.id)] },
        session_diff: { [dropped.id]: [] },
        todo: { [dropped.id]: [] },
        workflow: { [dropped.id]: workflow(dropped.id) },
        permission: { [dropped.id]: [] },
        question: { [dropped.id]: [] },
        session_status: { [dropped.id]: { type: "busy" } },
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: kept } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
      setSessionTodo(sessionID, value) {
        if (value !== undefined) return
        todos.push(sessionID)
      },
    })

    expect(store.session.map((x) => x.id)).toEqual([kept.id])
    expect(store.message[dropped.id]).toBeUndefined()
    expect(store.part[message.id]).toBeUndefined()
    expect(store.session_diff[dropped.id]).toBeUndefined()
    expect(store.todo[dropped.id]).toBeUndefined()
    expect(store.workflow[dropped.id]).toBeUndefined()
    expect(store.permission[dropped.id]).toBeUndefined()
    expect(store.question[dropped.id]).toBeUndefined()
    expect(store.session_status[dropped.id]).toBeUndefined()
    expect(todos).toEqual([dropped.id])
  })

  test("cleanupDroppedSessionCaches clears part-only orphan state", () => {
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "ses_keep" })],
        part: { msg_1: [textPart("prt_1", "ses_drop", "msg_1")] },
      }),
    )

    cleanupDroppedSessionCaches(store, setStore, store.session)

    expect(store.part.msg_1).toBeUndefined()
  })

  test.each(["session.created", "session.updated"])("%s retains pinned metadata and caches during trimming", (type) => {
    const preserve = ["ses_y", "ses_z"]
    const todos: string[] = []
    const workflows: string[] = []
    const [store, setStore] = createStore(
      baseState({
        limit: 1,
        session: [
          rootSession({ id: "ses_b" }),
          rootSession({ id: "ses_y", parentID: "ses_missing" }),
          rootSession({ id: "ses_z" }),
        ],
        message: { ses_b: [], ses_y: [], ses_z: [userMessage("msg_z", "ses_z")] },
        part: { msg_z: [textPart("prt_z", "ses_z", "msg_z")] },
        todo: { ses_z: [] },
        workflow: { ses_z: workflow("ses_z") },
        session_diff: { ses_z: [] },
        permission: { ses_z: [] },
        question: { ses_z: [] },
        session_status: { ses_z: { type: "busy" } },
      }),
    )

    applyDirectoryEvent({
      event: { type, properties: { info: rootSession({ id: "ses_a" }) } },
      store,
      setStore,
      preserve,
      directory: "/tmp",
      push() {},
      loadLsp() {},
      setSessionTodo(id) {
        todos.push(id)
      },
      setSessionWorkflow(id) {
        workflows.push(id)
      },
    })

    expect(store.session.map((item) => item.id)).toEqual(["ses_a", "ses_y", "ses_z"])
    expect(store.message.ses_b).toBeUndefined()
    expect(store.message.ses_y).toEqual([])
    expect(store.message.ses_z).toEqual([userMessage("msg_z", "ses_z")])
    expect(store.part.msg_z).toEqual([textPart("prt_z", "ses_z", "msg_z")])
    expect(store.todo.ses_z).toEqual([])
    expect(store.workflow.ses_z).toEqual(workflow("ses_z"))
    expect(store.session_diff.ses_z).toEqual([])
    expect(store.permission.ses_z).toEqual([])
    expect(store.question.ses_z).toEqual([])
    expect(store.session_status.ses_z).toEqual({ type: "busy" })
    expect(todos).toEqual(["ses_b"])
    expect(workflows).toEqual(["ses_b"])
  })

  test.each(["session.created", "session.updated"])("%s retains newly received pinned metadata", (type) => {
    const [store, setStore] = createStore(baseState({ limit: 0 }))
    applyDirectoryEvent({
      event: { type, properties: { info: rootSession({ id: "ses_z" }) } },
      store,
      setStore,
      preserve: ["ses_z"],
      directory: "/tmp",
      push() {},
      loadLsp() {},
    })

    expect(store.session.map((item) => item.id)).toEqual(["ses_z"])
  })

  test("cleanupDroppedSessionCaches protects pinned caches before metadata has loaded", () => {
    const [store, setStore] = createStore(
      baseState({
        message: { ses_keep: [] },
        part: {
          msg_keep: [textPart("prt_keep", "ses_keep", "msg_keep")],
          msg_drop: [textPart("prt_drop", "ses_drop", "msg_drop")],
        },
      }),
    )

    cleanupDroppedSessionCaches(store, setStore, [], undefined, undefined, ["ses_keep"])

    expect(store.message.ses_keep).toEqual([])
    expect(store.part.msg_keep).toBeDefined()
    expect(store.part.msg_drop).toBeUndefined()

    cleanupDroppedSessionCaches(store, setStore, [])
    expect(store.message.ses_keep).toBeUndefined()
    expect(store.part.msg_keep).toBeUndefined()
  })

  test("upserts and removes messages while clearing orphaned parts", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(
      baseState({
        message: { [sessionID]: [userMessage("msg_9", sessionID, 1), userMessage("msg_1", sessionID, 3)] },
        part: { msg_5: [textPart("prt_1", sessionID, "msg_5")] },
      }),
    )

    applyDirectoryEvent({
      event: { type: "message.updated", properties: { info: userMessage("msg_5", sessionID, 2) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["msg_9", "msg_5", "msg_1"])

    applyDirectoryEvent({
      event: {
        type: "message.updated",
        properties: {
          info: {
            ...userMessage("msg_5", sessionID, 4),
            role: "assistant",
          } as Message,
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["msg_9", "msg_1", "msg_5"])
    expect(store.message[sessionID]?.find((x) => x.id === "msg_5")?.role).toBe("assistant")

    applyDirectoryEvent({
      event: { type: "message.removed", properties: { sessionID, messageID: "msg_5" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["msg_9", "msg_1"])
    expect(store.part.msg_5).toBeUndefined()
  })

  test("upserts and prunes message parts", () => {
    const sessionID = "ses_1"
    const messageID = "msg_1"
    const [store, setStore] = createStore(
      baseState({
        part: { [messageID]: [textPart("prt_1", sessionID, messageID), textPart("prt_3", sessionID, messageID)] },
      }),
    )

    applyDirectoryEvent({
      event: { type: "message.part.updated", properties: { part: textPart("prt_2", sessionID, messageID) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.part[messageID]?.map((x) => x.id)).toEqual(["prt_1", "prt_2", "prt_3"])

    applyDirectoryEvent({
      event: {
        type: "message.part.updated",
        properties: {
          part: {
            ...textPart("prt_2", sessionID, messageID),
            text: "changed",
          } as Part,
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    const updated = store.part[messageID]?.find((x) => x.id === "prt_2")
    expect(updated?.type).toBe("text")
    if (updated?.type === "text") expect(updated.text).toBe("changed")

    applyDirectoryEvent({
      event: { type: "message.part.removed", properties: { messageID, partID: "prt_1" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "message.part.removed", properties: { messageID, partID: "prt_2" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "message.part.removed", properties: { messageID, partID: "prt_3" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.part[messageID]).toBeUndefined()
  })

  test("tracks permission and question request lifecycles", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(
      baseState({
        permission: { [sessionID]: [permissionRequest("perm_1", sessionID), permissionRequest("perm_3", sessionID)] },
        question: { [sessionID]: [questionRequest("q_1", sessionID), questionRequest("q_3", sessionID)] },
      }),
    )

    applyDirectoryEvent({
      event: { type: "permission.asked", properties: permissionRequest("perm_2", sessionID) },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.permission[sessionID]?.map((x) => x.id)).toEqual(["perm_1", "perm_2", "perm_3"])

    applyDirectoryEvent({
      event: { type: "permission.asked", properties: permissionRequest("perm_2", sessionID, "updated") },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.permission[sessionID]?.find((x) => x.id === "perm_2")?.permission).toBe("updated")

    applyDirectoryEvent({
      event: { type: "permission.replied", properties: { sessionID, requestID: "perm_2" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.permission[sessionID]?.map((x) => x.id)).toEqual(["perm_1", "perm_3"])

    applyDirectoryEvent({
      event: { type: "question.asked", properties: questionRequest("q_2", sessionID) },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.map((x) => x.id)).toEqual(["q_1", "q_2", "q_3"])

    applyDirectoryEvent({
      event: { type: "question.asked", properties: questionRequest("q_2", sessionID, "updated") },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.find((x) => x.id === "q_2")?.questions[0]?.header).toBe("updated")

    applyDirectoryEvent({
      event: { type: "question.rejected", properties: { sessionID, requestID: "q_2" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.map((x) => x.id)).toEqual(["q_1", "q_3"])
  })

  test("updates vcs branch in store and cache", () => {
    const [store, setStore] = createStore(baseState())
    const [cacheStore, setCacheStore] = createStore({ value: undefined as State["vcs"] })

    applyDirectoryEvent({
      event: { type: "vcs.branch.updated", properties: { branch: "feature/test" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
      vcsCache: {
        store: cacheStore,
        setStore: setCacheStore,
        ready: () => true,
      },
    })

    expect(store.vcs).toEqual({ branch: "feature/test" })
    expect(cacheStore.value).toEqual({ branch: "feature/test" })
  })

  test("routes disposal and lsp events to side-effect handlers", () => {
    const [store, setStore] = createStore(baseState())
    const pushes: string[] = []
    let lspLoads = 0

    applyDirectoryEvent({
      event: { type: "server.instance.disposed" },
      store,
      setStore,
      push(directory) {
        pushes.push(directory)
      },
      directory: "/tmp",
      loadLsp() {
        lspLoads += 1
      },
    })

    applyDirectoryEvent({
      event: { type: "lsp.updated" },
      store,
      setStore,
      push(directory) {
        pushes.push(directory)
      },
      directory: "/tmp",
      loadLsp() {
        lspLoads += 1
      },
    })

    expect(pushes).toEqual(["/tmp"])
    expect(lspLoads).toBe(1)
  })
})
