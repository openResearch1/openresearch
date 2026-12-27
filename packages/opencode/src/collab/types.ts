import z from "zod"
import type { SessionPrompt } from "@/session/prompt"
import { collabAgentPhases, collabAgentStatuses, collabMsgKinds } from "./collab.sql"

export const CollabAgentStatusSchema = z.enum(collabAgentStatuses)
export type CollabAgentStatus = z.infer<typeof CollabAgentStatusSchema>

export const CollabAgentPhaseSchema = z.enum(collabAgentPhases)
export type CollabAgentPhase = z.infer<typeof CollabAgentPhaseSchema>

export const CollabMsgKindSchema = z.enum(collabMsgKinds)
export type CollabMsgKind = z.infer<typeof CollabMsgKindSchema>

export const RunInitiatorSchema = z.enum(["human", "agent"])
export type RunInitiator = z.infer<typeof RunInitiatorSchema>

export const WAKE_MESSAGE_KINDS: readonly CollabMsgKind[] = [
  "child_done",
  "child_failed",
  "child_waiting",
  "child_attention",
  "child_milestone",
  "parent_instruction",
  "remote_task_terminal",
  "scheduled_task_due",
  "cancel",
  "user_input",
]

export const DIRECT_MESSAGE_KINDS: readonly CollabMsgKind[] = [
  "session_remote_task_terminal",
  "session_scheduled_task_due",
]

export const InstructionSchema = z.object({
  text: z.string().trim().min(1).max(16384),
  source: z.enum(["parent", "human"]),
  priority: z.enum(["normal", "urgent"]),
  parentId: z.string(),
  generation: z.number(),
})
export type Instruction = z.infer<typeof InstructionSchema>

export const Supervision = z.object({
  mode: z.enum(["passive", "milestone", "active"]),
  min_interval_ms: z.number().int().min(1000).optional(),
  max_wakes_per_run: z.number().int().positive().optional(),
  notify_on_stall: z.boolean().optional(),
  notify_on_error: z.boolean().optional(),
})

export const ProgressInjectionSchema = z.enum(["none", "latest", "all"])
export type ProgressInjection = z.infer<typeof ProgressInjectionSchema>

export const OnFailSchema = z.enum(["fail_fast", "continue", "retry_once"])
export type OnFail = z.infer<typeof OnFailSchema>

export const AgentPolicySchema = z
  .object({
    on_fail: OnFailSchema.default("fail_fast").optional(),
    timeout_ms: z.number().int().positive().optional(),
    maxChildren: z.number().int().positive().optional(),
    progress_injection: ProgressInjectionSchema.default("latest").optional(),
    summarize: z.boolean().optional(),
    detach_on_terminal: z.boolean().optional(),
    supervision: Supervision.optional(),
  })
  .meta({ ref: "CollabAgentPolicy" })
export type AgentPolicy = z.infer<typeof AgentPolicySchema>

export const AgentSpecSchema = z
  .object({
    initialPrompt: z.string(),
    model: z
      .object({
        providerID: z.string(),
        modelID: z.string(),
      })
      .optional(),
    serviceTier: z.enum(["default", "priority"]).optional(),
    policy: AgentPolicySchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ ref: "CollabAgentSpec" })
export type AgentSpec = z.infer<typeof AgentSpecSchema>

export const AgentResultSchema = z
  .object({
    summary: z.string().optional(),
    result: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ ref: "CollabAgentResult" })
export type AgentResult = z.infer<typeof AgentResultSchema>

export const AgentErrorSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    detail: z.string().optional(),
  })
  .meta({ ref: "CollabAgentError" })
export type AgentError = z.infer<typeof AgentErrorSchema>

export const ChildDonePayloadSchema = z.object({
  runId: z.string().optional(),
  childAgentId: z.string(),
  childName: z.string(),
  summary: z.string(),
  result: z.record(z.string(), z.unknown()).optional(),
})
export type ChildDonePayload = z.infer<typeof ChildDonePayloadSchema>

export const ChildFailedPayloadSchema = z.object({
  runId: z.string().optional(),
  childAgentId: z.string(),
  childName: z.string(),
  reason: z.enum(["error", "canceled", "timeout"]),
  message: z.string(),
  detail: z.string().optional(),
})
export type ChildFailedPayload = z.infer<typeof ChildFailedPayloadSchema>

export const ChildWaitingPayloadSchema = z.object({
  runId: z.string().optional(),
  childAgentId: z.string(),
  childName: z.string(),
  childSessionId: z.string(),
  workflowInstanceId: z.string().optional(),
  waitMessageId: z.string().optional(),
  reason: z.string().optional(),
  message: z.string().optional(),
})
export type ChildWaitingPayload = z.infer<typeof ChildWaitingPayloadSchema>

export const ChildProgressPayloadSchema = z.object({
  runId: z.string().optional(),
  childAgentId: z.string(),
  childName: z.string(),
  turn: z.number().int().nonnegative(),
  assistant_text: z.string(),
  tools: z
    .array(
      z.object({
        name: z.string(),
        ok: z.boolean(),
      }),
    )
    .default([]),
})
export type ChildProgressPayload = z.infer<typeof ChildProgressPayloadSchema>

export const RemoteTaskTerminalPayloadSchema = z.object({
  taskId: z.string(),
  expId: z.string(),
  remoteServerId: z.string().nullable().optional(),
  kind: z.enum(["resource_download", "experiment_run", "env_setup"]),
  title: z.string(),
  status: z.enum(["finished", "failed", "crashed", "canceled"]),
  logPath: z.string().nullable(),
  errorMessage: z.string().nullable(),
})
export type RemoteTaskTerminalPayload = z.infer<typeof RemoteTaskTerminalPayloadSchema>

export const ScheduledTaskDuePayloadSchema = z.object({
  scheduledTaskId: z.string(),
  dueAt: z.number(),
  prompt: z.string(),
})
export type ScheduledTaskDuePayload = z.infer<typeof ScheduledTaskDuePayloadSchema>

export const CancelPayloadSchema = z.object({
  reason: z.string(),
  initiator: z.enum(["parent", "user", "system", "sibling"]),
})
export type CancelPayload = z.infer<typeof CancelPayloadSchema>

export const UserInputPayloadSchema = z.object({
  text: z.string(),
  messageId: z.string().optional(),
  model: z
    .object({
      providerID: z.string(),
      modelID: z.string(),
    })
    .optional(),
})
export type UserInputPayload = z.infer<typeof UserInputPayloadSchema> & {
  prompt?: Omit<SessionPrompt.PromptInput, "sessionID">
}

export const SystemPayloadSchema = z.object({
  event: z.enum(["timeout", "retry", "resource_reclaim"]),
  detail: z.string().optional(),
})
export type SystemPayload = z.infer<typeof SystemPayloadSchema>

export type CollabPayload =
  | { kind: "parent_instruction"; data: Instruction }
  | { kind: "child_attention" | "child_milestone"; data: ChildProgressPayload }
  | { kind: "child_done"; data: ChildDonePayload }
  | { kind: "child_failed"; data: ChildFailedPayload }
  | { kind: "child_waiting"; data: ChildWaitingPayload }
  | { kind: "child_progress"; data: ChildProgressPayload }
  | { kind: "remote_task_terminal"; data: RemoteTaskTerminalPayload }
  | { kind: "session_remote_task_terminal"; data: RemoteTaskTerminalPayload }
  | { kind: "scheduled_task_due"; data: ScheduledTaskDuePayload }
  | { kind: "session_scheduled_task_due"; data: ScheduledTaskDuePayload }
  | { kind: "cancel"; data: CancelPayload }
  | { kind: "user_input"; data: UserInputPayload }
  | { kind: "system"; data: SystemPayload }

export const AgentInfoSchema = z
  .object({
    id: z.string(),
    session_id: z.string(),
    parent_agent_id: z.string().nullable(),
    name: z.string(),
    project_id: z.string(),
    root_agent_id: z.string(),
    run_id: z.string().nullable(),
    initiator: RunInitiatorSchema.nullable(),
    subagent_type: z.string(),
    status: CollabAgentStatusSchema,
    phase: CollabAgentPhaseSchema,
    spec: AgentSpecSchema,
    result: AgentResultSchema.nullable(),
    error: AgentErrorSchema.nullable(),
    active_children: z.number().int().nonnegative(),
    spawned_total: z.number().int().nonnegative(),
    time_created: z.number(),
    time_updated: z.number(),
    time_started: z.number().nullable(),
    time_ended: z.number().nullable(),
  })
  .meta({ ref: "CollabAgent" })
export type AgentInfo = z.infer<typeof AgentInfoSchema>

export const MessageInfoSchema = z
  .object({
    id: z.string(),
    recipient_agent_id: z.string(),
    sender_agent_id: z.string().nullable(),
    sender_run_id: z.string().nullable(),
    recipient_run_id: z.string().nullable(),
    delivery_id: z.string().nullable(),
    time_injected: z.number().nullable(),
    step_id: z.string().nullable(),
    run_id: z.string().nullable(),
    kind: CollabMsgKindSchema,
    payload: z.unknown(),
    status: z.enum(["pending", "processing", "consumed", "dropped"]),
    time_created: z.number(),
    time_updated: z.number(),
    time_consumed: z.number().nullable(),
  })
  .meta({ ref: "CollabMessage" })
export type MessageInfo = z.infer<typeof MessageInfoSchema>

export const RunSchema = z
  .object({
    id: z.string(),
    agent_id: z.string(),
    parent_agent_id: z.string(),
    parent_run_id: z.string().nullable(),
    binding: z.enum(["spawned", "leased", "attached"]),
    initiator: RunInitiatorSchema,
    paused: z.boolean(),
    status: CollabAgentStatusSchema,
    time_started: z.number(),
    time_ended: z.number().nullable(),
    summary: z.string().nullable(),
    steps: z.number(),
    tokens: z.number(),
    cost: z.number(),
  })
  .meta({ ref: "CollabRun" })
