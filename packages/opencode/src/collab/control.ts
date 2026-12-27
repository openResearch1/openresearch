import { and, eq, isNull } from "drizzle-orm"

import { Bus } from "@/bus"
import { Instance } from "@/project/instance"
import { SessionOwnership } from "@/session/ownership"
import { SessionTable } from "@/session/session.sql"
import { SessionDeletionTable } from "@/session/deletion.sql"
import { Database } from "@/storage/db"
import { CollabAgentNode } from "./agent-node"
import { CollabRunTable } from "./collab.sql"
import { CollabEvent } from "./events"
import { CollabMessage } from "./message"
import { CollabRun } from "./run"
import { InstructionSchema, type AgentInfo } from "./types"

export namespace CollabControl {
  export type Target = {
    agentId: string
    runId: string
    parentId: string
    generation: number
  }
  export type Actor = { source: "human" } | { source: "parent"; sessionID: string; run: string | null }

  export function target(node: AgentInfo): Target {
    if (!node.parent_agent_id || !node.run_id) throw new Error("No active delegated run")
    return {
      agentId: node.id,
      runId: node.run_id,
      parentId: node.parent_agent_id,
      generation: CollabAgentNode.generation(node.spec),
    }
  }

  export function identity(node: AgentInfo) {
    return node.run_id ?? CollabAgentNode.lifecycle(node.spec) ?? null
  }

  // A writer may enqueue under the executor's lease, but may never take over the session.
  function check(input: Target & Actor) {
    const node = CollabAgentNode.load(input.agentId)
    const parent = CollabAgentNode.load(input.parentId)
    if (
      node.project_id !== Instance.project.id ||
      parent.project_id !== node.project_id ||
      node.parent_agent_id !== parent.id ||
      node.root_agent_id !== parent.root_agent_id ||
      node.run_id !== input.runId ||
      CollabAgentNode.generation(node.spec) !== input.generation ||
      (input.source === "parent" && (parent.session_id !== input.sessionID || identity(parent) !== input.run))
    )
      throw new Error("Not the current direct parent or run changed")
    if (
      !CollabAgentNode.isActive(parent.status) ||
      parent.error ||
      node.error ||
      !CollabAgentNode.isActive(node.status) ||
      CollabMessage.hasOutstanding(node.id, "cancel") ||
      CollabMessage.hasOutstanding(parent.id, "cancel")
    )
      throw new Error("Run inactive or terminating")
    if (node.initiator !== "agent" || SessionOwnership.current(node.session_id) === "human")
      throw new Error("Human-controlled session")
    if (node.status === "waiting_interaction") throw new Error("Use resume_agent to answer the pending interaction")
    if (node.subagent_type === "reviewer" && input.source === "parent")
      throw new Error("Reviewer assessment is independent")
    const available = Database.use((db) =>
      db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .leftJoin(SessionDeletionTable, eq(SessionDeletionTable.session_id, SessionTable.id))
        .where(
          and(
            eq(SessionTable.id, node.session_id),
            isNull(SessionTable.time_archived),
            isNull(SessionDeletionTable.session_id),
          ),
        )
        .get(),
    )
    if (!available) throw new Error("Session unavailable")
    return { node, parent }
  }

  export function steer(
    input: Target & Actor & { message: string; priority?: "normal" | "urgent"; requestId?: string },
  ) {
    return Database.transaction(() => {
      const { node, parent } = check(input)
      const payload = InstructionSchema.parse({
        text: input.message,
        source: input.source,
        priority: input.priority ?? "normal",
        parentId: parent.id,
        generation: input.generation,
      })
      const id = CollabMessage.post({
        recipientAgentId: node.id,
        senderAgentId: input.source === "parent" ? parent.id : null,
        senderRunId: input.source === "parent" ? input.run : null,
        runId: input.runId,
        expectedRunId: input.runId,
        expectedParentAgentId: parent.id,
        expectedErrorCode: null,
        requestId: input.requestId,
        kind: "parent_instruction",
        payload,
      })
      if (!id) throw new Error("Instruction rejected: run changed")
      return {
        agent_id: node.id,
        run_id: input.runId,
        message_id: id,
        delivery: "queued" as const,
        agent_status: node.status,
      }
    })
  }

  export function pause(input: Target & Actor & { paused: boolean }) {
    return Database.transaction((tx) => {
      const { node } = check(input)
      CollabRun.record(node)
      const row = tx
        .update(CollabRunTable)
        .set({ paused: input.paused })
        .where(
          and(
            eq(CollabRunTable.id, input.runId),
            eq(CollabRunTable.agent_id, node.id),
            isNull(CollabRunTable.time_ended),
          ),
        )
        .returning()
        .get()
      if (!row) throw new Error("Run changed")
      Database.effect(() =>
        Bus.publish(CollabEvent.Control, {
          agentId: node.id,
          runId: input.runId,
          action: input.paused ? "pause" : "unpause",
        }),
      )
      return row
    })
  }

  export function paused(node: AgentInfo) {
    return (
      !!node.run_id &&
      !node.error &&
      !!CollabRun.get(node.run_id)?.paused &&
      !CollabMessage.hasOutstanding(node.id, "cancel")
    )
  }
}
