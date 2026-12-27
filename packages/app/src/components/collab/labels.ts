import type { CollabAgent } from "@opencode-ai/sdk/v2/client"

export function tone(status: CollabAgent["status"]) {
  if (status === "running") return "var(--syntax-info)"
  if (status === "blocked_on_children" || status === "waiting_interaction") return "var(--syntax-warning)"
  if (status === "completed") return "var(--syntax-success)"
  if (status === "failed") return "var(--syntax-critical)"
  return "var(--text-weak)"
}

export const statuses = {
  idle: "session.collab.pending",
  pending: "session.experiment.status.pending",
  running: "session.collab.running",
  blocked_on_children: "session.collab.blocked",
  waiting_interaction: "session.collab.input",
  completed: "session.workflow.completed",
  canceled: "session.workflow.cancelled",
  failed: "session.workflow.failed",
} as const satisfies Record<CollabAgent["status"], string>
