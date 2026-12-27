import { and, desc, eq, isNull, sql } from "drizzle-orm"

import { Database } from "@/storage/db"
import type { MessageV2 } from "@/session/message-v2"
import { CollabAgentTable, CollabRunTable } from "./collab.sql"
import type { AgentInfo } from "./types"

export namespace CollabRun {
  export function record(node: AgentInfo) {
    if (!node.run_id || !node.parent_agent_id) return
    const id = node.run_id
    const parent = node.parent_agent_id
    Database.use((db) => {
      const owner = db
        .select({ run: CollabAgentTable.run_id, spec: CollabAgentTable.spec_json })
        .from(CollabAgentTable)
        .where(eq(CollabAgentTable.id, parent))
        .get()
      const lifecycle = owner?.spec.metadata?.collabLifecycle
      const terminal = ["completed", "failed", "canceled"].includes(node.status)
      const fields = {
        status: node.status,
        ...(terminal
          ? {
              paused: false,
              time_ended: node.time_ended ?? Date.now(),
              summary: node.error?.message ?? node.result?.summary,
            }
          : {}),
      }
      db.insert(CollabRunTable)
        .values({
          id,
          agent_id: node.id,
          parent_agent_id: parent,
          parent_run_id: owner?.run ?? (typeof lifecycle === "string" ? lifecycle : null),
          binding: node.spec.policy?.detach_on_terminal ? "leased" : node.spec.metadata?.expId ? "attached" : "spawned",
          initiator: node.initiator ?? "agent",
          time_started: node.time_started ?? node.time_created,
          ...fields,
        })
        .onConflictDoUpdate({
          target: CollabRunTable.id,
          set: fields,
          setWhere: and(eq(CollabRunTable.agent_id, node.id), isNull(CollabRunTable.time_ended)),
        })
        .run()
    })
  }

  export function get(id: string) {
    return Database.use((db) => db.select().from(CollabRunTable).where(eq(CollabRunTable.id, id)).get())
  }

  export function list(agentId: string) {
    return Database.use((db) =>
      db
        .select()
        .from(CollabRunTable)
        .where(eq(CollabRunTable.agent_id, agentId))
        .orderBy(desc(CollabRunTable.time_started), desc(CollabRunTable.id))
        .limit(50)
        .all(),
    )
  }

  export function usage(id: string, message: MessageV2.Assistant) {
    const t = message.tokens
    Database.use((db) =>
      db
        .update(CollabRunTable)
        .set({
          steps: sql`${CollabRunTable.steps} + 1`,
          cost: sql`${CollabRunTable.cost} + ${message.cost}`,
          tokens: sql`${CollabRunTable.tokens} + ${t.total ?? t.input + t.output + t.reasoning + t.cache.read + t.cache.write}`,
        })
        .where(eq(CollabRunTable.id, id))
        .run(),
    )
  }
}
