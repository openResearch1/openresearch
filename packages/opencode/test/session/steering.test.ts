import { expect, spyOn, test } from "bun:test"

import { Bus } from "../../src/bus"
import { PermissionNext } from "../../src/permission/next"
import { Instance } from "../../src/project/instance"
import { SessionRoutes } from "../../src/server/routes/session"
import { Session } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { SessionOwnership } from "../../src/session/ownership"
import { SessionStatus } from "../../src/session/status"
import { tmpdir } from "../fixture/fixture"

for (const mode of ["tool", "urgent-tool", "final", "urgent", "stop"] as const) {
  test(`steering a human session: ${mode}`, async () => {
    const tool = mode === "tool" || mode === "urgent-tool"
    await using tmp = await tmpdir({ git: true, config: { permission: { read: "ask" } } })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const session = await Session.create({ title: "steering" })
        const post = (route: string, body: object) =>
          SessionRoutes().request(`/${session.id}/${route}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          })
        const ready = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const off = Bus.subscribe(PermissionNext.Event.Asked, ({ properties }) => {
          if (properties.sessionID !== session.id) return
          ready.resolve()
          void release.promise.then(() => PermissionNext.reply({ requestID: properties.id, reply: "once" }))
        })
        const calls: LLM.StreamInput[] = []
        const stream = spyOn(LLM, "stream").mockImplementation(async (input) => {
          if (input.small) return { text: Promise.resolve("title") } as unknown as LLM.StreamOutput
          calls.push(input)
          return {
            fullStream: (async function* () {
              yield { type: "start" }
              if (calls.length === 1 && tool) {
                const args = { filePath: tmp.path }
                const call = { toolName: "read", toolCallId: "read-1", input: args }
                yield { type: "tool-call", ...call }
                const output = await input.tools.read.execute!(args, {
                  toolCallId: call.toolCallId,
                  abortSignal: input.abort,
                  messages: [],
                })
                yield { type: "tool-result", ...call, output }
              } else if (calls.length === 1) {
                yield { type: "text-start" }
                yield { type: "text-delta", text: "partial answer" }
                ready.resolve()
                await release.promise
                input.abort.throwIfAborted()
                yield { type: "text-end" }
              }
              yield {
                type: "finish-step",
                finishReason: tool && calls.length === 1 ? "tool-calls" : "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              }
            })(),
          } as unknown as LLM.StreamOutput
        })
        try {
          const response = await post("message", {
            agent: "build",
            model: { providerID: "opencode", modelID: "kimi-k2.5-free" },
            parts: [{ type: "text", text: "original task" }],
          })
          const result = response.json()
          await ready.promise
          const status = SessionStatus.get(session.id)
          if (status.type !== "busy" || !status.steering) throw new Error("No active run")
          const runID = status.steering.runID
          const send = (text: string, priority = "normal", id = runID) =>
            post("prompt_async", {
              messageID: `msg_${text}`,
              steering: { runID: id, priority },
              agent: "plan",
              parts: [{ type: "text", text }],
            })
          expect((await send("stale", "urgent", "previous-run")).status).toBe(409)
          expect((await send("revision-one")).status).toBe(204)
          expect((await send("revision-one")).status).toBe(204)
          expect(calls[0].abort.aborted).toBe(false)
          expect((await send("revision-two", mode.startsWith("urgent") ? "urgent" : "normal")).status).toBe(204)
          expect(SessionStatus.get(session.id)).toMatchObject({ steering: { runID, pending: 2 } })
          expect(SessionOwnership.current(session.id)).toBe("human")
          expect(calls).toHaveLength(1)
          expect(calls[0].abort.aborted).toBe(mode === "urgent")
          if (mode === "urgent-tool") {
            await expect(
              calls[0].tools.read.execute!(
                { filePath: tmp.path },
                { toolCallId: "read-2", abortSignal: calls[0].abort, messages: [] },
              ),
            ).rejects.toThrow("Tool deferred")
          }
          if (mode === "stop") await post("abort", {})
          release.resolve()
          const reply = await result
          expect((await send("late")).status).toBe(409)
          expect(SessionStatus.get(session.id)).toEqual({ type: "idle" })
          expect(SessionOwnership.current(session.id)).toBeUndefined()
          if (mode === "stop") {
            expect(calls).toHaveLength(1)
            expect(JSON.stringify(await Session.messages({ sessionID: session.id }))).not.toContain("revision-one")
            return
          }
          expect(calls).toHaveLength(2)
          expect(calls[1].agent.name).toBe("build")
          expect(calls[1].user.clientMessageID).toBe("msg_revision-two")
          expect(calls[1].user.id).not.toBe("msg_revision-two")
          const history = await Session.messages({ sessionID: session.id })
          expect(
            history.flatMap(({ info }) => (info.role === "user" && info.clientMessageID ? [info.clientMessageID] : [])),
          ).toEqual(["msg_revision-one", "msg_revision-two"])
          expect(reply).toMatchObject({ info: { finish: "stop", parentID: calls[1].user.id } })
          const messages = JSON.stringify(calls[1].messages)
          expect(messages).toContain("original task")
          expect(messages).toContain(tool ? "<type>directory</type>" : "partial answer")
          expect(messages.match(/revision-\w+/g)).toEqual(["revision-one", "revision-two"])
        } finally {
          release.resolve()
          off()
          stream.mockRestore()
        }
      },
    })
  })
}
