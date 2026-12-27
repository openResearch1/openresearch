import z from "zod"

import { SessionOwnership } from "./ownership"
import type { SessionPrompt } from "./prompt"
import { SessionStatus } from "./status"

export namespace SessionSteering {
  export const Target = z.object({ runID: z.string(), priority: z.enum(["normal", "urgent"]) })
  export type Info = ReturnType<typeof create>

  // Only the owning loop can drain this queue. Its public ID is unrelated to the lease token.
  export function create(sessionID: string, abort: AbortSignal) {
    const runID = crypto.randomUUID()
    const seen = new Set<string>()
    const queue: Pick<SessionPrompt.PromptInput, "parts" | "messageID">[] = []
    let urgent = false
    let active: AbortController | undefined
    let executing = false

    function status() {
      return { runID, pending: queue.length }
    }

    function enqueue(target: z.infer<typeof Target>, input: Pick<SessionPrompt.PromptInput, "parts" | "messageID">) {
      const current = SessionStatus.get(sessionID)
      if (target.runID !== runID || current.type === "idle" || abort.aborted) return false
      if (!SessionOwnership.owns(sessionID, "human")) return false
      if (input.messageID && seen.has(input.messageID)) return true
      if (input.messageID) seen.add(input.messageID)
      // Keep the client ID for reconciliation, but allocate history IDs at the checkpoint.
      queue.push({ messageID: input.messageID, parts: input.parts.map((part) => ({ ...part, id: undefined })) })
      if (target.priority === "urgent") {
        urgent = true
        // The AI SDK passes the stream signal to tools too. Never kill an in-flight tool.
        if (!executing) active?.abort()
      }
      SessionStatus.set(sessionID, { ...current, steering: status() })
      return true
    }

    function stream() {
      const controller = new AbortController()
      active = controller
      executing = false
      // Input may arrive while assembling the request or waiting to retry it.
      if (queue.length) controller.abort()
      return {
        signal: controller.signal,
        close() {
          active = undefined
        },
      }
    }

    function tool(signal?: AbortSignal) {
      abort.throwIfAborted()
      signal?.throwIfAborted()
      if (urgent) throw new Error("Tool deferred: urgent steering pending. Re-evaluate at the next step.")
      executing = true
    }

    function drain() {
      urgent = false
      return queue.splice(0)
    }

    return { enqueue, status, stream, tool, drain, pending: () => queue.length > 0 }
  }
}
