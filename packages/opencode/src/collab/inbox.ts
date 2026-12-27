import type { CollabMessage } from "./message"
import {
  buildChildDonePart,
  buildChildFailedPart,
  buildChildProgressPart,
  buildChildWaitingPart,
  buildReport,
  buildRemoteTaskTerminalPart,
  buildScheduledTaskDuePart,
  type PromptPartDraft,
} from "./return-parts"
import type {
  AgentInfo,
  CancelPayload,
  ChildDonePayload,
  ChildFailedPayload,
  ChildProgressPayload,
  ChildWaitingPayload,
  ProgressInjection,
  RemoteTaskTerminalPayload,
  ScheduledTaskDuePayload,
  UserInputPayload,
} from "./types"

export namespace CollabInbox {
  export function collapse(msgs: ChildProgressPayload[], strategy: ProgressInjection) {
    if (strategy === "none") return []
    if (strategy === "all") return msgs
    const latest = new Map<string, ChildProgressPayload>()
    for (const p of msgs) {
      const prev = latest.get(p.childAgentId)
      if (!prev || p.runId !== prev.runId || p.turn >= prev.turn) latest.set(p.childAgentId, p)
    }
    return [...latest.values()]
  }

  // Root and delegated runners differ in lifecycle, not in how callbacks are interpreted.
  export function plan(node: AgentInfo, msgs: CollabMessage.Row[]) {
    let cancel: CancelPayload | undefined
    let failed: ChildFailedPayload | undefined
    let messageID: string | undefined
    let user: UserInputPayload | undefined
    const parts: PromptPartDraft[] = []
    const progress: ChildProgressPayload[] = []
    for (const m of msgs) {
      const payload = m.payload_json
      const delivery = (payload as { deliveryMessageId?: unknown })?.deliveryMessageId
      if (!messageID && typeof delivery === "string") messageID = delivery
      switch (m.kind) {
        case "cancel":
          cancel = payload as CancelPayload
          break
        case "child_done":
          parts.push(buildChildDonePart(payload as ChildDonePayload))
          break
        case "child_waiting":
          parts.push(buildChildWaitingPart(payload as ChildWaitingPayload))
          break
        case "child_failed": {
          const p = payload as ChildFailedPayload
          if ((node.spec.policy?.on_fail ?? "fail_fast") === "fail_fast" && p.reason !== "canceled") failed = p
          else parts.push(buildChildFailedPart(p))
          break
        }
        case "child_milestone":
        case "child_attention":
          parts.push(buildReport(m.kind, payload as ChildProgressPayload))
          break
        case "child_progress":
          progress.push(payload as ChildProgressPayload)
          break
        case "remote_task_terminal":
          parts.push(buildRemoteTaskTerminalPart(payload as RemoteTaskTerminalPayload))
          break
        case "scheduled_task_due":
          parts.push(buildScheduledTaskDuePart(payload as ScheduledTaskDuePayload))
          break
        case "user_input":
          user = payload as UserInputPayload
          messageID = user.messageId ?? messageID
          if (!user.prompt || !node.parent_agent_id) parts.push({ type: "text", text: user.text })
          break
      }
    }
    for (const p of collapse(progress, node.spec.policy?.progress_injection ?? "latest"))
      parts.push(buildChildProgressPart(p))
    return { parts, cancel, failed, user, messageID }
  }
}
