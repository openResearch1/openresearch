import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"

import { and, asc, eq, sql } from "drizzle-orm"

import { Bus } from "@/bus"
import { Identifier } from "@/id/id"
import { Session } from "@/session"
import type { MessageV2 } from "@/session/message-v2"
import type { SessionOwnership } from "@/session/ownership"
import { Database } from "@/storage/db"
import { CollabAgentNode } from "./agent-node"
import { CollabMessageTable as inbox } from "./collab.sql"
import { CollabControl } from "./control"
import { CollabEvent } from "./events"
import { CollabMessage } from "./message"
import { CollabRun } from "./run"
import { InstructionSchema, type AgentInfo } from "./types"

// Execution context is private to the runner. Never accept a lease/token in the HTTP prompt schema.
export namespace CollabCheckpoint {
  const scope = new AsyncLocalStorage<ReturnType<typeof create>>()
  export class Paused extends Error {}

  export async function run<T>(node: AgentInfo, owner: SessionOwnership.Lease, fn: () => Promise<T>) {
    if (!node.parent_agent_id || !node.run_id || node.initiator !== "agent") return fn()
    const ctx = create(node, owner, node.run_id)
    const result = await scope.run(ctx, fn)
    ctx.finish()
    return result
  }

  export function current(session: string) {
    const ctx = scope.getStore()
    if (ctx?.session === session) return ctx
  }

  function create(node: AgentInfo, owner: SessionOwnership.Lease, run: string) {
    const generation = CollabAgentNode.generation(node.spec)
    const pending = and(
      eq(inbox.recipient_agent_id, node.id),
      eq(inbox.kind, "parent_instruction"),
      eq(inbox.status, "pending"),
    )
    const claimed = new Map<string, CollabMessage.Claim>()
    const submitted = new Set<string>()
    let executing = false
    let interrupt: AbortController | undefined

    function check() {
      const fresh = CollabAgentNode.tryLoad(node.id)
      if (
        !owner.valid() ||
        !fresh ||
        fresh.run_id !== run ||
        fresh.parent_agent_id !== node.parent_agent_id ||
        fresh.initiator !== "agent" ||
        fresh.error ||
        fresh.status !== "running" ||
        CollabAgentNode.generation(fresh.spec) !== generation ||
        CollabMessage.hasOutstanding(node.id, "cancel")
      )
        throw new DOMException("Run changed or canceled", "AbortError")
      if (CollabControl.paused(fresh)) throw new Paused()
    }

    function inject(user: MessageV2.User, visible: Set<string>) {
      return Database.transaction((tx) => {
        check()
        const rows = tx.select().from(inbox).where(pending).orderBy(asc(inbox.id)).limit(64).all()
        if (!rows.length) return false
        const parent = CollabAgentNode.tryLoad(node.parent_agent_id!)
        const id = Identifier.ascending("message")
        const now = Date.now()
        const claim = randomUUID()
        const valid = rows.flatMap((row) => {
          const parsed = InstructionSchema.safeParse(row.payload_json)
          if (
            !parsed.success ||
            row.run_id !== run ||
            !parent ||
            parsed.data.parentId !== parent.id ||
            !CollabAgentNode.isActive(parent.status) ||
            parent.error ||
            parsed.data.generation !== generation ||
            (parsed.data.source === "parent" &&
              (row.sender_agent_id !== parent.id || row.sender_run_id !== CollabControl.identity(parent)))
          ) {
            tx.update(inbox).set({ status: "dropped", time_updated: now }).where(eq(inbox.id, row.id)).run()
            return []
          }
          // A compaction can remove an injected-but-unsubmitted turn from the active context.
          const replay = row.delivery_id && (row.step_id || visible.has(row.id))
          const delivery = replay ? row.delivery_id : id
          tx.update(inbox)
            .set({
              status: "processing",
              claim_id: claim,
              delivery_id: delivery,
              time_updated: now,
              time_injected: row.time_injected ?? now,
            })
            .where(eq(inbox.id, row.id))
            .run()
          claimed.set(row.id, { id: row.id, claim_id: claim })
          if (row.step_id) submitted.add(row.id)
          if (replay) return [] // Recovery: the history write and delivery ID were committed together.
          return [{ row, payload: parsed.data }]
        })
        if (!valid.length) return false
        const info: MessageV2.User = {
          ...user,
          id,
          time: { created: now },
          summary: undefined,
          clientMessageID: undefined,
          initialPartCount: undefined,
        }
        Session.storeMessage(info)
        const base = { sessionID: node.session_id, messageID: id }
        for (const { row, payload } of valid) {
          Session.storePart({
            ...base,
            id: Identifier.ascending("part"),
            type: "collab_instruction",
            instructionID: row.id,
            runID: run,
            text: payload.text,
            priority: payload.priority,
            sender: row.sender_agent_id,
          })
          Database.effect(() =>
            Bus.publish(CollabEvent.Injected, { agentId: node.id, runId: run, messageId: row.id, deliveryId: id }),
          )
        }
        // Preserve CollabDelivery's lineage across instructions, subtasks and compaction.
        Session.storePart({
          ...base,
          id: Identifier.ascending("part"),
          type: "text",
          synthetic: true,
          ignored: true,
          text: "",
          metadata: { originMessageID: user.id },
        })
        return true
      })
    }

    function included(step: string, ids: string[]) {
      if (claimed.size === submitted.size) return
      const claims = ids.flatMap((id) => (submitted.has(id) ? [] : (claimed.get(id) ?? [])))
      if (!claims.length) return
      Database.transaction((tx) => {
        if (!owner.valid()) return
        for (const item of claims) {
          if (!item.claim_id) continue
          const row = tx
            .update(inbox)
            .set({ step_id: step })
            .where(
              and(
                eq(inbox.run_id, run),
                eq(inbox.status, "processing"),
                eq(inbox.id, item.id),
                eq(inbox.claim_id, item.claim_id),
              ),
            )
            .returning({ delivery: inbox.delivery_id })
            .get()
          if (!row?.delivery) continue
          submitted.add(item.id)
          Database.effect(() =>
            Bus.publish(CollabEvent.Injected, {
              agentId: node.id,
              runId: run,
              messageId: item.id,
              deliveryId: row.delivery!,
            }),
          )
        }
      })
    }

    // A crash during inference must still leave a wakeable message, even on a standalone continuation.
    function finish() {
      if (!claimed.size) return
      Database.transaction(() => {
        if (!owner.valid()) return
        const all = [...claimed.values()]
        CollabMessage.ack(all.filter((row) => submitted.has(row.id)))
        CollabMessage.retry(
          all.filter((row) => !submitted.has(row.id)),
          false,
        )
      })
    }

    function gate() {
      check()
      interrupt?.signal.throwIfAborted()
      if (urgent()) {
        throw new Error("Tool deferred: urgent steering pending. Re-evaluate at the next step.")
      }
    }

    function urgent() {
      return Database.use((db) =>
        db
          .select({ id: inbox.id })
          .from(inbox)
          .where(and(pending, eq(inbox.run_id, run), sql`json_extract(${inbox.payload_json}, '$.priority') = 'urgent'`))
          .limit(1)
          .get(),
      )
    }

    function stream() {
      executing = false
      const controller = new AbortController()
      interrupt = controller
      const off = Bus.subscribe(CollabEvent.Control, ({ properties }) => {
        if (properties.agentId !== node.id || properties.runId !== run || properties.action === "unpause" || executing)
          return
        controller.abort()
      })
      if (urgent() || CollabRun.get(run)?.paused) controller.abort()
      return {
        signal: controller.signal,
        close: () => {
          off()
          interrupt = undefined
        },
      }
    }

    return {
      session: node.session_id,
      run,
      inject,
      included,
      stream,
      gate,
      check,
      finish,
      retry: node.spec.policy?.on_fail === "retry_once",
      tool() {
        gate()
        executing = true
      },
      usage(message: MessageV2.Assistant) {
        CollabRun.usage(run, message)
      },
    }
  }
}
