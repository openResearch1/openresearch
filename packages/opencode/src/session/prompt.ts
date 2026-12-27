import path from "path"
import os from "os"
import fs from "fs/promises"
import z from "zod"
import { Filesystem } from "../util/filesystem"
import { Identifier } from "../id/id"
import { MessageV2 } from "./message-v2"
import { Log } from "../util/log"
import { SessionRevert } from "./revert"
import { Session } from "."
import { Agent } from "../agent/agent"
import { Provider } from "../provider/provider"
import { type JSONSchema7, type Tool as AITool, type ToolExecutionOptions, tool, jsonSchema, asSchema } from "ai"
import { SessionCompaction } from "./compaction"
import { Instance } from "../project/instance"
import { Bus } from "../bus"
import { ProviderTransform } from "../provider/transform"
import { SystemPrompt } from "./system"
import { InstructionPrompt } from "./instruction"
import { Plugin } from "../plugin"
import PROMPT_PLAN from "../session/prompt/plan.txt"
import BUILD_SWITCH from "../session/prompt/build-switch.txt"
import EXPERIMENT_SWITCH from "../session/prompt/experiment-switch.txt"
import MAX_STEPS from "../session/prompt/max-steps.txt"
import WORKFLOW_NUDGE from "../session/prompt/workflow-nudge.txt"
import { defer } from "../util/defer"
import { ToolRegistry } from "../tool/registry"
import { MCP } from "../mcp"
import { LSP } from "../lsp"
import { ReadTool } from "../tool/read"
import { FileTime } from "../file/time"
import { Flag } from "../flag/flag"
import { ulid } from "ulid"
import { spawn } from "child_process"
import { Command } from "../command"
import { $, fileURLToPath, pathToFileURL } from "bun"
import { ConfigMarkdown } from "../config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/util/error"
import { fn } from "@/util/fn"
import { SessionProcessor } from "./processor"
import { TaskTool } from "@/tool/task"
import { Tool } from "@/tool/tool"
import { PermissionNext } from "@/permission/next"
import { SessionStatus } from "./status"
import { SessionOwnership } from "./ownership"
import { SessionSteering } from "./steering"
import { LLM } from "./llm"
import { iife } from "@/util/iife"
import { Shell } from "@/shell/shell"
import { Truncate } from "@/tool/truncation"
import { assertExperimentReady } from "./experiment-guard"
import { Workflow } from "@/workflow"
import { Collab } from "@/collab"
import { CollabAgentNode } from "@/collab/agent-node"
import { CollabCheckpoint } from "@/collab/checkpoint"
import { SshTool } from "@/tool/ssh"
import { ExperimentRemoteTaskStartTool } from "@/tool/experiment-remote-task"
import { Database } from "@/storage/db"
import { ExperimentTable, RemoteServerTable } from "@/research/research.sql"
import { normalizeRemoteServerConfig, remoteServerLabel } from "@/research/remote-server"
import { Research } from "@/research/research"
import { ResearchSessionAgent } from "@/research/session-agent"
import { eq } from "drizzle-orm"
import { ExperimentWorkspace } from "./experiment-workspace"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

export namespace SessionPrompt {
  const log = Log.create({ service: "session.prompt" })

  export class ModelUnavailableError extends Error {
    constructor() {
      super("No available model can resume this session. The agent remains recoverable and can be resumed later.")
    }
  }

  const state = Instance.state(
    () => {
      const data: Record<
        string,
        {
          abort: AbortController
          steering?: SessionSteering.Info
          callbacks: {
            resolve(input: MessageV2.WithParts): void
            reject(reason?: any): void
          }[]
        }
      > = {}
      return data
    },
    async (current) => {
      for (const item of Object.values(current)) {
        item.abort.abort()
      }
    },
  )

  export function assertNotBusy(sessionID: string) {
    const match = state()[sessionID]
    if (match) throw new Session.BusyError(sessionID)
  }

  export const PromptInput = z.object({
    sessionID: Identifier.schema("session"),
    messageID: Identifier.schema("message").optional(),
    model: z
      .object({
        providerID: z.string(),
        modelID: z.string(),
      })
      .optional(),
    agent: z.string().optional(),
    noReply: z.boolean().optional(),
    tools: z
      .record(z.string(), z.boolean())
      .optional()
      .describe(
        "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
      ),
    format: MessageV2.Format.optional(),
    system: z.string().optional(),
    variant: z.string().optional(),
    serviceTier: z.enum(["default", "priority"]).optional(),
    parts: z.array(
      z.discriminatedUnion("type", [
        MessageV2.TextPart.omit({
          messageID: true,
          sessionID: true,
        })
          .partial({
            id: true,
          })
          .meta({
            ref: "TextPartInput",
          }),
        MessageV2.FilePart.omit({
          messageID: true,
          sessionID: true,
        })
          .partial({
            id: true,
          })
          .meta({
            ref: "FilePartInput",
          }),
        MessageV2.AgentPart.omit({
          messageID: true,
          sessionID: true,
        })
          .partial({
            id: true,
          })
          .meta({
            ref: "AgentPartInput",
          }),
        MessageV2.SubtaskPart.omit({
          messageID: true,
          sessionID: true,
        })
          .partial({
            id: true,
          })
          .meta({
            ref: "SubtaskPartInput",
          }),
        MessageV2.CollabReturnPart.omit({
          messageID: true,
          sessionID: true,
        })
          .partial({
            id: true,
          })
          .meta({
            ref: "CollabReturnPartInput",
          }),
      ]),
    ),
  })
  export type PromptInput = z.infer<typeof PromptInput>

  export function steer(
    sessionID: string,
    target: z.infer<typeof SessionSteering.Target>,
    input: Pick<PromptInput, "parts" | "messageID">,
  ) {
    return state()[sessionID]?.steering?.enqueue(target, input) ?? false
  }

  export const prompt = fn(PromptInput, async (input) => {
    const session = await Session.get(input.sessionID)
    input = { ...input, agent: await ResearchSessionAgent.resolve(input) }
    await SessionRevert.cleanup(session)

    // assert experiment ready
    try {
      await assertExperimentReady(input.sessionID)
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e)
      const userMessage = await createUserMessage(input)
      const agent = await Agent.get(input.agent ?? (await Agent.defaultAgent()))
      const model = input.model ?? agent.model ?? (await lastModel(input.sessionID))
      const assistantMessage: MessageV2.Assistant = {
        id: Identifier.ascending("message"),
        role: "assistant",
        sessionID: input.sessionID,
        parentID: userMessage.info.id,
        mode: agent.name,
        agent: agent.name,
        modelID: model.modelID,
        providerID: model.providerID,
        variant: userMessage.info.variant,
        serviceTier: userMessage.info.serviceTier,
        path: {
          cwd: Instance.directory,
          root: Instance.worktree,
        },
        cost: 0,
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        time: {
          created: Date.now(),
          completed: Date.now(),
        },
        error: new NamedError.Unknown({ message: errMsg }).toObject(),
      }
      await Session.updateMessage(assistantMessage)
      Bus.publish(Session.Event.Error, {
        sessionID: input.sessionID,
        error: assistantMessage.error,
      })
      return { info: assistantMessage, parts: [] }
    }

    const message = await createUserMessage(input)
    Collab.model(input.sessionID, message.info.model)
    if (message.info.serviceTier) Collab.serviceTier(input.sessionID, message.info.serviceTier)
    const text = input.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n\n")
    Workflow.autoResume({
      sessionID: input.sessionID,
      userMessageID: message.info.id,
      userMessage: text,
    })
    await Session.touch(input.sessionID)

    // this is backwards compatibility for allowing `tools` to be specified when
    // prompting
    const permissions: PermissionNext.Ruleset = []
    for (const [tool, enabled] of Object.entries(input.tools ?? {})) {
      permissions.push({
        permission: tool,
        action: enabled ? "allow" : "deny",
        pattern: "*",
      })
    }
    if (permissions.length > 0) {
      session.permission = permissions
      await Session.setPermission({ sessionID: session.id, permission: permissions })
    }

    if (input.noReply === true) {
      return message
    }

    return loop({ sessionID: input.sessionID, steerable: message.info.format?.type !== "json_schema" })
  })

  export async function resolvePromptParts(template: string): Promise<PromptInput["parts"]> {
    const parts: PromptInput["parts"] = [
      {
        type: "text",
        text: template,
      },
    ]
    const files = ConfigMarkdown.files(template)
    const seen = new Set<string>()
    await Promise.all(
      files.map(async (match) => {
        const name = match[1]
        if (seen.has(name)) return
        seen.add(name)
        const filepath = name.startsWith("~/")
          ? path.join(os.homedir(), name.slice(2))
          : path.resolve(Instance.worktree, name)

        const stats = await fs.stat(filepath).catch(() => undefined)
        if (!stats) {
          const agent = await Agent.get(name)
          if (agent) {
            parts.push({
              type: "agent",
              name: agent.name,
            })
          }
          return
        }

        if (stats.isDirectory()) {
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: "application/x-directory",
          })
          return
        }

        parts.push({
          type: "file",
          url: pathToFileURL(filepath).href,
          filename: name,
          mime: "text/plain",
        })
      }),
    )
    return parts
  }

  function start(sessionID: string) {
    const s = state()
    if (s[sessionID]) return
    const controller = new AbortController()
    s[sessionID] = {
      abort: controller,
      callbacks: [],
    }
    return controller.signal
  }

  function resume(sessionID: string) {
    const s = state()
    if (!s[sessionID]) return

    return s[sessionID].abort.signal
  }

  export function cancel(sessionID: string, signal?: AbortSignal) {
    log.info("cancel", { sessionID })
    const s = state()
    const match = s[sessionID]
    if (signal && match?.abort.signal !== signal) return
    if (!match) {
      SessionStatus.set(sessionID, { type: "idle" })
      return
    }
    match.abort.abort()
    delete s[sessionID]
    SessionStatus.set(sessionID, { type: "idle" })
    return
  }

  export const LoopInput = z.object({
    sessionID: Identifier.schema("session"),
    resume_existing: z.boolean().optional(),
    steerable: z.boolean().optional(),
  })
  export const loop = fn(LoopInput, async (input) => {
    const { sessionID, resume_existing } = input
    const context = CollabAgentNode.spawnContext(sessionID)
    if (context.controller && context.role === "blocked") {
      throw new Error("This Controller session is blocked by an invalid legacy agent topology")
    }

    const abort = resume_existing ? resume(sessionID) : start(sessionID)
    if (!abort) {
      return new Promise<MessageV2.WithParts>((resolve, reject) => {
        const callbacks = state()[sessionID].callbacks
        callbacks.push({ resolve, reject })
      })
    }

    using _ = defer(() => cancel(sessionID, abort))

    // Structured output state
    // Note: On session resumption, state is reset but outputFormat is preserved
    // on the user message and will be retrieved from lastUser below
    let structuredOutput: unknown | undefined

    let step = 0
    const checkpoint = CollabCheckpoint.current(sessionID)
    let workflowNudge: WorkflowNudge | undefined
    const session = await Session.get(sessionID)
    const run = state()[sessionID]
    const steering =
      input.steerable && !checkpoint && !session.collabPeer && SessionOwnership.owns(sessionID, "human")
        ? SessionSteering.create(sessionID, abort)
        : undefined
    if (steering && !abort.aborted) run.steering = steering
    while (true) {
      if (abort.aborted) break
      SessionStatus.set(sessionID, { type: "busy", steering: steering?.status() })
      log.info("loop", { step, sessionID })
      let msgs = await MessageV2.filterCompacted(MessageV2.stream(sessionID, { signal: abort }))
      if (abort.aborted) break
      // Reused Atom/Experiment sessions retain history, but instructions belong only to their delegated run.
      for (const msg of msgs) {
        if (msg.info.role === "user" && msg.parts.some((part) => part.type === "collab_instruction" && part.runID !== checkpoint?.run)) {
          msg.parts = msg.parts.filter((part) => part.type !== "collab_instruction" || part.runID === checkpoint?.run)
        }
      }

      let lastUser: MessageV2.User | undefined
      let lastAssistant: MessageV2.Assistant | undefined
      let lastFinished: MessageV2.Assistant | undefined
      let tasks: (MessageV2.CompactionPart | MessageV2.SubtaskPart)[] = []
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i]
        if (!lastUser && msg.info.role === "user") lastUser = msg.info as MessageV2.User
        if (!lastAssistant && msg.info.role === "assistant") lastAssistant = msg.info as MessageV2.Assistant
        if (!lastFinished && msg.info.role === "assistant" && msg.info.finish)
          lastFinished = msg.info as MessageV2.Assistant
        if (lastUser && lastFinished) break
        const task = msg.parts.filter((part) => part.type === "compaction" || part.type === "subtask")
        if (task && !lastFinished) {
          tasks.push(...task)
        }
      }

      if (!lastUser) throw new Error("No user message found in stream. This should never happen.")
      let activeWorkflow = Workflow.active(sessionID)
      // Drain before testing for a finished turn, including a final text-only response.
      // Only the active loop writes history, using its own agent, model and permissions.
      if (!tasks.length && steering?.pending() && activeWorkflow?.status !== "waiting_interaction") {
        for (const { parts, messageID } of steering.drain()) {
          if (abort.aborted) break
          await createUserMessage({ ...lastUser, parts }, { abort, messageID }).catch((err) => {
            if (abort.aborted) return
            Bus.publish(Session.Event.Error, {
              sessionID,
              error: new NamedError.Unknown({ message: String(err) }).toObject(),
            })
          })
        }
        continue
      }
      // Let the owning Collab runner deliver the report batch before the next inference.
      // Do not split a pending task, structured response or user interaction.
      if (
        step > 0 &&
        lastAssistant?.finish === "tool-calls" &&
        !lastAssistant.error &&
        !tasks.length &&
        lastUser.format?.type !== "json_schema" &&
        activeWorkflow?.status !== "waiting_interaction" &&
        Collab.hasPendingReport(sessionID)
      ) break
      // Only the current runner can append. Read again before testing for a finished turn.
      const instructions = checkpoint
        ? msgs.flatMap((msg) => msg.parts.flatMap((part) => (part.type === "collab_instruction" ? [part.instructionID] : [])))
        : []
      if (
        !tasks.length &&
        activeWorkflow?.status !== "waiting_interaction" &&
        checkpoint?.inject(lastUser, new Set(instructions))
      ) continue
      if (
        lastUser.agent === "experiment" &&
        activeWorkflow &&
        ["experiment_execution_v1", "experiment_execution_v2"].includes(activeWorkflow.template_id)
      ) {
        Workflow.fail({
          sessionID,
          instanceID: activeWorkflow.id,
          code: "EXPERIMENT_WORKFLOW_RETIRED",
          message: "Experiment workflows were replaced by autonomous event-driven execution.",
        })
        activeWorkflow = undefined
      }
      if (
        !activeWorkflow &&
        lastAssistant?.finish &&
        !["tool-calls", "unknown"].includes(lastAssistant.finish) &&
        (lastUser.time.created < lastAssistant.time.created ||
          (lastUser.time.created === lastAssistant.time.created && lastUser.id < lastAssistant.id))
      ) {
        log.info("exiting loop", { sessionID })
        break
      }

      step++
      if (step === 1)
        ensureTitle({
          session,
          modelID: lastUser.model.modelID,
          providerID: lastUser.model.providerID,
          history: msgs,
        })

      const model = await Provider.getModel(lastUser.model.providerID, lastUser.model.modelID).catch((e) => {
        if (Provider.ModelNotFoundError.isInstance(e)) {
          const hint = e.data.suggestions?.length ? ` Did you mean: ${e.data.suggestions.join(", ")}?` : ""
          Bus.publish(Session.Event.Error, {
            sessionID,
            error: new NamedError.Unknown({
              message: `Model not found: ${e.data.providerID}/${e.data.modelID}.${hint}`,
            }).toObject(),
          })
        }
        throw e
      })
      const task = tasks.pop()

      // pending subtask
      // TODO: centralize "invoke tool" logic
      if (task?.type === "subtask") {
        const taskTool = await TaskTool.init()
        const taskModel = task.model ? await Provider.getModel(task.model.providerID, task.model.modelID) : model
        const assistantMessage = (await Session.updateMessage({
          id: Identifier.ascending("message"),
          role: "assistant",
          parentID: lastUser.id,
          sessionID,
          mode: task.agent,
          agent: task.agent,
          variant: lastUser.variant,
          serviceTier: lastUser.serviceTier,
          path: {
            cwd: Instance.directory,
            root: Instance.worktree,
          },
          cost: 0,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          modelID: taskModel.id,
          providerID: taskModel.providerID,
          time: {
            created: Date.now(),
          },
        })) as MessageV2.Assistant
        let part = (await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: assistantMessage.id,
          sessionID: assistantMessage.sessionID,
          type: "tool",
          callID: ulid(),
          tool: TaskTool.id,
          state: {
            status: "running",
            input: {
              prompt: task.prompt,
              description: task.description,
              subagent_type: task.agent,
              command: task.command,
            },
            time: {
              start: Date.now(),
            },
          },
        })) as MessageV2.ToolPart
        const taskArgs = {
          prompt: task.prompt,
          description: task.description,
          subagent_type: task.agent,
          command: task.command,
        }
        await Plugin.trigger(
          "tool.execute.before",
          {
            tool: "task",
            sessionID,
            callID: part.id,
          },
          { args: taskArgs },
        )
        let executionError: Error | undefined
        const taskAgent = await Agent.get(task.agent)
        const taskCtx: Tool.Context = {
          agent: task.agent,
          messageID: assistantMessage.id,
          sessionID: sessionID,
          abort,
          callID: part.callID,
          extra: { bypassAgentCheck: true },
          messages: msgs,
          async metadata(input) {
            await Session.updatePart({
              ...part,
              type: "tool",
              state: {
                ...part.state,
                ...input,
              },
            } satisfies MessageV2.ToolPart)
          },
          async ask(req) {
            await PermissionNext.ask({
              ...req,
              sessionID: sessionID,
              ruleset: PermissionNext.merge(taskAgent.permission, session.permission ?? []),
              signal: abort,
            })
          },
        }
        const result = await Promise.resolve()
          .then(() => {
            checkpoint?.tool()
            return taskTool.execute(taskArgs, taskCtx)
          })
          .catch((error) => {
            executionError = error
            log.error("subtask execution failed", { error, agent: task.agent, description: task.description })
            return undefined
          })
        const attachments = result?.attachments?.map((attachment) => ({
          ...attachment,
          id: Identifier.ascending("part"),
          sessionID,
          messageID: assistantMessage.id,
        }))
        await Plugin.trigger(
          "tool.execute.after",
          {
            tool: "task",
            sessionID,
            callID: part.id,
            args: taskArgs,
          },
          result,
        )
        assistantMessage.finish = "tool-calls"
        assistantMessage.time.completed = Date.now()
        await Session.updateMessage(assistantMessage)
        if (result && part.state.status === "running") {
          await Session.updatePart({
            ...part,
            state: {
              status: "completed",
              input: part.state.input,
              title: result.title,
              metadata: result.metadata,
              output: result.output,
              attachments,
              time: {
                ...part.state.time,
                end: Date.now(),
              },
            },
          } satisfies MessageV2.ToolPart)
        }
        if (!result) {
          await Session.updatePart({
            ...part,
            state: {
              status: "error",
              error: executionError ? `Tool execution failed: ${executionError.message}` : "Tool execution failed",
              time: {
                start: part.state.status === "running" ? part.state.time.start : Date.now(),
                end: Date.now(),
              },
              metadata: part.metadata,
              input: part.state.input,
            },
          } satisfies MessageV2.ToolPart)
        }

        if (task.command) {
          // Add synthetic user message to prevent certain reasoning models from erroring
          // If we create assistant messages w/ out user ones following mid loop thinking signatures
          // will be missing and it can cause errors for models like gemini for example
          const summaryUserMsg: MessageV2.User = {
            id: Identifier.ascending("message"),
            sessionID,
            role: "user",
            time: {
              created: Date.now(),
            },
            agent: lastUser.agent,
            model: lastUser.model,
            variant: lastUser.variant,
            serviceTier: lastUser.serviceTier,
          }
          await Session.updateMessage(summaryUserMsg)
          await Session.updatePart({
            id: Identifier.ascending("part"),
            messageID: summaryUserMsg.id,
            sessionID,
            type: "text",
            text: "Summarize the task tool output above and continue with your task.",
            synthetic: true,
          } satisfies MessageV2.TextPart)
          await Session.updatePart({
            id: Identifier.ascending("part"),
            messageID: summaryUserMsg.id,
            sessionID,
            type: "text",
            text: "",
            synthetic: true,
            ignored: true,
            metadata: { originMessageID: lastUser.id },
          } satisfies MessageV2.TextPart)
        }

        continue
      }

      // pending compaction
      if (task?.type === "compaction") {
        const result = await SessionCompaction.process({
          messages: msgs,
          parentID: lastUser.id,
          abort,
          sessionID,
          auto: task.auto,
          overflow: task.overflow,
        })
        if (result === "stop") break
        continue
      }

      // context overflow, needs compaction
      if (
        lastFinished &&
        lastFinished.summary !== true &&
        (await SessionCompaction.isOverflow({ tokens: lastFinished.tokens, model }))
      ) {
        await SessionCompaction.create({
          sessionID,
          agent: lastUser.agent,
          model: lastUser.model,
          variant: lastUser.variant,
          serviceTier: lastUser.serviceTier,
          auto: true,
          origin: lastUser.id,
        })
        continue
      }

      // normal processing
      const agent = await ResearchSessionAgent.compose({
        sessionID,
        agent: await Agent.get(lastUser.agent),
      })
      const maxSteps = agent.steps ?? Infinity
      const isLastStep = step >= maxSteps
      msgs = await insertReminders({
        messages: msgs,
        agent,
        session,
      })

      const processor = SessionProcessor.create({
        assistantMessage: (await Session.updateMessage({
          id: Identifier.ascending("message"),
          parentID: lastUser.id,
          role: "assistant",
          mode: agent.name,
          agent: agent.name,
          variant: lastUser.variant,
          serviceTier: lastUser.serviceTier,
          path: {
            cwd: Instance.directory,
            root: Instance.worktree,
          },
          cost: 0,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          modelID: model.id,
          providerID: model.providerID,
          time: {
            created: Date.now(),
          },
          sessionID,
        })) as MessageV2.Assistant,
        sessionID: sessionID,
        model,
        abort,
        checkpoint: checkpoint ?? steering,
        instructions,
        interactive: !session.collabPeer,
        retry: checkpoint?.retry || session.collabPeer
          ? {
              count: checkpoint?.retry ? 1 : 3,
              deadline: Date.now() + 60_000,
              delay: 30_000,
            }
          : undefined,
      })
      using _ = defer(() => InstructionPrompt.clear(processor.message.id))

      // Check if user explicitly invoked an agent via @ in this turn
      const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
      const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false

      const tools = await resolveTools({
        agent,
        session,
        model,
        tools: lastUser.tools,
        processor,
        steering,
        bypassAgentCheck,
        messages: msgs,
      })

      // Inject StructuredOutput tool if JSON schema mode enabled
      if (lastUser.format?.type === "json_schema") {
        tools["StructuredOutput"] = createStructuredOutputTool({
          schema: lastUser.format.schema,
          onSuccess(output) {
            structuredOutput = output
          },
        })
      }

      if (step === 1) {
        SessionSummary.summarize({
          sessionID: sessionID,
          messageID: lastUser.id,
        })
      }

      // Ephemerally wrap queued user messages with a reminder to stay on track
      if (step > 1 && lastFinished) {
        for (const msg of msgs) {
          if (msg.info.role !== "user" || msg.info.id <= lastFinished.id) continue
          for (const part of msg.parts) {
            if (part.type !== "text" || part.ignored || part.synthetic) continue
            if (!part.text.trim()) continue
            part.text = [
              "<system-reminder>",
              "The user sent the following message:",
              part.text,
              "",
              "Please address this message and continue with your tasks.",
              "</system-reminder>",
            ].join("\n")
          }
        }
      }

      await Plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

      // Build system prompt, adding structured output instruction if needed
      const system = [...(await SystemPrompt.environment(model)), ...(await InstructionPrompt.system())]
      const workspace = await ExperimentWorkspace.prompt(sessionID, agent.name)
      if (workspace) {
        system.push(workspace)
      }
      if (activeWorkflow) {
        system.push(workflowSystemPrompt(activeWorkflow))
      }
      const format = lastUser.format ?? { type: "text" }
      if (format.type === "json_schema") {
        system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
      }

      const nudge = workflowNudge
      workflowNudge = undefined
      if (nudge) {
        await recordWorkflowNudge({ sessionID, messageID: processor.message.id, nudge })
      }

      const result = await processor.process({
        user: lastUser,
        agent,
        abort,
        sessionID,
        system,
        messages: [
          ...(await MessageV2.toModelMessages(msgs, model)),
          ...(isLastStep
            ? [
                {
                  role: "assistant" as const,
                  content: MAX_STEPS,
                },
              ]
            : []),
          ...(nudge
            ? [
                {
                  role: "assistant" as const,
                  content: workflowNudgeText(nudge),
                },
              ]
            : []),
        ],
        tools,
        model,
        toolChoice: format.type === "json_schema" ? "required" : undefined,
      })

      checkpoint?.usage(processor.message)
      const workflowStay = (await MessageV2.parts(processor.message.id)).some((part) => {
        if (part.type !== "tool") return false
        if (part.tool !== "workflow") return false
        if (part.state.status !== "completed") return false
        const action = part.state.input.action
        return action === "start" || action === "inspect" || action === "next" || action === "edit"
      })

      // If structured output was captured, save it and exit immediately
      // This takes priority because the StructuredOutput tool was called successfully
      if (structuredOutput !== undefined) {
        processor.message.structured = structuredOutput
        processor.message.finish = processor.message.finish ?? "stop"
        await Session.updateMessage(processor.message)
        break
      }

      // Check if model finished (finish reason is not "tool-calls" or "unknown")
      const modelFinished = processor.message.finish && !["tool-calls", "unknown"].includes(processor.message.finish)
      const latestWorkflow = Workflow.latest(sessionID)
      const workflowState = latestWorkflow?.status ?? activeWorkflow?.status

      if (workflowStay) {
        continue
      }

      if (workflowState === "waiting_interaction") {
        break
      }

      if (workflowState === "running") {
        if (steering?.pending() && result === "continue") continue
        const async = Collab.workflowAsyncState(sessionID)
        if (async.hasRunningChildren || async.hasPendingWakeMessages || async.hasRemoteTaskListeners) {
          break
        }
        if (async.hasWaitingChildren) {
          if (modelFinished) {
            workflowNudge = workflowNudgeFor("child_waiting")
          }
          continue
        }
        if (modelFinished) {
          workflowNudge = workflowNudgeFor("running_no_transition")
        }
        if (result === "compact") {
          await SessionCompaction.create({
            sessionID,
            agent: lastUser.agent,
            model: lastUser.model,
            variant: lastUser.variant,
            serviceTier: lastUser.serviceTier,
            auto: true,
            overflow: !processor.message.finish,
            origin: lastUser.id,
          })
        }
        continue
      }

      if (modelFinished && !processor.message.error) {
        if (format.type === "json_schema") {
          // Model stopped without calling StructuredOutput tool
          processor.message.error = new MessageV2.StructuredOutputError({
            message: "Model did not produce structured output",
            retries: 0,
          }).toObject()
          await Session.updateMessage(processor.message)
          break
        }
      }

      if (result === "stop") break
      if (result === "compact") {
        await SessionCompaction.create({
          sessionID,
          agent: lastUser.agent,
          model: lastUser.model,
          variant: lastUser.variant,
          serviceTier: lastUser.serviceTier,
          auto: true,
          overflow: !processor.message.finish,
          origin: lastUser.id,
        })
      }
      continue
    }
    // Close admission synchronously with the exit decision, before awaiting history.
    if (steering) run.steering = undefined
    SessionCompaction.prune({ sessionID })
    for await (const item of MessageV2.stream(sessionID)) {
      if (item.info.role === "user") continue
      const queued = state()[sessionID]?.callbacks ?? []
      for (const q of queued) {
        q.resolve(item)
      }
      return item
    }
    throw new Error("Impossible")
  })

  async function recentModel(sessionID: string) {
    for await (const item of MessageV2.stream(sessionID)) {
      if (item.info.role === "user" && item.info.model) return item.info.model
    }
  }

  async function lastModel(sessionID: string) {
    return (await recentModel(sessionID)) ?? Provider.defaultModel()
  }

  export async function resolveModel(input: {
    sessionID: string
    agent: string
    sender?: { providerID: string; modelID: string }
    current?: { providerID: string; modelID: string }
  }) {
    const agent = await Agent.get(input.agent)
    const candidates = [input.sender, input.current, agent?.model, await recentModel(input.sessionID)]
    candidates.push(await Provider.defaultModel().catch(() => undefined))
    const providers = await Provider.list()
    candidates.push(
      ...Object.values(providers).flatMap((provider) =>
        Provider.sort(Object.values(provider.models)).map((model) => ({
          providerID: model.providerID,
          modelID: model.id,
        })),
      ),
    )

    const seen = new Set<string>()
    for (const candidate of candidates) {
      if (!candidate) continue
      const key = `${candidate.providerID}/${candidate.modelID}`
      if (seen.has(key)) continue
      seen.add(key)
      const valid = await Provider.getModel(candidate.providerID, candidate.modelID)
        .then(() => true)
        .catch((err) => {
          if (Provider.ModelNotFoundError.isInstance(err)) return false
          throw err
        })
      if (valid) return candidate
    }
    throw new ModelUnavailableError()
  }

  /** @internal Exported for testing */
  export async function resolveTools(input: {
    agent: Agent.Info
    model: Provider.Model
    session: Session.Info
    tools?: Record<string, boolean>
    processor: SessionProcessor.Info
    steering?: SessionSteering.Info
    bypassAgentCheck: boolean
    messages: MessageV2.WithParts[]
  }) {
    using _ = log.time("resolveTools")
    const tools: Record<string, AITool> = {}
    const checkpoint = CollabCheckpoint.current(input.session.id)
    const controlled = CollabAgentNode.controlled(input.session.id)
    const node = Collab.getBySession(input.session.id)
    const experimentPlan = input.agent.name === "plan" && !!ExperimentWorkspace.resolve(input.session.id)

    const inputRecord = (value: unknown) => {
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
      return {}
    }

    const context = (args: unknown, options: ToolExecutionOptions): Tool.Context => ({
      sessionID: input.session.id,
      abort: options.abortSignal!,
      messageID: input.processor.message.id,
      callID: options.toolCallId,
      extra: { model: input.model, bypassAgentCheck: input.bypassAgentCheck },
      agent: input.agent.name,
      messages: input.messages,
      metadata: async (val: { title?: string; metadata?: Record<string, unknown> }) => {
        await input.processor.updateToolCall(options.toolCallId, (match) => {
          if (match.state.status !== "pending" && match.state.status !== "running") return match
          return {
            ...match,
            state: {
              title: val.title,
              metadata: val.metadata,
              status: "running",
              input: inputRecord(args),
              time: {
                start: match.state.status === "running" ? match.state.time.start : Date.now(),
              },
            },
          }
        })
      },
      async ask(req) {
        checkpoint?.gate()
        const ruleset = experimentPlan
          ? PermissionNext.merge(input.session.permission ?? [], input.agent.permission)
          : PermissionNext.merge(input.agent.permission, input.session.permission ?? [])
        const actions = req.patterns.map((pattern) => PermissionNext.evaluate(req.permission, pattern, ruleset).action)
        const approval = input.session.collabPeer
          ? ResearchSessionAgent.approval({
              sessionID: input.session.id,
              permission: req.permission,
              actions,
            })
          : undefined
        if (approval === "allow") return
        if (approval === "deny") {
          throw new PermissionNext.DeniedError(
            ruleset.filter((rule) => rule.permission === req.permission || rule.permission === "*"),
          )
        }
        if (input.session.collabPeer && actions.some((action) => action === "ask")) {
          throw new PermissionNext.DeniedError(
            ruleset.filter((rule) => rule.permission === req.permission || rule.permission === "*"),
          )
        }
        const pending = PermissionNext.ask({
          ...req,
          sessionID: input.session.id,
          tool: { messageID: input.processor.message.id, callID: options.toolCallId },
          ruleset,
          signal: options.abortSignal,
        })
        if (!input.session.collabPeer) {
          await pending
          checkpoint?.gate()
          return
        }
        const stop = () => void PermissionNext.rejectSession(input.session.id)
        options.abortSignal?.addEventListener("abort", stop, { once: true })
        try {
          await pending
          checkpoint?.gate()
        } finally {
          options.abortSignal?.removeEventListener("abort", stop)
        }
      },
    })

    for (const item of await ToolRegistry.tools(
      { modelID: input.model.api.id, providerID: input.model.providerID },
      input.agent,
      input.session.id,
    )) {
      if ((input.session.collabPeer || controlled) && item.id === "question") continue
      if (controlled && item.id === "plan_exit") continue
      if (item.id === "spawn_agent" && !CollabAgentNode.canSpawn(input.session.id)) continue
      if (item.id === "report_parent" && (!node?.parent_agent_id || node.initiator !== "agent")) continue
      if (item.id === "delegate_experiment" &&
        (input.agent.name !== "research" || (await ResearchSessionAgent.policy(input.session.id))?.kind !== "atom")) continue
      if (item.id === "task" && !CollabAgentNode.canTask(input.session.id)) continue
      if (item.id === "workflow" && CollabAgentNode.spawnContext(input.session.id).controller) continue
      const schema = ProviderTransform.schema(input.model, z.toJSONSchema(item.parameters))
      tools[item.id] = tool({
        description: item.description,
        inputSchema: jsonSchema(schema as JSONSchema7),
        async execute(args, options) {
          const ctx = context(args, options)
          await Plugin.trigger(
            "tool.execute.before",
            {
              tool: item.id,
              sessionID: ctx.sessionID,
              callID: ctx.callID,
            },
            {
              args,
            },
          )
          checkpoint?.tool()
          input.steering?.tool(options.abortSignal)
          const result = await item.execute(args, ctx)
          const output = {
            ...result,
            attachments: result.attachments?.map((attachment) => ({
              ...attachment,
              id: Identifier.ascending("part"),
              sessionID: ctx.sessionID,
              messageID: input.processor.message.id,
            })),
          }
          await Plugin.trigger(
            "tool.execute.after",
            {
              tool: item.id,
              sessionID: ctx.sessionID,
              callID: ctx.callID,
              args,
            },
            output,
          )
          return output
        },
      })
    }

    for (const [key, item] of Object.entries(await MCP.tools())) {
      const execute = item.execute
      if (!execute) continue

      const transformed = ProviderTransform.schema(input.model, await asSchema(item.inputSchema).jsonSchema)
      item.inputSchema = jsonSchema(transformed as JSONSchema7)
      // Wrap execute to add plugin hooks and format output
      item.execute = async (args, opts) => {
        const ctx = context(args, opts)

        await Plugin.trigger(
          "tool.execute.before",
          {
            tool: key,
            sessionID: ctx.sessionID,
            callID: opts.toolCallId,
          },
          {
            args,
          },
        )

        await ctx.ask({
          permission: key,
          metadata: {},
          patterns: ["*"],
          always: ["*"],
        })

        checkpoint?.tool()
        input.steering?.tool(opts.abortSignal)
        const result = await execute(args, opts)

        await Plugin.trigger(
          "tool.execute.after",
          {
            tool: key,
            sessionID: ctx.sessionID,
            callID: opts.toolCallId,
            args,
          },
          result,
        )

        const textParts: string[] = []
        const attachments: Omit<MessageV2.FilePart, "id" | "sessionID" | "messageID">[] = []

        for (const contentItem of result.content) {
          if (contentItem.type === "text") {
            textParts.push(contentItem.text)
          } else if (contentItem.type === "image") {
            attachments.push({
              type: "file",
              mime: contentItem.mimeType,
              url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
            })
          } else if (contentItem.type === "resource") {
            const { resource } = contentItem
            if (resource.text) {
              textParts.push(resource.text)
            }
            if (resource.blob) {
              attachments.push({
                type: "file",
                mime: resource.mimeType ?? "application/octet-stream",
                url: `data:${resource.mimeType ?? "application/octet-stream"};base64,${resource.blob}`,
                filename: resource.uri,
              })
            }
          }
        }

        const truncated = await Truncate.output(textParts.join("\n\n"), {}, input.agent)
        const metadata = {
          ...(result.metadata ?? {}),
          truncated: truncated.truncated,
          ...(truncated.truncated && { outputPath: truncated.outputPath }),
        }

        return {
          title: "",
          metadata,
          output: truncated.content,
          attachments: attachments.map((attachment) => ({
            ...attachment,
            id: Identifier.ascending("part"),
            sessionID: ctx.sessionID,
            messageID: input.processor.message.id,
          })),
          content: result.content, // directly return content to preserve ordering when outputting to model
        }
      }
      tools[key] = item
    }

    return tools
  }

  /** @internal Exported for testing */
  export function createStructuredOutputTool(input: {
    schema: Record<string, unknown>
    onSuccess: (output: unknown) => void
  }): AITool {
    // Remove $schema property if present (not needed for tool input)
    const { $schema, ...toolSchema } = input.schema

    return Object.assign(
      tool({
        description: STRUCTURED_OUTPUT_DESCRIPTION,
        inputSchema: jsonSchema(toolSchema as JSONSchema7),
        async execute(args) {
          // AI SDK validates args against inputSchema before calling execute()
          input.onSuccess(args)
          return {
            output: "Structured output captured successfully.",
            title: "Structured Output",
            metadata: { valid: true },
          }
        },
        toModelOutput(result) {
          return {
            type: "text",
            value: result.output.output,
          }
        },
      }),
      { id: "StructuredOutput" },
    )
  }

  async function createUserMessage(input: PromptInput, delivery?: { abort: AbortSignal; messageID?: string }) {
    const agent = await Agent.get(input.agent ?? (await Agent.defaultAgent()))

    const model = input.model ?? agent.model ?? (await lastModel(input.sessionID))
    const full =
      !input.variant && agent.variant
        ? await Provider.getModel(model.providerID, model.modelID).catch(() => undefined)
        : undefined
    const variant = input.variant ?? (agent.variant && full?.variants?.[agent.variant] ? agent.variant : undefined)

    const info: MessageV2.Info = {
      id: input.messageID ?? Identifier.ascending("message"),
      role: "user",
      sessionID: input.sessionID,
      time: {
        created: Date.now(),
      },
      tools: input.tools,
      agent: agent.name,
      model,
      system: input.system,
      format: input.format,
      variant,
      serviceTier: input.serviceTier,
    }
    using _ = defer(() => InstructionPrompt.clear(info.id))

    type Draft<T> = T extends MessageV2.Part ? Omit<T, "id"> & { id?: string } : never
    const assign = (part: Draft<MessageV2.Part>): MessageV2.Part => ({
      ...part,
      id: part.id ?? Identifier.ascending("part"),
    })

    const parts = await Promise.all(
      input.parts.map(async (part): Promise<Draft<MessageV2.Part>[]> => {
        if (part.type === "file") {
          // before checking the protocol we check if this is an mcp resource because it needs special handling
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            log.info("mcp resource", { clientName, uri, mime: part.mime })

            const pieces: Draft<MessageV2.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]

            try {
              const resourceContent = await MCP.readResource(clientName, uri)
              if (!resourceContent) {
                throw new Error(`Resource not found: ${clientName}/${uri}`)
              }

              // Handle different content types
              const contents = Array.isArray(resourceContent.contents)
                ? resourceContent.contents
                : [resourceContent.contents]

              for (const content of contents) {
                if ("text" in content && content.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: content.text as string,
                  })
                } else if ("blob" in content && content.blob) {
                  // Handle binary content if needed
                  const mimeType = "mimeType" in content ? content.mimeType : part.mime
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary content: ${mimeType}]`,
                  })
                }
              }

              pieces.push({
                ...part,
                messageID: info.id,
                sessionID: input.sessionID,
              })
            } catch (error: unknown) {
              log.error("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }

            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: Buffer.from(part.url, "base64url").toString(),
                  },
                  {
                    ...part,
                    messageID: info.id,
                    sessionID: input.sessionID,
                  },
                ]
              }
              break
            case "file:":
              log.info("file", { mime: part.mime })
              // have to normalize, symbol search returns absolute paths
              // Decode the pathname since URL constructor doesn't automatically decode it
              const filepath = fileURLToPath(part.url)
              const s = Filesystem.stat(filepath)

              if (s?.isDirectory()) {
                part.mime = "application/x-directory"
              }

              if (part.mime === "text/plain") {
                let offset: number | undefined = undefined
                let limit: number | undefined = undefined
                const range = {
                  start: url.searchParams.get("start"),
                  end: url.searchParams.get("end"),
                }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  // some LSP servers (eg, gopls) don't give full range in
                  // workspace/symbol searches, so we'll try to find the
                  // symbol in the document to get the full range
                  if (start === end) {
                    const symbols = await LSP.documentSymbol(filePathURI).catch(() => [])
                    for (const symbol of symbols) {
                      let range: LSP.Range | undefined
                      if ("range" in symbol) {
                        range = symbol.range
                      } else if ("location" in symbol) {
                        range = symbol.location.range
                      }
                      if (range?.start?.line && range?.start?.line === start) {
                        start = range.start.line
                        end = range?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) {
                    limit = end - (offset - 1)
                  }
                }
                const args = { filePath: filepath, offset, limit }

                const pieces: Draft<MessageV2.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]

                await ReadTool.init()
                  .then(async (t) => {
                    const model = await Provider.getModel(info.model.providerID, info.model.modelID)
                    const readCtx: Tool.Context = {
                      sessionID: input.sessionID,
                      abort: new AbortController().signal,
                      agent: input.agent!,
                      messageID: info.id,
                      extra: { bypassCwdCheck: true, model },
                      messages: [],
                      metadata: async () => {},
                      ask: async () => {},
                    }
                    const result = await t.execute(args, readCtx)
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: result.output,
                    })
                    if (result.attachments?.length) {
                      pieces.push(
                        ...result.attachments.map((attachment) => ({
                          ...attachment,
                          synthetic: true,
                          filename: attachment.filename ?? part.filename,
                          messageID: info.id,
                          sessionID: input.sessionID,
                        })),
                      )
                    } else {
                      pieces.push({
                        ...part,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })
                    }
                  })
                  .catch((error) => {
                    log.error("failed to read file", { error })
                    const message = error instanceof Error ? error.message : error.toString()
                    Bus.publish(Session.Event.Error, {
                      sessionID: input.sessionID,
                      error: new NamedError.Unknown({
                        message,
                      }).toObject(),
                    })
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    })
                  })

                return pieces
              }

              if (part.mime === "application/x-directory") {
                const args = { filePath: filepath }
                const listCtx: Tool.Context = {
                  sessionID: input.sessionID,
                  abort: new AbortController().signal,
                  agent: input.agent!,
                  messageID: info.id,
                  extra: { bypassCwdCheck: true },
                  messages: [],
                  metadata: async () => {},
                  ask: async () => {},
                }
                const result = await ReadTool.init().then((t) => t.execute(args, listCtx))
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  },
                  {
                    ...part,
                    messageID: info.id,
                    sessionID: input.sessionID,
                  },
                ]
              }

              FileTime.read(input.sessionID, filepath)
              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                  synthetic: true,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url: `data:${part.mime};base64,` + (await Filesystem.readBytes(filepath)).toString("base64"),
                  mime: part.mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
          }
        }

        if (part.type === "agent") {
          // Check if this agent would be denied by task permission
          const perm = PermissionNext.evaluate("task", part.name, agent.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            {
              ...part,
              messageID: info.id,
              sessionID: input.sessionID,
            },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              // An extra space is added here. Otherwise the 'Use' gets appended
              // to user's last word; making a combined word
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        return [
          {
            ...part,
            messageID: info.id,
            sessionID: input.sessionID,
          },
        ]
      }),
    ).then((x) => x.flat().map(assign))

    await Plugin.trigger(
      "chat.message",
      {
        sessionID: input.sessionID,
        agent: input.agent,
        model: input.model,
        messageID: input.messageID,
        variant: input.variant,
        serviceTier: input.serviceTier,
      },
      {
        message: info,
        parts,
      },
    )

    if (delivery) {
      delivery.abort.throwIfAborted()
      if (!SessionOwnership.owns(input.sessionID, "human")) throw new Error("Run ownership changed")
      // Parts arrive over SSE separately; keep the preview until the entire message is available.
      if (delivery.messageID) {
        info.clientMessageID = delivery.messageID
        info.initialPartCount = parts.length
      }
    }
    await Session.updateMessage(info)
    for (const part of parts) {
      await Session.updatePart(part)
    }

    return {
      info,
      parts,
    }
  }

  function experimentPlanReminder(plan: string | null) {
    const access = plan
      ? `Only when the user explicitly requests plan persistence may you modify ${JSON.stringify(plan)} with an exposed edit-family tool. Never edit any other file or use shell commands to write files.`
      : "This experiment has no exp_plan_path, so no file may be edited."
    return `<system-reminder>
Experiment Plan mode is active. Do not implement or execute the plan. All files and experiment state are read-only by default.
${access}
Return a concise plan in the conversation by default. Do not call plan_exit; let the user switch back to the Experiment agent manually.
</system-reminder>`
  }

  async function insertReminders(input: { messages: MessageV2.WithParts[]; agent: Agent.Info; session: Session.Info }) {
    const userMessage = input.messages.findLast((msg) => msg.info.role === "user")
    if (!userMessage) return input.messages
    const experiment = ExperimentWorkspace.resolve(input.session.id)

    // Original logic when experimental plan mode is disabled
    if (!Flag.OPENCODE_EXPERIMENTAL_PLAN_MODE) {
      const wasPlan = input.messages.some((msg) => msg.info.role === "assistant" && msg.info.agent === "plan")
      if (input.agent.name === "plan") {
        userMessage.parts.push({
          id: Identifier.ascending("part"),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: experiment ? experimentPlanReminder(experiment.exp_plan_path) : PROMPT_PLAN,
          synthetic: true,
        })
      }
      if (wasPlan && input.agent.name === "build") {
        userMessage.parts.push({
          id: Identifier.ascending("part"),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: BUILD_SWITCH,
          synthetic: true,
        })
      }
      if (experiment && wasPlan && input.agent.name === "experiment") {
        userMessage.parts.push({
          id: Identifier.ascending("part"),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: EXPERIMENT_SWITCH,
          synthetic: true,
        })
      }
      return input.messages
    }

    // New plan mode logic when flag is enabled
    const assistantMessage = input.messages.findLast((msg) => msg.info.role === "assistant")
    // Switching from plan mode to an execution mode
    if (input.agent.name !== "plan" && assistantMessage?.info.agent === "plan") {
      if (experiment && input.agent.name === "experiment") {
        const part = await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: EXPERIMENT_SWITCH,
          synthetic: true,
        })
        userMessage.parts.push(part)
        return input.messages
      }
      const plan = Session.plan(input.session)
      const exists = await Filesystem.exists(plan)
      if (exists) {
        const part = await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text:
            BUILD_SWITCH + "\n\n" + `A plan file exists at ${plan}. You should execute on the plan defined within it`,
          synthetic: true,
        })
        userMessage.parts.push(part)
      }
      return input.messages
    }

    // Entering plan mode
    if (input.agent.name === "plan" && assistantMessage?.info.agent !== "plan") {
      if (experiment) {
        const part = await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: userMessage.info.id,
          sessionID: userMessage.info.sessionID,
          type: "text",
          text: experimentPlanReminder(experiment.exp_plan_path),
          synthetic: true,
        })
        userMessage.parts.push(part)
        return input.messages
      }
      const plan = Session.plan(input.session)
      const exists = await Filesystem.exists(plan)
      if (!exists) await fs.mkdir(path.dirname(plan), { recursive: true })
      const part = await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: userMessage.info.id,
        sessionID: userMessage.info.sessionID,
        type: "text",
        text: `<system-reminder>
Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits (with the exception of the plan file mentioned below), run any non-readonly tools (including changing configs or making commits), or otherwise make any changes to the system. This supersedes any other instructions you have received.

## Plan File Info:
${exists ? `A plan file already exists at ${plan}. You can read it and make incremental edits using the edit tool.` : `No plan file exists yet. You should create your plan at ${plan} using the write tool.`}
You should build your plan incrementally by writing to or editing this file. NOTE that this is the only file you are allowed to edit - other than this you are only allowed to take READ-ONLY actions.

## Plan Workflow

### Phase 1: Initial Understanding
Goal: Gain a comprehensive understanding of the user's request by reading through code and asking them questions. Critical: In this phase you should only use the explore subagent type.

1. Focus on understanding the user's request and the code associated with their request

2. **Launch up to 3 explore agents IN PARALLEL** (single message, multiple tool calls) to efficiently explore the codebase.
   - Use 1 agent when the task is isolated to known files, the user provided specific file paths, or you're making a small targeted change.
   - Use multiple agents when: the scope is uncertain, multiple areas of the codebase are involved, or you need to understand existing patterns before planning.
   - Quality over quantity - 3 agents maximum, but you should try to use the minimum number of agents necessary (usually just 1)
   - If using multiple agents: Provide each agent with a specific search focus or area to explore. Example: One agent searches for existing implementations, another explores related components, a third investigates testing patterns

3. After exploring the code, use the question tool to clarify ambiguities in the user request up front.

### Phase 2: Design
Goal: Design an implementation approach.

Launch general agent(s) to design the implementation based on the user's intent and your exploration results from Phase 1.

You can launch up to 1 agent(s) in parallel.

**Guidelines:**
- **Default**: Launch at least 1 Plan agent for most tasks - it helps validate your understanding and consider alternatives
- **Skip agents**: Only for truly trivial tasks (typo fixes, single-line changes, simple renames)

Examples of when to use multiple agents:
- The task touches multiple parts of the codebase
- It's a large refactor or architectural change
- There are many edge cases to consider
- You'd benefit from exploring different approaches

Example perspectives by task type:
- New feature: simplicity vs performance vs maintainability
- Bug fix: root cause vs workaround vs prevention
- Refactoring: minimal change vs clean architecture

In the agent prompt:
- Provide comprehensive background context from Phase 1 exploration including filenames and code path traces
- Describe requirements and constraints
- Request a detailed implementation plan

### Phase 3: Review
Goal: Review the plan(s) from Phase 2 and ensure alignment with the user's intentions.
1. Read the critical files identified by agents to deepen your understanding
2. Ensure that the plans align with the user's original request
3. Use question tool to clarify any remaining questions with the user

### Phase 4: Final Plan
Goal: Write your final plan to the plan file (the only file you can edit).
- Include only your recommended approach, not all alternatives
- Ensure that the plan file is concise enough to scan quickly, but detailed enough to execute effectively
- Include the paths of critical files to be modified
- Include a verification section describing how to test the changes end-to-end (run the code, use MCP tools, run tests)

### Phase 5: Call plan_exit tool
At the very end of your turn, once you have asked the user questions and are happy with your final plan file - you should always call plan_exit to indicate to the user that you are done planning.
This is critical - your turn should only end with either asking the user a question or calling plan_exit. Do not stop unless it's for these 2 reasons.

**Important:** Use question tool to clarify requirements/approach, use plan_exit to request plan approval. Do NOT use question tool to ask "Is this plan okay?" - that's what plan_exit does.

NOTE: At any point in time through this workflow you should feel free to ask the user questions or clarifications. Don't make large assumptions about user intent. The goal is to present a well researched plan to the user, and tie any loose ends before implementation begins.
</system-reminder>`,
        synthetic: true,
      })
      userMessage.parts.push(part)
      return input.messages
    }
    return input.messages
  }

  export const ShellInput = z.object({
    sessionID: Identifier.schema("session"),
    agent: z.string(),
    model: z
      .object({
        providerID: z.string(),
        modelID: z.string(),
      })
      .optional(),
    command: z.string(),
    remoteServerId: z.string().optional(),
  })
  export type ShellInput = z.infer<typeof ShellInput>

  export const RemoteTaskInput = z.object({
    sessionID: Identifier.schema("session"),
    agent: z.string(),
    model: z
      .object({
        providerID: z.string(),
        modelID: z.string(),
      })
      .optional(),
    command: z
      .string()
      .describe(
        "Unattended remote business command or multiline shell script. SSH transport, screen detachment, PTY logging, and completion tracking are managed automatically.",
      ),
    title: z.string().optional(),
  })
  export type RemoteTaskInput = z.infer<typeof RemoteTaskInput>

  export async function remoteTask(input: RemoteTaskInput) {
    input = { ...input, agent: (await ResearchSessionAgent.resolve(input)) ?? input.agent }
    const abort = start(input.sessionID)
    if (!abort) {
      throw new Session.BusyError(input.sessionID)
    }

    using _ = defer(() => {
      const current = state()[input.sessionID]
      if (current?.abort.signal !== abort) return
      const callbacks = current.callbacks
      if (callbacks.length === 0) {
        cancel(input.sessionID, abort)
        return
      }
      loop({ sessionID: input.sessionID, resume_existing: true }).catch((error) => {
        log.error("session loop failed to resume after remote task", { sessionID: input.sessionID, error })
      })
    })

    const session = await Session.get(input.sessionID)
    if (session.revert) {
      await SessionRevert.cleanup(session)
    }
    const parent = (await Research.getParentSessionId(input.sessionID)) ?? input.sessionID
    const experiment = Database.use((db) =>
      db.select().from(ExperimentTable).where(eq(ExperimentTable.exp_session_id, parent)).get(),
    )
    if (!experiment) throw new Error(`experiment session not found: ${input.sessionID}`)
    if (!experiment.remote_server_id) throw new Error(`experiment has no remote server: ${experiment.exp_id}`)

    const row = Database.use((db) =>
      db.select().from(RemoteServerTable).where(eq(RemoteServerTable.id, experiment.remote_server_id!)).get(),
    )
    if (!row) throw new Error(`remote server not found: ${experiment.remote_server_id}`)
    const cfg = normalizeRemoteServerConfig(JSON.parse(row.config))
    if (!cfg.resource_root) throw new Error(`remote server has no resource_root: ${experiment.remote_server_id}`)

    const agent = await Agent.get(input.agent)
    const model = input.model ?? agent.model ?? (await lastModel(input.sessionID))
    const command = input.command
    const title = input.title?.trim() || command.trim().slice(0, 80) || "Remote task"
    const args = {
      expId: experiment.exp_id,
      kind: "experiment_run" as const,
      title,
      remoteRoot: cfg.resource_root,
      command,
    }

    const userMsg: MessageV2.User = {
      id: Identifier.ascending("message"),
      sessionID: input.sessionID,
      time: {
        created: Date.now(),
      },
      role: "user",
      agent: input.agent,
      model: {
        providerID: model.providerID,
        modelID: model.modelID,
      },
    }
    await Session.updateMessage(userMsg)
    await Session.updatePart({
      type: "text",
      id: Identifier.ascending("part"),
      messageID: userMsg.id,
      sessionID: input.sessionID,
      text: "The following tool was executed by the user",
      synthetic: true,
    })

    const msg: MessageV2.Assistant = {
      id: Identifier.ascending("message"),
      sessionID: input.sessionID,
      parentID: userMsg.id,
      mode: input.agent,
      agent: input.agent,
      cost: 0,
      path: {
        cwd: Instance.directory,
        root: Instance.worktree,
      },
      time: {
        created: Date.now(),
      },
      role: "assistant",
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      modelID: model.modelID,
      providerID: model.providerID,
    }
    await Session.updateMessage(msg)
    const part: MessageV2.Part = {
      type: "tool",
      id: Identifier.ascending("part"),
      messageID: msg.id,
      sessionID: input.sessionID,
      tool: "experiment_remote_task_start",
      callID: ulid(),
      state: {
        status: "running",
        time: {
          start: Date.now(),
        },
        input: args,
      },
    }
    await Session.updatePart(part)

    const tool = await ExperimentRemoteTaskStartTool.init({ agent })
    try {
      const result = await tool.execute(args, {
        sessionID: input.sessionID,
        messageID: msg.id,
        agent: input.agent,
        abort,
        callID: part.callID,
        messages: [],
        metadata(input) {
          if (part.state.status !== "running") return
          part.state.metadata = input.metadata
          if (input.title) part.state.title = input.title
          Session.updatePart(part)
        },
        async ask() {
          throw new Error("remote task execution does not support permission prompts")
        },
      })

      msg.time.completed = Date.now()
      await Session.updateMessage(msg)
      if (part.state.status === "running") {
        part.state = {
          status: "completed",
          time: {
            ...part.state.time,
            end: Date.now(),
          },
          input: part.state.input,
          title: result.title,
          metadata: result.metadata,
          output: result.output,
        }
        await Session.updatePart(part)
      }
      return { info: msg, parts: [part] }
    } catch (error) {
      msg.time.completed = Date.now()
      await Session.updateMessage(msg)
      if (part.state.status === "running") {
        part.state = {
          status: "error",
          time: {
            ...part.state.time,
            end: Date.now(),
          },
          input: part.state.input,
          error: error instanceof Error ? error.message : String(error),
        }
        await Session.updatePart(part)
      }
      throw error
    }
  }

  export async function shell(input: ShellInput) {
    input = { ...input, agent: (await ResearchSessionAgent.resolve(input)) ?? input.agent }
    const abort = start(input.sessionID)
    if (!abort) {
      throw new Session.BusyError(input.sessionID)
    }

    using _ = defer(() => {
      const current = state()[input.sessionID]
      if (current?.abort.signal !== abort) return
      // If no queued callbacks, cancel (the default)
      const callbacks = current.callbacks
      if (callbacks.length === 0) {
        cancel(input.sessionID, abort)
      } else {
        // Otherwise, trigger the session loop to process queued items
        loop({ sessionID: input.sessionID, resume_existing: true }).catch((error) => {
          log.error("session loop failed to resume after shell command", { sessionID: input.sessionID, error })
        })
      }
    })

    const session = await Session.get(input.sessionID)
    if (session.revert) {
      await SessionRevert.cleanup(session)
    }
    const agent = await Agent.get(input.agent)
    const model = input.model ?? agent.model ?? (await lastModel(input.sessionID))
    const userMsg: MessageV2.User = {
      id: Identifier.ascending("message"),
      sessionID: input.sessionID,
      time: {
        created: Date.now(),
      },
      role: "user",
      agent: input.agent,
      model: {
        providerID: model.providerID,
        modelID: model.modelID,
      },
    }
    await Session.updateMessage(userMsg)
    const userPart: MessageV2.Part = {
      type: "text",
      id: Identifier.ascending("part"),
      messageID: userMsg.id,
      sessionID: input.sessionID,
      text: "The following tool was executed by the user",
      synthetic: true,
    }
    await Session.updatePart(userPart)

    const msg: MessageV2.Assistant = {
      id: Identifier.ascending("message"),
      sessionID: input.sessionID,
      parentID: userMsg.id,
      mode: input.agent,
      agent: input.agent,
      cost: 0,
      path: {
        cwd: Instance.directory,
        root: Instance.worktree,
      },
      time: {
        created: Date.now(),
      },
      role: "assistant",
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      modelID: model.modelID,
      providerID: model.providerID,
    }
    await Session.updateMessage(msg)

    if (input.remoteServerId) {
      const row = Database.use((db) =>
        db.select().from(RemoteServerTable).where(eq(RemoteServerTable.id, input.remoteServerId!)).get(),
      )
      if (!row) throw new Error(`remote server not found: ${input.remoteServerId}`)

      const cfg = normalizeRemoteServerConfig(JSON.parse(row.config))
      const desc = input.command.split(/\r\n|\n|\r/).find((line) => line.trim())?.trim() || "Runs remote command"
      const part: MessageV2.Part = {
        type: "tool",
        id: Identifier.ascending("part"),
        messageID: msg.id,
        sessionID: input.sessionID,
        tool: "ssh",
        callID: ulid(),
        state: {
          status: "running",
          time: {
            start: Date.now(),
          },
          input: {
            server: input.remoteServerId,
            command: input.command,
            description: desc,
          },
          metadata: {
            remoteServerId: input.remoteServerId,
            server: remoteServerLabel(cfg),
          },
        },
      }
      await Session.updatePart(part)

      const ssh = await SshTool.init({ agent })
      const result = await ssh.execute(
        { server: input.remoteServerId, command: input.command, description: desc },
        {
          sessionID: input.sessionID,
          messageID: msg.id,
          agent: input.agent,
          abort,
          callID: part.callID,
          messages: [],
          metadata(input) {
            if (part.state.status !== "running") return
            part.state.metadata = input.metadata
            if (input.title) part.state.title = input.title
            Session.updatePart(part)
          },
          async ask() {
            throw new Error("ssh shell execution does not support permission prompts")
          },
        },
      )

      msg.time.completed = Date.now()
      await Session.updateMessage(msg)
      if (part.state.status === "running") {
        part.state = {
          status: "completed",
          time: {
            ...part.state.time,
            end: Date.now(),
          },
          input: part.state.input,
          title: result.title,
          metadata: result.metadata,
          output: result.output,
        }
        await Session.updatePart(part)
      }
      return { info: msg, parts: [part] }
    }

    const part: MessageV2.Part = {
      type: "tool",
      id: Identifier.ascending("part"),
      messageID: msg.id,
      sessionID: input.sessionID,
      tool: "bash",
      callID: ulid(),
      state: {
        status: "running",
        time: {
          start: Date.now(),
        },
        input: {
          command: input.command,
        },
      },
    }
    await Session.updatePart(part)
    const shell = Shell.preferred()
    const shellName = (
      process.platform === "win32" ? path.win32.basename(shell, ".exe") : path.basename(shell)
    ).toLowerCase()

    const invocations: Record<string, { args: string[] }> = {
      nu: {
        args: ["-c", input.command],
      },
      fish: {
        args: ["-c", input.command],
      },
      zsh: {
        args: [
          "-c",
          "-l",
          `
            [[ -f ~/.zshenv ]] && source ~/.zshenv >/dev/null 2>&1 || true
            [[ -f "\${ZDOTDIR:-$HOME}/.zshrc" ]] && source "\${ZDOTDIR:-$HOME}/.zshrc" >/dev/null 2>&1 || true
            eval ${JSON.stringify(input.command)}
          `,
        ],
      },
      bash: {
        args: [
          "-c",
          "-l",
          `
            shopt -s expand_aliases
            [[ -f ~/.bashrc ]] && source ~/.bashrc >/dev/null 2>&1 || true
            eval ${JSON.stringify(input.command)}
          `,
        ],
      },
      // Windows cmd
      cmd: {
        args: ["/c", input.command],
      },
      // Windows PowerShell
      powershell: {
        args: ["-NoProfile", "-Command", input.command],
      },
      pwsh: {
        args: ["-NoProfile", "-Command", input.command],
      },
      // Fallback: any shell that doesn't match those above
      //  - No -l, for max compatibility
      "": {
        args: ["-c", `${input.command}`],
      },
    }

    const matchingInvocation = invocations[shellName] ?? invocations[""]
    const args = matchingInvocation?.args

    const cwd = Instance.directory
    const shellEnv = await Plugin.trigger(
      "shell.env",
      { cwd, sessionID: input.sessionID, callID: part.callID },
      { env: {} },
    )
    const proc = spawn(shell, args, {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...shellEnv.env,
        TERM: "dumb",
      },
    })

    let output = ""

    proc.stdout?.on("data", (chunk) => {
      output += chunk.toString()
      if (part.state.status === "running") {
        part.state.metadata = {
          output: output,
          description: "",
        }
        Session.updatePart(part)
      }
    })

    proc.stderr?.on("data", (chunk) => {
      output += chunk.toString()
      if (part.state.status === "running") {
        part.state.metadata = {
          output: output,
          description: "",
        }
        Session.updatePart(part)
      }
    })

    let aborted = false
    let exited = false

    const kill = () => Shell.killTree(proc, { exited: () => exited })

    if (abort.aborted) {
      aborted = true
      await kill()
    }

    const abortHandler = () => {
      aborted = true
      void kill()
    }

    abort.addEventListener("abort", abortHandler, { once: true })

    await new Promise<void>((resolve) => {
      proc.on("close", () => {
        exited = true
        abort.removeEventListener("abort", abortHandler)
        resolve()
      })
    })

    if (aborted) {
      output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
    }
    msg.time.completed = Date.now()
    await Session.updateMessage(msg)
    if (part.state.status === "running") {
      part.state = {
        status: "completed",
        time: {
          ...part.state.time,
          end: Date.now(),
        },
        input: part.state.input,
        title: "",
        metadata: {
          output,
          description: "",
        },
        output,
      }
      await Session.updatePart(part)
    }
    return { info: msg, parts: [part] }
  }

  export const CommandInput = z.object({
    messageID: Identifier.schema("message").optional(),
    sessionID: Identifier.schema("session"),
    agent: z.string().optional(),
    model: z.string().optional(),
    arguments: z.string(),
    command: z.string(),
    variant: z.string().optional(),
    serviceTier: z.enum(["default", "priority"]).optional(),
    parts: z
      .array(
        z.discriminatedUnion("type", [
          MessageV2.FilePart.omit({
            messageID: true,
            sessionID: true,
          }).partial({
            id: true,
          }),
        ]),
      )
      .optional(),
  })
  export type CommandInput = z.infer<typeof CommandInput>
  const bashRegex = /!`([^`]+)`/g
  // Match [Image N] as single token, quoted strings, or non-space sequences
  const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
  const placeholderRegex = /\$(\d+)/g
  const quoteTrimRegex = /^["']|["']$/g
  /**
   * Regular expression to match @ file references in text
   * Matches @ followed by file paths, excluding commas, periods at end of sentences, and backticks
   * Does not match when preceded by word characters or backticks (to avoid email addresses and quoted references)
   */

  export async function command(input: CommandInput) {
    log.info("command", input)
    const command = await Command.get(input.command)
    const agentName = command.agent ?? input.agent ?? (await Agent.defaultAgent())

    const raw = input.arguments.match(argsRegex) ?? []
    const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))

    const templateCommand = await command.template

    const placeholders = templateCommand.match(placeholderRegex) ?? []
    let last = 0
    for (const item of placeholders) {
      const value = Number(item.slice(1))
      if (value > last) last = value
    }

    // Let the final placeholder swallow any extra arguments so prompts read naturally
    const withArgs = templateCommand.replaceAll(placeholderRegex, (_, index) => {
      const position = Number(index)
      const argIndex = position - 1
      if (argIndex >= args.length) return ""
      if (position === last) return args.slice(argIndex).join(" ")
      return args[argIndex]
    })
    const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
    let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

    // If command doesn't explicitly handle arguments (no $N or $ARGUMENTS placeholders)
    // but user provided arguments, append them to the template
    if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
      template = template + "\n\n" + input.arguments
    }

    const shell = ConfigMarkdown.shell(template)
    if (shell.length > 0) {
      const results = await Promise.all(
        shell.map(async ([, cmd]) => {
          try {
            return await $`${{ raw: cmd }}`.quiet().nothrow().text()
          } catch (error) {
            return `Error executing command: ${error instanceof Error ? error.message : String(error)}`
          }
        }),
      )
      let index = 0
      template = template.replace(bashRegex, () => results[index++])
    }
    template = template.trim()

    const taskModel = await (async () => {
      if (command.model) {
        return Provider.parseModel(command.model)
      }
      if (command.agent) {
        const cmdAgent = await Agent.get(command.agent)
        if (cmdAgent?.model) {
          return cmdAgent.model
        }
      }
      if (input.model) return Provider.parseModel(input.model)
      return await lastModel(input.sessionID)
    })()

    try {
      await Provider.getModel(taskModel.providerID, taskModel.modelID)
    } catch (e) {
      if (Provider.ModelNotFoundError.isInstance(e)) {
        const { providerID, modelID, suggestions } = e.data
        const hint = suggestions?.length ? ` Did you mean: ${suggestions.join(", ")}?` : ""
        Bus.publish(Session.Event.Error, {
          sessionID: input.sessionID,
          error: new NamedError.Unknown({ message: `Model not found: ${providerID}/${modelID}.${hint}` }).toObject(),
        })
      }
      throw e
    }
    const agent = await Agent.get(agentName)
    if (!agent) {
      const available = await Agent.list().then((agents) => agents.filter((a) => !a.hidden).map((a) => a.name))
      const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
      const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
      Bus.publish(Session.Event.Error, {
        sessionID: input.sessionID,
        error: error.toObject(),
      })
      throw error
    }

    const templateParts = await resolvePromptParts(template)
    const isSubtask = (agent.mode === "subagent" && command.subtask !== false) || command.subtask === true
    const parts = isSubtask
      ? [
          {
            type: "subtask" as const,
            agent: agent.name,
            description: command.description ?? "",
            command: input.command,
            model: {
              providerID: taskModel.providerID,
              modelID: taskModel.modelID,
            },
            // TODO: how can we make task tool accept a more complex input?
            prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
          },
        ]
      : [...templateParts, ...(input.parts ?? [])]

    const userAgent = isSubtask ? (input.agent ?? (await Agent.defaultAgent())) : agentName
    const userModel = isSubtask
      ? input.model
        ? Provider.parseModel(input.model)
        : await lastModel(input.sessionID)
      : taskModel

    await Plugin.trigger(
      "command.execute.before",
      {
        command: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
      },
      { parts },
    )

    const result = (await prompt({
      sessionID: input.sessionID,
      messageID: input.messageID,
      model: userModel,
      agent: userAgent,
      parts,
      variant: input.variant,
      serviceTier: input.serviceTier,
    })) as MessageV2.WithParts

    Bus.publish(Command.Event.Executed, {
      name: input.command,
      sessionID: input.sessionID,
      arguments: input.arguments,
      messageID: result.info.id,
    })

    return result
  }

  async function ensureTitle(input: {
    session: Session.Info
    history: MessageV2.WithParts[]
    providerID: string
    modelID: string
  }) {
    if (input.session.parentID) return
    if (!Session.isDefaultTitle(input.session.title)) return

    // Find first non-synthetic user message
    const firstRealUserIdx = input.history.findIndex(
      (m) => m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic),
    )
    if (firstRealUserIdx === -1) return

    const isFirst =
      input.history.filter((m) => m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic))
        .length === 1
    if (!isFirst) return

    // Gather all messages up to and including the first real user message for context
    // This includes any shell/subtask executions that preceded the user's first prompt
    const contextMessages = input.history.slice(0, firstRealUserIdx + 1)
    const firstRealUser = contextMessages[firstRealUserIdx]

    // For subtask-only messages (from command invocations), extract the prompt directly
    // since toModelMessage converts subtask parts to generic "The following tool was executed by the user"
    const subtaskParts = firstRealUser.parts.filter((p) => p.type === "subtask") as MessageV2.SubtaskPart[]
    const hasOnlySubtaskParts = subtaskParts.length > 0 && firstRealUser.parts.every((p) => p.type === "subtask")

    const agent = await Agent.get("title")
    if (!agent) return
    const model = await iife(async () => {
      if (agent.model) return await Provider.getModel(agent.model.providerID, agent.model.modelID)
      return (
        (await Provider.getSmallModel(input.providerID)) ?? (await Provider.getModel(input.providerID, input.modelID))
      )
    })
    const result = await LLM.stream({
      agent,
      user: firstRealUser.info as MessageV2.User,
      system: [],
      small: true,
      tools: {},
      model,
      abort: new AbortController().signal,
      sessionID: input.session.id,
      retries: 2,
      messages: [
        {
          role: "user",
          content: "Generate a title for this conversation:\n",
        },
        ...(hasOnlySubtaskParts
          ? [{ role: "user" as const, content: subtaskParts.map((p) => p.prompt).join("\n") }]
          : await MessageV2.toModelMessages(contextMessages, model)),
      ],
    })
    const text = await Promise.resolve(result.text).catch((err: unknown) =>
      log.error("failed to generate title", { error: err }),
    )
    if (text) {
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned) return

      const title = cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
      return Session.setTitle({ sessionID: input.session.id, title })
    }
  }
}

type WorkflowNudge = {
  code: "child_waiting" | "running_no_transition"
  reason: string
}

function workflowNudgeFor(code: WorkflowNudge["code"]): WorkflowNudge {
  if (code === "child_waiting") {
    return {
      code,
      reason:
        "A spawned agent is waiting for this session to answer it. Resume or otherwise resolve the waiting child before stopping.",
    }
  }
  return {
    code,
    reason:
      "The workflow is still running, but the previous model step stopped without calling workflow.next, workflow.wait_interaction, or workflow.fail.",
  }
}

function workflowNudgeText(nudge?: WorkflowNudge): string {
  if (!nudge) return WORKFLOW_NUDGE
  return [WORKFLOW_NUDGE, "", "Why another model step was forced:", nudge.reason].join("\n")
}

async function recordWorkflowNudge(input: { sessionID: string; messageID: string; nudge: WorkflowNudge }) {
  await Session.updatePart({
    id: Identifier.ascending("part"),
    messageID: input.messageID,
    sessionID: input.sessionID,
    type: "text",
    text: ["Workflow forced another model step.", "", `Reason: ${input.nudge.reason}`].join("\n"),
  } satisfies MessageV2.TextPart)
}

function workflowSystemPrompt(instance: Workflow.Instance): string {
  const step = instance.current_index >= 0 ? instance.steps[instance.current_index] : undefined
  const progress = step
    ? `Step ${instance.current_index + 1}/${instance.steps.length}: "${step.title}" (${step.kind})`
    : `Not yet entered first step (${instance.steps.length} steps total)`

  if (instance.status === "waiting_interaction") {
    return [
      "## Active Workflow — Waiting for User",
      "",
      `Workflow "${instance.title}" (instance_id: ${instance.id}) is paused waiting for user input.`,
      step?.interaction?.message ? `Reason: ${step.interaction.message}` : "",
      "",
      "The user has now replied. Resume executing the current step from where it paused, then call `workflow.next` when done.",
    ]
      .filter(Boolean)
      .join("\n")
  }

  return [
    "## Active Workflow Protocol",
    "",
    `Workflow "${instance.title}" is running. instance_id: ${instance.id}`,
    `Progress: ${progress}`,
    "",
    "You MUST follow these workflow transition rules:",
    "",
    "1. **Advancing (workflow.next)**: When you have completed ALL required actions and context writes for the current step, call `workflow.next` with `result` (what happened) and `context_patch` (values later steps need) to advance. This is the ONLY way to move the workflow forward.",
    "2. **Pausing for user input (workflow.wait_interaction)**: When the step requires user confirmation or you need information only the user can provide, call `workflow.wait_interaction` with a clear message, then STOP and wait for the user to reply.",
    "3. **Editing future steps (workflow.edit)**: When runtime results require changing the remaining plan (e.g., inserting recovery steps after a failure), call `workflow.edit` to insert or delete future steps.",
    "4. **Failing (workflow.fail)**: When an unrecoverable error occurs and the workflow cannot continue, call `workflow.fail` with a clear code and message.",
    "5. **Inspecting (workflow.inspect)**: When you need to review the overall workflow state — all steps, their statuses, and the accumulated context — call `workflow.inspect`. This is read-only and does not change any state.",
    "",
    "Critical rules:",
    "- Only stop for workflow control when the workflow reaches `wait_interaction`; after `completed` or `failed`, continue with an appropriate final response.",
    "- Do NOT assume progress without calling `workflow.next` — no other action advances the workflow.",
    "- After each `workflow.next` or `workflow.start`, carefully read the returned step instructions and policy before acting.",
    "- Each step's policy in the tool response tells you which actions are allowed (wait_interaction, edit). Respect these constraints.",
  ].join("\n")
}
