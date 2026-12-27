import { and, count, desc, eq, inArray } from "drizzle-orm"

import { Bus } from "@/bus"
import { Instance } from "@/project/instance"
import { MessageV2 } from "@/session/message-v2"
import { Database } from "@/storage/db"
import { Log } from "@/util/log"
import { CollabAgentNode } from "./agent-node"
import { CollabMessageTable as inbox } from "./collab.sql"
import { CollabMessage } from "./message"
import { truncate } from "./return-parts"
import type { AgentInfo, ChildProgressPayload } from "./types"

export namespace CollabProgressHook {
  const log = Log.create({ service: "collab.progress" })
  const state = Instance.state(
    () =>
      Bus.subscribe(MessageV2.Event.Updated, (event) => {
        const msg = event.properties.info
        if (msg.role !== "assistant" || !msg.finish || !msg.time.completed || msg.summary) return
        const node = CollabAgentNode.loadBySessionId(msg.sessionID)
        if (
          !node?.parent_agent_id ||
          !node.run_id ||
          node.initiator !== "agent" ||
          !CollabAgentNode.isActive(node.status)
        )
          return
        void capture(node, msg.id).catch((error) => log.warn("progress failed", { error }))
      }),
    async (off) => off(),
  )

  export function ensure() {
    state()
  }

  async function capture(node: AgentInfo, id: string) {
    const parts = await MessageV2.parts(id)
    const tools = parts.flatMap((part) =>
      part.type === "tool" ? [{ name: part.tool, ok: part.state.status === "completed" }] : [],
    )
    const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n")
    report(node, { kind: "progress", text, tools, request: `step:${id}` })
  }

  export function report(
    node: AgentInfo,
    input: {
      kind: "attention" | "milestone" | "progress" | "stall"
      text: string
      tools?: ChildProgressPayload["tools"]
      request: string
    },
  ) {
    return Database.transaction((tx) => {
      const fresh = CollabAgentNode.tryLoad(node.id)
      if (
        !fresh?.parent_agent_id ||
        !fresh.run_id ||
        fresh.initiator !== "agent" ||
        !CollabAgentNode.isActive(fresh.status) ||
        fresh.error ||
        fresh.run_id !== node.run_id ||
        fresh.parent_agent_id !== node.parent_agent_id
      )
        return
      const run = and(
        eq(inbox.recipient_agent_id, fresh.parent_agent_id),
        eq(inbox.sender_agent_id, node.id),
        eq(inbox.run_id, fresh.run_id),
      )
      const existing = tx
        .select()
        .from(inbox)
        .where(and(run, eq(inbox.request_id, input.request)))
        .get()
      if (existing) return { id: existing.id, kind: existing.kind }
      const tools = input.tools ?? []
      const kind = (() => {
        // Explicit reports are durable callbacks. The inbox can batch them, but only
        // automatic observations may be reduced to status-only child_progress.
        if (input.kind === "milestone") return "child_milestone"
        if (input.kind === "attention") return "child_attention"
        const config = fresh.spec.policy?.supervision
        const attention = input.kind === "stall" || (config?.notify_on_error && tools.some((tool) => !tool.ok))
        if (!attention && config?.mode !== "active") return "child_progress"
        const where = and(run, inArray(inbox.kind, ["child_milestone", "child_attention"]))
        const last = tx
          .select({ time: inbox.time_created })
          .from(inbox)
          .where(attention ? and(where, eq(inbox.kind, "child_attention")) : where)
          .orderBy(desc(inbox.id))
          .limit(1)
          .get()
        if (last && Date.now() - last.time < (config?.min_interval_ms ?? 30000)) return "child_progress"
        if (tx.select({ n: count() }).from(inbox).where(where).get()!.n >= (config?.max_wakes_per_run ?? 20))
          return "child_progress"
        return attention ? "child_attention" : "child_milestone"
      })()
      const previous = tx
        .select({ data: inbox.payload_json })
        .from(inbox)
        .where(and(run, inArray(inbox.kind, ["child_progress", "child_attention", "child_milestone"])))
        .orderBy(desc(inbox.id))
        .limit(1)
        .get()?.data as ChildProgressPayload | undefined
      const turn = (previous?.turn ?? 0) + 1
      const payload: ChildProgressPayload = {
        runId: fresh.run_id,
        childAgentId: node.id,
        childName: node.name,
        turn,
        assistant_text: truncate(
          input.text || tools.map((tool) => `${tool.name}: ${tool.ok ? "ok" : "error"}`).join(", "),
        ),
        tools,
      }
      const id = CollabMessage.post({
        recipientAgentId: fresh.parent_agent_id,
        senderAgentId: node.id,
        runId: fresh.run_id,
        kind,
        requestId: input.request,
        payload,
      })
      if (id) return { id, kind }
    })
  }
}
