import { expect, spyOn, test } from "bun:test"

import {
  Collab,
  CollabAgentNode,
  CollabAutoWake,
  CollabLoop,
  CollabMessage,
  CollabProgressHook,
} from "../../src/collab"
import { Identifier } from "../../src/id/id"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { ReportParentTool } from "../../src/tool/coordination"
import { tmpdir } from "../fixture/fixture"

const model = { providerID: "opencode", modelID: "kimi-k2.5-free" }

for (const busy of [false, true]) {
  test(`explicit reports reach the ${busy ? "busy delegated parent at its next step" : "sleeping root in one wake"}`, async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const enabled = CollabAutoWake.isEnabled()
        CollabAutoWake.setEnabled(false)
        const steps: string[] = []
        const ready = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const stream = spyOn(LLM, "stream").mockImplementation(async (input) => {
          if (input.small)
            return {
              text: Promise.resolve("title"),
              fullStream: (async function* () {})(),
            } as unknown as LLM.StreamOutput
          steps.push(JSON.stringify(input.messages))
          const first = busy && steps.length === 1
          return {
            fullStream: (async function* () {
              yield { type: "start" }
              if (first) {
                ready.resolve()
                await release.promise
              }
              yield {
                type: "finish-step",
                finishReason: first ? "tool-calls" : "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              }
              yield { type: "finish" }
            })(),
          } as unknown as LLM.StreamOutput
        })
        try {
          const root = await Collab.ensureRootFromSession((await Session.create({})).id, {
            name: "root",
            subagentType: "general",
            spec: { initialPrompt: "", model },
          })
          const parent = busy
            ? CollabAgentNode.create({
                id: Identifier.ascending("collab_agent"),
                sessionId: (await Session.create({})).id,
                projectId: root.project_id,
                parentAgentId: root.id,
                rootAgentId: root.id,
                name: "experiment",
                subagentType: "general",
                spec: { initialPrompt: "coordinate", model, policy: { progress_injection: "none" } },
              })
            : root
          const child = CollabAgentNode.create({
            id: Identifier.ascending("collab_agent"),
            sessionId: (await Session.create({})).id,
            projectId: root.project_id,
            parentAgentId: parent.id,
            rootAgentId: root.id,
            name: "resources",
            subagentType: "experiment_resource_prepare",
            status: "running",
            spec: {
              initialPrompt: "prepare",
              policy: busy
                ? { supervision: { mode: "active", max_wakes_per_run: 1, min_interval_ms: 60000 } }
                : undefined,
            },
          })
          // Simulate a legacy report already consumed as progress. Never upgrade or replay it.
          const old = CollabMessage.post({
            recipientAgentId: parent.id,
            senderAgentId: child.id,
            runId: child.run_id,
            kind: "child_progress",
            requestId: "report:legacy",
            payload: {
              childAgentId: child.id,
              childName: child.name,
              turn: 1,
              tools: [],
              assistant_text: "old-report",
            },
          })
          CollabMessage.post({ recipientAgentId: parent.id, kind: "user_input", payload: { text: "old turn" } })
          CollabMessage.ack(CollabMessage.drain(parent.id))
          if (!busy) CollabAgentNode.transition(parent.id, "blocked_on_children")
          CollabAutoWake.setEnabled(true)
          const loop = busy ? CollabLoop.start(parent.id) : undefined
          if (busy) await ready.promise

          const tool = await ReportParentTool.init()
          const send = (kind: "milestone" | "attention", message: string) =>
            tool.execute(
              { kind, message },
              {
                agent: child.subagent_type,
                sessionID: child.session_id,
                messageID: "msg_report",
                callID: message,
                messages: [],
                abort: new AbortController().signal,
                metadata: () => {},
                ask: async () => {},
              },
            )
          const reports = await Promise.all([
            send("milestone", "first-report"),
            send("milestone", "second-report"),
            send("attention", "first-alert"),
            send("attention", "second-alert"),
            send("milestone", "first-report"),
          ])
          expect(reports[0].metadata.id).toBe(reports[4].metadata.id)
          expect(reports.map((r) => r.metadata.kind)).toEqual([
            "child_milestone",
            "child_milestone",
            "child_attention",
            "child_attention",
            "child_milestone",
          ])
          CollabProgressHook.report(child, { kind: "progress", text: "automatic-step", request: "step:next" })
          release.resolve()
          await loop
          for (let i = 0; i < 300 && CollabMessage.hasOutstandingWakeMsg(parent.id); i++) await Bun.sleep(10)
          expect(CollabMessage.hasOutstandingWakeMsg(parent.id)).toBe(false)
          expect(steps).toHaveLength(busy ? 2 : 1)
          const parts = (await Session.messages({ sessionID: parent.session_id })).flatMap((msg) => msg.parts)
          const bodies = parts.flatMap((part) => (part.type === "collab_return" && part.body ? [part.body] : []))
          expect(bodies).toEqual(["first-report", "second-report", "first-alert", "second-alert"])
          for (const body of bodies) expect(steps.at(-1)!.split(body)).toHaveLength(2)
          expect(steps.at(-1)).not.toContain("automatic-step")
          expect(steps.at(-1)).not.toContain("old-report")
          expect(CollabMessage.list(parent.id).find((row) => row.id === old)).toMatchObject({
            kind: "child_progress",
            status: "consumed",
          })
          expect(Collab.get(parent.id).active_children).toBe(1)
        } finally {
          release.resolve()
          stream.mockRestore()
          CollabAutoWake.setEnabled(enabled)
        }
      },
    })
  }, 15000)
}
