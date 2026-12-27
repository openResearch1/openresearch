import { expect, spyOn, test } from "bun:test"

import { Collab, CollabAgentNode, CollabAutoWake, CollabLoop, CollabMessage } from "../../src/collab"
import { CollabCheckpoint } from "../../src/collab/checkpoint"
import { CollabControl } from "../../src/collab/control"
import { CollabProgressHook } from "../../src/collab/progress-hook"
import { CollabRun } from "../../src/collab/run"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { SessionOwnership } from "../../src/session/ownership"
import { Identifier } from "../../src/id/id"
import { CollabRoutes } from "../../src/server/routes/collab"
import { tmpdir } from "../fixture/fixture"

const model = { providerID: "opencode", modelID: "kimi-k2.5-free" }

test("automatic stall notifications are throttled, cancellation wins over pause, and human runs reject steering", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const enabled = CollabAutoWake.isEnabled()
      CollabAutoWake.setEnabled(false)
      try {
        const root = await Collab.ensureRootFromSession((await Session.create({})).id, {
          name: "root",
          subagentType: "general",
          spec: { initialPrompt: "" },
        })
        const create = async (initiator: "agent" | "human") =>
          CollabAgentNode.create({
            id: Identifier.ascending("collab_agent"),
            sessionId: (await Session.create({})).id,
            name: "child",
            projectId: root.project_id,
            parentAgentId: root.id,
            rootAgentId: root.id,
            subagentType: "general",
            status: "running",
            initiator,
            spec: { initialPrompt: "" },
          })
        const child = await create("agent")
        const actor = {
          ...CollabControl.target(child),
          source: "parent" as const,
          sessionID: root.session_id,
          run: CollabControl.identity(root),
        }
        const human = await create("human")
        expect(() => Collab.steer({ ...actor, ...CollabControl.target(human), message: "take over" })).toThrow(
          "Human-controlled",
        )
        CollabProgressHook.report(child, {
          kind: "progress",
          request: "one",
          text: "reading",
          tools: [{ name: "read", ok: true }],
        })
        expect(CollabMessage.hasPendingWakeMsg(root.id)).toBe(false)
        for (const request of ["two", "three"])
          CollabProgressHook.report(child, { kind: "stall", request, text: "stalled" })
        expect(CollabMessage.list(root.id, { kind: "child_attention" })).toHaveLength(1)
        expect(CollabMessage.hasPendingWakeMsg(root.id)).toBe(true)
        expect(CollabMessage.list(child.id, { sent: true, progress: true })).toHaveLength(3)
        Collab.pause({ ...actor, paused: true })
        Collab.steer({ ...actor, message: "pending" })
        expect(CollabAgentNode.loadActiveByProject(root.project_id, true).map((node) => node.id)).toContain(child.id)
        await Collab.cancel(child.id, "stop")
        expect(() => Collab.steer({ ...actor, message: "late" })).toThrow("terminating")
        await CollabLoop.start(child.id)
        expect(CollabRun.get(actor.runId)).toMatchObject({ status: "canceled", paused: false })
        expect(CollabMessage.list(child.id, { kind: "parent_instruction" })[0].status).toBe("dropped")
        expect(CollabMessage.list(root.id, { kind: "child_failed" })).toHaveLength(1)
      } finally {
        CollabAutoWake.setEnabled(enabled)
      }
    },
  })
})

test("steering a busy executor updates its next real step without replacing the initial task", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const enabled = CollabAutoWake.isEnabled()
      CollabAutoWake.setEnabled(false)
      const first = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const steps: string[] = []
      const stream = spyOn(LLM, "stream").mockImplementation(async (input) => {
        if (input.small)
          return {
            text: Promise.resolve("title"),
            fullStream: (async function* () {})(),
          } as unknown as LLM.StreamOutput
        steps.push(JSON.stringify(input.messages))
        return {
          fullStream: (async function* () {
            yield { type: "start" }
            if (steps.length === 1) {
              first.resolve()
              await release.promise
            }
            yield {
              type: "finish-step",
              finishReason: steps.length === 1 ? "tool-calls" : "stop",
              usage: { inputTokens: 1, outputTokens: 1 },
            }
            yield { type: "finish" }
          })(),
        } as unknown as LLM.StreamOutput
      })
      try {
        const session = await Session.create({ title: "parent" })
        const parent = await Collab.ensureRootFromSession(session.id, {
          name: "parent",
          subagentType: "general",
          spec: { initialPrompt: "" },
        })
        const child = await Collab.spawn({
          parentAgentId: parent.id,
          name: "worker",
          subagentType: "general",
          spec: { initialPrompt: "initial brief", model },
        })
        const target = {
          ...CollabControl.target(child),
          source: "parent" as const,
          sessionID: session.id,
          run: CollabControl.identity(parent),
        }
        Collab.steer({ ...target, message: "before step one" })
        await Promise.race([
          first.promise,
          Bun.sleep(5000).then(() => {
            throw new Error(JSON.stringify(Collab.get(child.id)))
          }),
        ])
        expect(SessionOwnership.current(child.session_id)).toBe("collab")
        expect(steps[0]).toContain("initial brief")
        expect(steps[0]).toContain("before step one")
        const ids = Array.from(
          { length: 10 },
          (_, index) => Collab.steer({ ...target, message: `revision-${index}`, requestId: `key-${index}` }).message_id,
        )
        expect(Collab.steer({ ...target, message: "revision-0", requestId: "key-0" }).message_id).toBe(ids[0])
        expect(() => Collab.steer({ ...target, runId: "old", message: "stale" })).toThrow()
        expect(() => Collab.steer({ ...target, sessionID: child.session_id, message: "self" })).toThrow()
        expect(Collab.get(parent.id).active_children).toBe(1)
        release.resolve()
        await CollabLoop.start(child.id)
        expect(steps).toHaveLength(2)
        expect([...(steps[1].match(/revision-\d/g) ?? [])]).toEqual(ids.map((_, i) => `revision-${i}`))
        expect(Collab.get(child.id)).toMatchObject({ status: "completed", run_id: child.run_id })
        expect(CollabRun.get(child.run_id!)).toMatchObject({ steps: 2, status: "completed" })
        const rows = CollabMessage.list(child.id, { kind: "parent_instruction" })
        expect(rows).toHaveLength(11)
        expect(rows.every((row) => row.status === "consumed" && row.step_id && row.delivery_id)).toBe(true)
        expect(Collab.get(parent.id).active_children).toBe(0)
        expect(CollabMessage.list(parent.id, { kind: "child_done" })).toHaveLength(1)
        expect(() => Collab.steer({ ...target, message: "too late" })).toThrow()
      } finally {
        release.resolve()
        stream.mockRestore()
        CollabAutoWake.setEnabled(enabled)
      }
    },
  })
})

for (const action of ["urgent", "pause"] as const) {
  test(`${action} interrupts generation without canceling the run`, async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const enabled = CollabAutoWake.isEnabled()
        CollabAutoWake.setEnabled(false)
        const ready = Promise.withResolvers<void>()
        const steps: string[] = []
        const stream = spyOn(LLM, "stream").mockImplementation(async (input) => {
          if (input.small)
            return {
              text: Promise.resolve("title"),
              fullStream: (async function* () {})(),
            } as unknown as LLM.StreamOutput
          steps.push(JSON.stringify(input.messages))
          return {
            fullStream: (async function* () {
              yield { type: "start" }
              if (steps.length === 1) {
                ready.resolve()
                await new Promise<void>((resolve) =>
                  input.abort.addEventListener("abort", () => resolve(), { once: true }),
                )
                input.abort.throwIfAborted()
              }
              yield { type: "finish-step", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1 } }
              yield { type: "finish" }
            })(),
          } as unknown as LLM.StreamOutput
        })
        try {
          const parent = await Collab.ensureRootFromSession((await Session.create({})).id, {
            name: "parent",
            subagentType: "general",
            spec: { initialPrompt: "" },
          })
          const child = await Collab.spawn({
            parentAgentId: parent.id,
            name: "worker",
            subagentType: "general",
            spec: { initialPrompt: "brief", model },
          })
          const target = { ...CollabControl.target(child), source: "human" as const }
          await ready.promise
          const loop = Collab.runtime().get(child.id)!.promise
          if (action === "pause") {
            Collab.pause({ ...target, paused: true })
            await loop
            expect(SessionOwnership.current(child.session_id)).toBeUndefined()
            expect(CollabRun.get(target.runId)?.paused).toBe(true)
            expect(Collab.get(parent.id).active_children).toBe(1)
          }
          Collab.steer({ ...target, message: "revision", priority: action === "urgent" ? "urgent" : "normal" })
          if (action === "pause") {
            expect(steps).toHaveLength(1)
            Collab.pause({ ...target, paused: false })
            await CollabLoop.start(child.id)
          }
          await loop
          expect(steps).toHaveLength(2)
          expect(steps[1]).toContain("revision")
          expect(Collab.get(child.id)).toMatchObject({ status: "completed", run_id: child.run_id, error: null })
          expect(CollabMessage.list(parent.id, { kind: "child_done" })).toHaveLength(1)
        } finally {
          stream.mockRestore()
          CollabAutoWake.setEnabled(enabled)
        }
      },
    })
  })
}

test("reclaim after injection preserves one history entry and rejects stale claims", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const enabled = CollabAutoWake.isEnabled()
      CollabAutoWake.setEnabled(false)
      const session = await Session.create({})
      const parent = await Collab.ensureRootFromSession((await Session.create({})).id, {
        name: "root",
        subagentType: "general",
        spec: { initialPrompt: "" },
      })
      const node = CollabAgentNode.create({
        id: Identifier.ascending("collab_agent"),
        parentAgentId: parent.id,
        sessionId: session.id,
        name: "child",
        projectId: parent.project_id,
        rootAgentId: parent.id,
        subagentType: "general",
        status: "running",
        spec: { initialPrompt: "" },
      })
      const user = Session.storeMessage({
        role: "user",
        id: Identifier.ascending("message"),
        sessionID: session.id,
        model,
        agent: "general",
        time: { created: Date.now() },
      })
      if (user.role !== "user") throw new Error("expected a user message")
      const target = { ...CollabControl.target(node), source: "human" as const }
      const first = SessionOwnership.claim(session.id, "collab")!
      try {
        const id = Collab.steer({ ...target, message: "durable" }).message_id
        const crashed = new Error("lost lease after injection")
        await expect(
          CollabCheckpoint.run(node, first, async () => {
            expect(CollabCheckpoint.current(session.id)!.inject(user, new Set())).toBe(true)
            throw crashed
          }),
        ).rejects.toThrow(crashed)
        const row = CollabMessage.list(node.id)[0]
        expect(row.status).toBe("processing")
        first()
        const second = SessionOwnership.claim(session.id, "collab")!
        try {
          CollabMessage.retryProcessing(node.id)
          await CollabCheckpoint.run(node, second, async () => {
            const next = CollabCheckpoint.current(session.id)!
            expect(next.inject(user, new Set([id]))).toBe(false)
            CollabMessage.ack([row])
            expect(CollabMessage.list(node.id)[0].status).toBe("processing")
            next.included("current", [id])
          })
          expect(CollabMessage.list(node.id)[0]).toMatchObject({
            delivery_id: row.delivery_id,
            step_id: "current",
            status: "consumed",
          })
          expect(
            (await Session.messages({ sessionID: session.id }))
              .flatMap((item) => item.parts)
              .filter((p) => p.type === "collab_instruction"),
          ).toHaveLength(1)
        } finally {
          second()
        }
      } finally {
        first()
        CollabAutoWake.setEnabled(enabled)
      }
    },
  })
})

test("HTTP steering wakes a sleeping parent, keeps its child and rejects a replaced run", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const enabled = CollabAutoWake.isEnabled()
      CollabAutoWake.setEnabled(true)
      const steps: string[] = []
      const stream = spyOn(LLM, "stream").mockImplementation(async (input) => {
        if (input.small)
          return {
            text: Promise.resolve("title"),
            fullStream: (async function* () {})(),
          } as unknown as LLM.StreamOutput
        steps.push(JSON.stringify(input.messages))
        return {
          fullStream: (async function* () {
            yield { type: "start" }
            yield { type: "finish-step", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1 } }
            yield { type: "finish" }
          })(),
        } as unknown as LLM.StreamOutput
      })
      try {
        const parent = await Collab.ensureRootFromSession((await Session.create({})).id, {
          name: "Main",
          subagentType: "general",
          spec: { initialPrompt: "" },
        })
        const session = await Session.create({ title: "Atom" })
        const atom = CollabAgentNode.create({
          id: Identifier.ascending("collab_agent"),
          parentAgentId: parent.id,
          sessionId: session.id,
          name: "Atom",
          projectId: parent.project_id,
          rootAgentId: parent.id,
          subagentType: "general",
          status: "pending",
          spec: { model, initialPrompt: "analyze", policy: { detach_on_terminal: true } },
        })
        const exp = CollabAgentNode.create({
          id: Identifier.ascending("collab_agent"),
          parentAgentId: atom.id,
          sessionId: (await Session.create({})).id,
          name: "exp",
          projectId: parent.project_id,
          rootAgentId: parent.id,
          subagentType: "experiment",
          status: "running",
          spec: { initialPrompt: "verify" },
        })
        await CollabLoop.start(atom.id)
        expect(Collab.get(atom.id).status).toBe("blocked_on_children")
        expect(SessionOwnership.current(atom.session_id)).toBeUndefined()
        const path = `/agent/${atom.id}`
        const send = (runId: string) =>
          CollabRoutes.request(`${path}/steer`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              parentId: parent.id,
              generation: 0,
              runId,
              message: "human steering",
              source: "parent",
            }),
          })
        expect((await send("other")).status).toBe(409)
        expect((await send(atom.run_id!)).status).toBe(200)
        for (let i = 0; i < 300 && (steps.length < 2 || Collab.runtime().has(atom.id)); i++) await Bun.sleep(10)
        expect(steps).toHaveLength(2)
        expect(steps[1]).toContain("human steering")
        expect(Collab.get(exp.id).status).toBe("running")
        expect(Collab.get(atom.id)).toMatchObject({ active_children: 1, status: "blocked_on_children" })
        expect(SessionOwnership.current(atom.session_id)).toBeUndefined()
        expect(await (await CollabRoutes.request(`${path}/messages?kind=parent_instruction`)).json()).toMatchObject({
          messages: [{ status: "consumed", sender_agent_id: null, payload: { source: "human" } }],
        })
        expect(await (await CollabRoutes.request(`${path}/runs`)).json()).toMatchObject({
          runs: [{ id: atom.run_id, binding: "leased", steps: 2 }],
        })
      } finally {
        stream.mockRestore()
        CollabAutoWake.setEnabled(enabled)
      }
    },
  })
})
