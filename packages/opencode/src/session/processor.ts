import { MessageV2 } from "./message-v2"
import { Log } from "@/util/log"
import { Identifier } from "@/id/id"
import { Session } from "."
import { Agent } from "@/agent/agent"
import { Snapshot } from "@/snapshot"
import { SessionSummary } from "./summary"
import { Bus } from "@/bus"
import { SessionRetry } from "./retry"
import { SessionStatus } from "./status"
import { Plugin } from "@/plugin"
import type { Provider } from "@/provider/provider"
import { LLM } from "./llm"
import { Config } from "@/config/config"
import { SessionCompaction } from "./compaction"
import { PermissionNext } from "@/permission/next"
import { Question } from "@/question"

export namespace SessionProcessor {
  const DOOM_LOOP_THRESHOLD = 3
  const log = Log.create({ service: "session.processor" })

  export type Info = Awaited<ReturnType<typeof create>>
  export type Result = Awaited<ReturnType<Info["process"]>>

  export function create(input: {
    assistantMessage: MessageV2.Assistant
    sessionID: string
    model: Provider.Model
    abort: AbortSignal
    interactive?: boolean
    checkpoint?: {
      stream(): { signal: AbortSignal; close(): void }
      included?(step: string, ids: string[]): void
    }
    instructions?: string[]
    retry?: {
      count: number
      deadline: number
      delay: number
    }
  }) {
    const toolcalls: Record<string, MessageV2.ToolPart> = {}
    let snapshot: string | undefined
    let blocked = false
    let attempt = 0
    let needsCompaction = false

    async function ensureToolCall(value: { id: string; toolName: string }) {
      const match = toolcalls[value.id]
      if (match) return match
      const part = await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: input.assistantMessage.id,
        sessionID: input.assistantMessage.sessionID,
        type: "tool",
        tool: value.toolName,
        callID: value.id,
        state: {
          status: "pending",
          input: {},
          raw: "",
        },
      })
      toolcalls[value.id] = part as MessageV2.ToolPart
      return toolcalls[value.id]
    }

    async function updateToolCall(toolCallID: string, update: (part: MessageV2.ToolPart) => MessageV2.ToolPart) {
      const match = toolcalls[toolCallID]
      if (!match) return
      const part = await Session.updatePart(update(match))
      toolcalls[toolCallID] = part as MessageV2.ToolPart
      return toolcalls[toolCallID]
    }

    const result = {
      get message() {
        return input.assistantMessage
      },
      updateToolCall,
      async process(streamInput: LLM.StreamInput) {
        log.info("process")
        needsCompaction = false
        const shouldBreak = (await Config.get()).experimental?.continue_loop_on_deny !== true
        snapshot = await Snapshot.track()
        while (true) {
          const steering = input.checkpoint?.stream()
          let currentText: MessageV2.TextPart | undefined
          const reasoningMap: Record<string, MessageV2.ReasoningPart> = {}
          try {
            steering?.signal.throwIfAborted()
            const stream = await LLM.stream(
              steering ? { ...streamInput, abort: AbortSignal.any([input.abort, steering.signal]) } : streamInput,
            )

            for await (const value of stream.fullStream) {
              input.abort.throwIfAborted()
              steering?.signal.throwIfAborted()
              switch (value.type) {
                case "start":
                  input.checkpoint?.included?.(input.assistantMessage.id, input.instructions ?? [])
                  SessionStatus.set(input.sessionID, { type: "busy" })
                  break

                case "reasoning-start":
                  if (value.id in reasoningMap) {
                    continue
                  }
                  const reasoningPart = {
                    id: Identifier.ascending("part"),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "reasoning" as const,
                    text: "",
                    time: {
                      start: Date.now(),
                    },
                    metadata: value.providerMetadata,
                  }
                  reasoningMap[value.id] = reasoningPart
                  await Session.updatePart(reasoningPart)
                  break

                case "reasoning-delta":
                  if (value.id in reasoningMap) {
                    const part = reasoningMap[value.id]
                    part.text += value.text
                    if (value.providerMetadata) part.metadata = value.providerMetadata
                    await Session.updatePartDelta({
                      sessionID: part.sessionID,
                      messageID: part.messageID,
                      partID: part.id,
                      field: "text",
                      delta: value.text,
                    })
                  }
                  break

                case "reasoning-end":
                  if (value.id in reasoningMap) {
                    const part = reasoningMap[value.id]
                    part.text = part.text.trimEnd()

                    part.time = {
                      ...part.time,
                      end: Date.now(),
                    }
                    if (value.providerMetadata) part.metadata = value.providerMetadata
                    await Session.updatePart(part)
                    delete reasoningMap[value.id]
                  }
                  break

                case "tool-input-start":
                  await ensureToolCall(value)
                  break

                case "tool-input-delta":
                  break

                case "tool-input-end":
                  break

                case "tool-call": {
                  await ensureToolCall({ id: value.toolCallId, toolName: value.toolName })
                  const part = await updateToolCall(value.toolCallId, (match) => ({
                    ...match,
                    tool: value.toolName,
                    state:
                      match.state.status === "running"
                        ? {
                            ...match.state,
                            input: value.input,
                          }
                        : {
                            status: "running",
                            input: value.input,
                            time: {
                              start: Date.now(),
                            },
                          },
                    metadata: value.providerMetadata,
                  }))
                  if (part) {
                    const parts = await MessageV2.parts(input.assistantMessage.id)
                    const lastThree = parts.slice(-DOOM_LOOP_THRESHOLD)

                    if (
                      lastThree.length === DOOM_LOOP_THRESHOLD &&
                      lastThree.every(
                        (p) =>
                          p.type === "tool" &&
                          p.tool === value.toolName &&
                          p.state.status !== "pending" &&
                          JSON.stringify(p.state.input) === JSON.stringify(value.input),
                      )
                    ) {
                      const agent = await Agent.get(input.assistantMessage.agent)
                      if (input.interactive === false) throw new PermissionNext.DeniedError(agent.permission)
                      await PermissionNext.ask({
                        permission: "doom_loop",
                        patterns: [value.toolName],
                        sessionID: input.assistantMessage.sessionID,
                        metadata: {
                          tool: value.toolName,
                          input: value.input,
                        },
                        always: [value.toolName],
                        ruleset: agent.permission,
                        signal: input.abort,
                      })
                    }
                  }
                  break
                }
                case "tool-result": {
                  const match = toolcalls[value.toolCallId]
                  if (match && match.state.status === "running") {
                    await Session.updatePart({
                      ...match,
                      state: {
                        status: "completed",
                        input: value.input ?? match.state.input,
                        output: value.output.output,
                        metadata: value.output.metadata,
                        title: value.output.title,
                        time: {
                          start: match.state.time.start,
                          end: Date.now(),
                        },
                        attachments: value.output.attachments,
                      },
                    })

                    delete toolcalls[value.toolCallId]
                  }
                  break
                }

                case "tool-error": {
                  const match = toolcalls[value.toolCallId]
                  if (match && match.state.status === "running") {
                    await Session.updatePart({
                      ...match,
                      state: {
                        status: "error",
                        input: value.input ?? match.state.input,
                        error: (value.error as any).toString(),
                        metadata: match.state.metadata,
                        time: {
                          start: match.state.time.start,
                          end: Date.now(),
                        },
                      },
                    })

                    if (
                      value.error instanceof PermissionNext.RejectedError ||
                      value.error instanceof Question.RejectedError
                    ) {
                      blocked = shouldBreak
                    }
                    delete toolcalls[value.toolCallId]
                  }
                  break
                }
                case "error":
                  throw value.error

                case "start-step":
                  snapshot = snapshot ?? (await Snapshot.track())
                  await Session.updatePart({
                    id: Identifier.ascending("part"),
                    messageID: input.assistantMessage.id,
                    sessionID: input.sessionID,
                    snapshot,
                    type: "step-start",
                  })
                  break

                case "finish-step":
                  const usage = Session.getUsage({
                    model: input.model,
                    usage: value.usage,
                    metadata: value.providerMetadata,
                  })
                  input.assistantMessage.finish = value.finishReason
                  input.assistantMessage.cost += usage.cost
                  input.assistantMessage.tokens = usage.tokens
                  await Session.updatePart({
                    id: Identifier.ascending("part"),
                    reason: value.finishReason,
                    snapshot: await Snapshot.track(),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "step-finish",
                    tokens: usage.tokens,
                    cost: usage.cost,
                  })
                  await Session.updateMessage(input.assistantMessage)
                  if (snapshot) {
                    const patch = await Snapshot.patch(snapshot)
                    if (patch.files.length) {
                      await Session.updatePart({
                        id: Identifier.ascending("part"),
                        messageID: input.assistantMessage.id,
                        sessionID: input.sessionID,
                        type: "patch",
                        hash: patch.hash,
                        files: patch.files,
                      })
                    }
                    snapshot = undefined
                  }
                  SessionSummary.summarize({
                    sessionID: input.sessionID,
                    messageID: input.assistantMessage.parentID,
                  })
                  if (
                    !input.assistantMessage.summary &&
                    (await SessionCompaction.isOverflow({ tokens: usage.tokens, model: input.model }))
                  ) {
                    needsCompaction = true
                  }
                  break

                case "text-start":
                  currentText = {
                    id: Identifier.ascending("part"),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "text",
                    text: "",
                    time: {
                      start: Date.now(),
                    },
                    metadata: value.providerMetadata,
                  }
                  await Session.updatePart(currentText)
                  break

                case "text-delta":
                  if (currentText) {
                    currentText.text += value.text
                    if (value.providerMetadata) currentText.metadata = value.providerMetadata
                    await Session.updatePartDelta({
                      sessionID: currentText.sessionID,
                      messageID: currentText.messageID,
                      partID: currentText.id,
                      field: "text",
                      delta: value.text,
                    })
                  }
                  break

                case "text-end":
                  if (currentText) {
                    currentText.text = currentText.text.trimEnd()
                    const textOutput = await Plugin.trigger(
                      "experimental.text.complete",
                      {
                        sessionID: input.sessionID,
                        messageID: input.assistantMessage.id,
                        partID: currentText.id,
                      },
                      { text: currentText.text },
                    )
                    currentText.text = textOutput.text
                    currentText.time = {
                      start: Date.now(),
                      end: Date.now(),
                    }
                    if (value.providerMetadata) currentText.metadata = value.providerMetadata
                    await Session.updatePart(currentText)
                  }
                  currentText = undefined
                  break

                case "finish":
                  break

                default:
                  log.info("unhandled", {
                    ...value,
                  })
                  continue
              }
              if (needsCompaction) break
            }
          } catch (e: any) {
            if (!steering?.signal.aborted || input.abort.aborted) {
              log.error("process", {
                error: e,
                stack: JSON.stringify(e.stack),
              })
              const error = MessageV2.fromError(e, { providerID: input.model.providerID })
              if (MessageV2.ContextOverflowError.isInstance(error)) {
                needsCompaction = true
                Bus.publish(Session.Event.Error, {
                  sessionID: input.sessionID,
                  error,
                })
              } else {
                const retry = SessionRetry.retryable(error)
                const delay = Math.min(
                  SessionRetry.delay(attempt + 1, error.name === "APIError" ? error : undefined),
                  input.retry?.delay ?? Infinity,
                )
                const allowed =
                  retry !== undefined &&
                  (!input.retry || (attempt < input.retry.count && Date.now() + delay <= input.retry.deadline))
                if (allowed) {
                  attempt++
                  SessionStatus.set(input.sessionID, {
                    type: "retry",
                    attempt,
                    message: retry,
                    next: Date.now() + delay,
                  })
                  await SessionRetry.sleep(
                    delay,
                    steering ? AbortSignal.any([input.abort, steering.signal]) : input.abort,
                  ).catch(() => {})
                  if (!input.abort.aborted && !steering?.signal.aborted) continue
                  if (input.abort.aborted) {
                    blocked = true
                    SessionStatus.set(input.sessionID, { type: "idle" })
                  }
                }
                if (!blocked && !steering?.signal.aborted) {
                  input.assistantMessage.error = error
                  Bus.publish(Session.Event.Error, {
                    sessionID: input.assistantMessage.sessionID,
                    error: input.assistantMessage.error,
                  })
                  SessionStatus.set(input.sessionID, { type: "idle" })
                }
              }
            }
          } finally {
            steering?.close()
            // Streaming deltas only reach the UI; an interrupted stream never emits text-end.
            if (steering?.signal.aborted && !input.abort.aborted) {
              for (const part of [currentText, ...Object.values(reasoningMap)]) {
                if (!part) continue
                await Session.updatePart({ ...part, time: { start: part.time?.start ?? Date.now(), end: Date.now() } })
              }
            }
          }
          if (snapshot) {
            const patch = await Snapshot.patch(snapshot)
            if (patch.files.length) {
              await Session.updatePart({
                id: Identifier.ascending("part"),
                messageID: input.assistantMessage.id,
                sessionID: input.sessionID,
                type: "patch",
                hash: patch.hash,
                files: patch.files,
              })
            }
            snapshot = undefined
          }
          const p = await MessageV2.parts(input.assistantMessage.id)
          for (const part of p) {
            if (part.type === "tool" && part.state.status !== "completed" && part.state.status !== "error") {
              await Session.updatePart({
                ...part,
                state: {
                  ...part.state,
                  status: "error",
                  error: "Tool execution aborted",
                  time: {
                    start: Date.now(),
                    end: Date.now(),
                  },
                },
              })
            }
          }
          input.assistantMessage.time.completed = Date.now()
          await Session.updateMessage(input.assistantMessage)
          if (needsCompaction) return "compact"
          if (blocked) return "stop"
          if (input.assistantMessage.error) return "stop"
          return "continue"
        }
      },
    }
    return result
  }
}
