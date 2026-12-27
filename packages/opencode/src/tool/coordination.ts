import z from "zod"

import { Collab, CollabAgentNode, CollabProgressHook } from "@/collab"
import { CollabControl } from "@/collab/control"
import { ExperimentAgent } from "@/research/experiment-agent"
import { AtomTable, ExperimentTable } from "@/research/research.sql"
import { and, Database, eq } from "@/storage/db"
import { Tool } from "./tool"

const target = z.object({
  agent_id: z.string(),
  run_id: z.string().optional().describe("Use the run_id returned by delegation to reject stale instructions"),
})

async function authorize(ctx: Tool.Context, params: z.infer<typeof target>, permission: string) {
  const parent = Collab.getBySession(ctx.sessionID)
  const child = Collab.tryGet(params.agent_id)
  if (!parent || !child || child.parent_agent_id !== parent.id)
    throw new Error("Only the current direct parent may control this agent")
  if (params.run_id && params.run_id !== child.run_id) throw new Error("Run changed")
  const snapshot = CollabControl.target(child)
  await ctx.ask({ permission, patterns: [child.id], always: ["*"], metadata: params })
  ctx.abort.throwIfAborted()
  return { ...snapshot, source: "parent" as const, sessionID: ctx.sessionID, run: CollabControl.identity(parent) }
}

export const SteerAgentTool = Tool.define("steer_agent", async () => ({
  description:
    "Adjust a running or blocked direct child, including a leased Atom or attached Experiment. Keeps the same run and model. Normal delivery is before its next inference; urgent requests stop interruptible generation and defer new tools. Already started operations can continue. Use resume_agent for child_waiting. Do not poll.",
  parameters: target.extend({
    message: z.string().trim().min(1).max(16384),
    priority: z.enum(["normal", "urgent"]).optional(),
  }),
  async execute(params, ctx) {
    const actor = await authorize(ctx, params, "steer_agent")
    const result = Collab.steer({
      ...actor,
      message: params.message,
      priority: params.priority,
      requestId: `steer:${ctx.messageID}:${ctx.callID}`,
    })
    return { title: "steer_agent", metadata: result, output: JSON.stringify(result) }
  },
}))

export const PauseAgentTool = Tool.define("pause_agent", async () => ({
  description:
    "Pause or unpause a direct child at a safe checkpoint, keeping the same run. Does not pause external jobs or extend deadlines. Use only for an explicit hold or release.",
  parameters: target.extend({ paused: z.boolean() }),
  async execute(params, ctx) {
    const actor = await authorize(ctx, params, "pause_agent")
    const result = Collab.pause({ ...actor, paused: params.paused })
    const metadata = { run_id: result.id, agent_id: result.agent_id, paused: result.paused }
    return { title: "pause_agent", metadata, output: JSON.stringify(metadata) }
  },
}))

export const ReportParentTool = Tool.define("report_parent", async () => ({
  description:
    "Report a material milestone or a non-blocking decision needing attention to your direct parent. Each report queues its full message for the parent. Keep working. Avoid routine status, acknowledgements and final answers.",
  parameters: z.object({ kind: z.enum(["milestone", "attention"]), message: z.string().trim().min(1).max(8192) }),
  async execute(params, ctx) {
    const node = Collab.getBySession(ctx.sessionID)
    if (!node?.parent_agent_id || node.initiator !== "agent") throw new Error("Not an agent-delegated run")
    await ctx.ask({ permission: "report_parent", patterns: [node.parent_agent_id], always: ["*"], metadata: params })
    ctx.abort.throwIfAborted()
    const result = CollabProgressHook.report(node, {
      kind: params.kind,
      text: params.message,
      request: `report:${ctx.messageID}:${ctx.callID}`,
    })
    if (!result) throw new Error("Delegation ended before report")
    return { title: "report_parent", metadata: result, output: JSON.stringify(result) }
  },
}))

export const DelegateExperimentTool = Tool.define("delegate_experiment", async () => ({
  description:
    "From an Atom session, start a focused validation run on its existing idle or finished Experiment. Reuses its worktree and history. Use steer_agent for ongoing work. End your turn and await the callback.",
  parameters: z.object({ exp_id: z.string().min(1), prompt: z.string().trim().min(1) }),
  async execute(params, ctx) {
    const owns = () =>
      Database.use((db) =>
        db
          .select({ id: AtomTable.atom_id })
          .from(AtomTable)
          .innerJoin(ExperimentTable, eq(AtomTable.atom_id, ExperimentTable.atom_id))
          .where(and(eq(ExperimentTable.exp_id, params.exp_id), eq(AtomTable.session_id, ctx.sessionID)))
          .get(),
      )
    if (!owns()) throw new Error("Only the bound Atom may delegate this experiment")
    await ctx.ask({ permission: "delegate_experiment", patterns: [params.exp_id], always: ["*"], metadata: params })
    const attached = await ExperimentAgent.attach(params.exp_id)
    const parent = Collab.getBySession(ctx.sessionID)
    const child = attached.agentId && Collab.tryGet(attached.agentId)
    if (!parent || !child || attached.status !== "attached" || child.parent_agent_id !== parent.id || !owns())
      throw new Error("Experiment is not attached to this Atom")
    if (CollabAgentNode.isActive(child.status))
      throw new Error("Experiment already active; use steer_agent or answer child_waiting with resume_agent")
    ctx.abort.throwIfAborted()
    const model = ctx.extra?.model
    const info = await Collab.resume({
      agentId: child.id,
      prompt: params.prompt,
      expectedParentAgentId: parent.id,
      expectedGeneration: CollabAgentNode.generation(child.spec),
      expectedRunId: child.run_id,
      expectedActive: false,
      caller: { sessionID: ctx.sessionID, run: CollabControl.identity(parent) },
      model: model?.providerID && model.id ? { providerID: model.providerID, modelID: model.id } : undefined,
    })
    const metadata = {
      exp_id: params.exp_id,
      agent_id: child.id,
      session_id: child.session_id,
      run_id: info.run_id,
      status: info.status,
    }
    return { title: "delegate_experiment", metadata, output: JSON.stringify(metadata) }
  },
}))
