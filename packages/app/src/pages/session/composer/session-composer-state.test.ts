import { describe, expect, test, vi } from "bun:test"
import type { PermissionRequest, QuestionRequest, Session } from "@opencode-ai/sdk/v2/client"
import { sessionPermissionRequest, sessionQuestionRequest } from "./session-request-tree"
import { createWorkflowHideTimer } from "./session-workflow-visibility"

const session = (input: { id: string; parentID?: string }) =>
  ({
    id: input.id,
    parentID: input.parentID,
  }) as Session

const permission = (id: string, sessionID: string) =>
  ({
    id,
    sessionID,
  }) as PermissionRequest

const question = (id: string, sessionID: string) =>
  ({
    id,
    sessionID,
    questions: [],
  }) as QuestionRequest

describe("sessionPermissionRequest", () => {
  test("reuses a supplied children map without scanning all session metadata", () => {
    const sessions = new Proxy([] as Session[], {
      get() {
        throw new Error("Unexpected full session scan")
      },
    })
    const children = new Map([
      ["root", ["child"]],
      ["child", ["grand", "root"]],
    ])
    const permissions = { grand: [permission("perm-grand", "grand")] }
    expect(sessionPermissionRequest(sessions, permissions, "root", undefined, children)?.id).toBe("perm-grand")
    expect(sessionPermissionRequest(sessions, permissions, "root", () => false, children)).toBeUndefined()
  })
  test("prefers the current session permission", () => {
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const permissions = {
      root: [permission("perm-root", "root")],
      child: [permission("perm-child", "child")],
    }

    expect(sessionPermissionRequest(sessions, permissions, "root")?.id).toBe("perm-root")
  })

  test("returns a nested child permission", () => {
    const sessions = [
      session({ id: "root" }),
      session({ id: "child", parentID: "root" }),
      session({ id: "grand", parentID: "child" }),
      session({ id: "other" }),
    ]
    const permissions = {
      grand: [permission("perm-grand", "grand")],
      other: [permission("perm-other", "other")],
    }

    expect(sessionPermissionRequest(sessions, permissions, "root")?.id).toBe("perm-grand")
  })

  test("returns undefined without a matching tree permission", () => {
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const permissions = {
      other: [permission("perm-other", "other")],
    }

    expect(sessionPermissionRequest(sessions, permissions, "root")).toBeUndefined()
  })

  test("skips filtered permissions in the current tree", () => {
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const permissions = {
      root: [permission("perm-root", "root")],
      child: [permission("perm-child", "child")],
    }

    expect(sessionPermissionRequest(sessions, permissions, "root", (item) => item.id !== "perm-root"))?.toMatchObject({
      id: "perm-child",
    })
  })

  test("returns undefined when all tree permissions are filtered out", () => {
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const permissions = {
      root: [permission("perm-root", "root")],
      child: [permission("perm-child", "child")],
    }

    expect(sessionPermissionRequest(sessions, permissions, "root", () => false)).toBeUndefined()
  })
})

describe("sessionQuestionRequest", () => {
  test("prefers the current session question", () => {
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const questions = {
      root: [question("q-root", "root")],
      child: [question("q-child", "child")],
    }

    expect(sessionQuestionRequest(sessions, questions, "root")?.id).toBe("q-root")
  })

  test("returns a nested child question", () => {
    const sessions = [
      session({ id: "root" }),
      session({ id: "child", parentID: "root" }),
      session({ id: "grand", parentID: "child" }),
    ]
    const questions = {
      grand: [question("q-grand", "grand")],
    }

    expect(sessionQuestionRequest(sessions, questions, "root")?.id).toBe("q-grand")
  })
})

describe("createWorkflowHideTimer", () => {
  test("hides terminal workflows after the close delay and resets for the next workflow", () => {
    vi.useFakeTimers()
    let hidden: string | undefined
    const timer = createWorkflowHideTimer({
      closeMs: () => 400,
      hide: (id) => {
        hidden = id
      },
    })
    try {
      timer.update("wf-1", "running")
      expect(hidden).toBeUndefined()

      timer.update("wf-1", "failed")
      vi.advanceTimersByTime(399)
      expect(hidden).toBeUndefined()

      vi.advanceTimersByTime(1)
      expect(hidden).toBe("wf-1")

      timer.update("wf-2", "running")
      expect(hidden).toBeUndefined()

      for (const status of ["completed", "cancelled"]) {
        const id = `wf-${status}`
        timer.update(id, status)
        vi.advanceTimersByTime(400)
        expect(hidden).toBe(id)
      }
    } finally {
      timer.dispose()
      vi.useRealTimers()
    }
  })
})
