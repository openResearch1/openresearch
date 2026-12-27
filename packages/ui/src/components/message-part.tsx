import {
  Component,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
  type JSX,
} from "solid-js"
import stripAnsi from "strip-ansi"
import { createStore } from "solid-js/store"
import { Dynamic } from "solid-js/web"
import {
  AgentPart,
  AssistantMessage,
  CollabReturnPart,
  FilePart,
  Message as MessageType,
  Part as PartType,
  ReasoningPart,
  TextPart,
  ToolPart,
  UserMessage,
  Todo,
  QuestionAnswer,
  QuestionInfo,
} from "@opencode-ai/sdk/v2"
import { useData } from "../context"
import type { AgentInfo, AgentTarget } from "../context/data"
import { useFileComponent } from "../context/file"
import { useDialog } from "../context/dialog"
import { type UiI18n, useI18n } from "../context/i18n"
import { GenericTool, ToolCall } from "./basic-tool"
import { Accordion } from "./accordion"
import { Collapsible } from "./collapsible"
import { StickyAccordionHeader } from "./sticky-accordion-header"
import { Card } from "./card"
import { FileIcon } from "./file-icon"
import { Icon } from "./icon"
import { Checkbox } from "./checkbox"
import { DiffChanges } from "./diff-changes"
import { Markdown } from "./markdown"
import { ImagePreview } from "./image-preview"
import { getDirectory as _getDirectory, getFilename } from "@opencode-ai/util/path"
import { checksum } from "@opencode-ai/util/encode"
import { Tooltip } from "./tooltip"
import { IconButton } from "./icon-button"
import { TextShimmer } from "./text-shimmer"
import { list } from "./text-utils"
import { GrowBox } from "./grow-box"
import { COLLAPSIBLE_SPRING } from "./motion"
import { busy, createThrottledValue, useToolFade, useContextToolPending } from "./tool-utils"
import { ContextToolGroupHeader, ContextToolExpandedList, ContextToolRollingResults } from "./context-tool-results"
import { ShellRollingResults } from "./shell-rolling-results"
import { isResearchTool, registerResearchTools, ResearchToolError } from "./research-tools"
import { RemoteTaskTerminalItem } from "./remote-task-terminal-item"
import { SubagentSessionItem } from "./subagent-session-item"
import { atomFile, type AtomFileKind } from "./atom-file"

interface Diagnostic {
  range: {
    start: { line: number; character: number }
    end: { line: number; character: number }
  }
  message: string
  severity?: number
}

function getDiagnostics(
  diagnosticsByFile: Record<string, Diagnostic[]> | undefined,
  filePath: string | undefined,
): Diagnostic[] {
  if (!diagnosticsByFile || !filePath) return []
  const diagnostics = diagnosticsByFile[filePath] ?? []
  return diagnostics.filter((d) => d.severity === 1).slice(0, 3)
}

function DiagnosticsDisplay(props: { diagnostics: Diagnostic[] }): JSX.Element {
  const i18n = useI18n()
  return (
    <Show when={props.diagnostics.length > 0}>
      <div data-component="diagnostics">
        <For each={props.diagnostics}>
          {(diagnostic) => (
            <div data-slot="diagnostic">
              <span data-slot="diagnostic-label">{i18n.t("ui.messagePart.diagnostic.error")}</span>
              <span data-slot="diagnostic-location">
                [{diagnostic.range.start.line + 1}:{diagnostic.range.start.character + 1}]
              </span>
              <span data-slot="diagnostic-message">{diagnostic.message}</span>
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}

export interface MessagePartProps {
  part: PartType
  message: MessageType
  hideDetails?: boolean
  defaultOpen?: boolean
  showAssistantCopyPartID?: string | null
  showTurnDiffSummary?: boolean
  turnDiffSummary?: () => JSX.Element
  animate?: boolean
  working?: boolean
}

export type PartComponent = Component<MessagePartProps>

export const PART_MAPPING: Record<string, PartComponent | undefined> = {}

function relativizeProjectPath(path: string, directory?: string) {
  if (!path) return ""
  if (!directory) return path
  if (directory === "/") return path
  if (directory === "\\") return path
  if (path === directory) return ""

  const separator = directory.includes("\\") ? "\\" : "/"
  const prefix = directory.endsWith(separator) ? directory : directory + separator
  if (!path.startsWith(prefix)) return path
  return path.slice(directory.length)
}

function getDirectory(path: string | undefined) {
  const data = useData()
  return relativizeProjectPath(_getDirectory(path), data.directory)
}

import type { IconProps } from "./icon"

export type ToolInfo = {
  icon: IconProps["name"]
  title: string
  subtitle?: string
}

function agentTitle(i18n: UiI18n, type?: string) {
  if (!type) return i18n.t("ui.tool.agent.default")
  return i18n.t("ui.tool.agent", { type })
}

function named(name: string | undefined) {
  if (!name) return
  const match = /^(atom|experiment|exp):\s*(.+)$/i.exec(name.trim())
  if (!match) return
  return { type: match[1]!.toLowerCase() === "atom" ? "atom" : "experiment", name: match[2]!.trim() }
}

function clean(name: string | undefined, type: string) {
  if (!name) return
  const prefix = type === "atom" ? /^(?:atom:\s*)+/i : type === "experiment" ? /^(?:(?:experiment|exp):\s*)+/i : undefined
  if (!prefix) return name
  return name.replace(prefix, "").trim() || name
}

function localAgentInfo(store: ReturnType<typeof useData>["store"], target: AgentTarget): AgentInfo | undefined {
  if (!target.agentId && !target.sessionId && !target.atomId && !target.experimentId) return
  const tools = Object.values(store.part)
    .flat()
    .filter((part): part is ToolPart => part.type === "tool")
    .filter((part) => {
      const meta = "metadata" in part.state ? part.state.metadata : undefined
      const agent = meta?.agentId ?? meta?.agent_id
      const session = meta?.sessionId ?? meta?.session_id
      const atom = meta?.atomId ?? part.state.input.atom_id
      const experiment = meta?.expId ?? meta?.exp_id ?? part.state.input.expId ?? part.state.input.exp_id
      return (
        (target.agentId && agent === target.agentId) ||
        (target.sessionId && session === target.sessionId) ||
        (target.atomId && atom === target.atomId) ||
        (target.experimentId && experiment === target.experimentId)
      )
    })

  const match = (tool: string) => tools.find((part) => part.tool === tool)
  const callback = Object.values(store.part)
    .flat()
    .filter((part): part is CollabReturnPart => part.type === "collab_return")
    .findLast(
      (part) =>
        (target.agentId && part.childAgentId === target.agentId) ||
        (target.sessionId && part.childSessionId === target.sessionId),
    )
  const callbackInfo = named(callback?.childName)
  const sessionId = target.sessionId ?? callback?.childSessionId ?? tools
    .map((part) => "metadata" in part.state ? part.state.metadata : undefined)
    .map((meta) => meta?.sessionId ?? meta?.session_id)
    .find((id): id is string => typeof id === "string" && !!id)
  if (callbackInfo) return { ...target, ...callbackInfo, sessionId }

  const session = sessionId ? store.session.find((item) => item.id === sessionId) : undefined
  const sessionInfo = named(session?.title)
  if (sessionInfo) return { ...target, ...sessionInfo, sessionId }

  const delegate = match("delegate_atom")
  if (delegate) {
    const atomId = target.atomId ?? (delegate.state.input.atom_id as string | undefined)
    const atom = Object.values(store.part)
      .flat()
      .flatMap((part) => (part.type === "text" ? [part.metadata?.opencodeAtom] : []))
      .find((value) => {
        if (!value || typeof value !== "object") return false
        return "atomId" in value && value.atomId === atomId
      }) as { name?: unknown } | undefined
    return {
      ...target,
      type: "atom",
      sessionId,
      name: typeof atom?.name === "string" ? atom.name : undefined,
      atomId,
    }
  }

  const experiment = match("experiment_create")
  if (experiment) {
    const meta = "metadata" in experiment.state ? experiment.state.metadata : undefined
    return {
      ...target,
      type: "experiment",
      sessionId,
      name: typeof experiment.state.input.expName === "string" ? experiment.state.input.expName : undefined,
      experimentId: target.experimentId ?? (meta?.expId as string | undefined),
    }
  }
  const spawn = match("spawn_agent")
  if (spawn) {
    const type = spawn.state.input.agent_type ?? spawn.state.input.subagent_type
    if (typeof type === "string" && type) {
      return {
        ...target,
        type,
        sessionId,
        name: typeof spawn.state.input.name === "string" ? spawn.state.input.name : undefined,
      }
    }
  }
  const task = match("task")
  if (task) {
    const type = task.state.input.subagent_type
    if (typeof type === "string" && type) {
      return {
        ...target,
        type,
        name: typeof task.state.input.description === "string" ? task.state.input.description : undefined,
      }
    }
  }
  if (callback?.childName) return { ...target, type: "agent", name: callback.childName, sessionId }
}

function useAgentInfo(target: () => AgentTarget, forced?: () => string | undefined) {
  const data = useData()
  const local = createMemo(() => localAgentInfo(data.store, target()))
  const known = () => local()?.name && local()?.type !== "agent"
  const [resolved, setResolved] = createSignal<AgentInfo>()
  let version = 0
  createEffect(
    on(
      () => {
        const value = target()
        return [value.agentId, value.sessionId, value.atomId, value.experimentId].join("\n")
      },
      () => {
        const value = target()
        const current = ++version
        setResolved(undefined)
        if (known()) return
        if (!value.agentId && !value.sessionId && !value.atomId && !value.experimentId) return
        void Promise.resolve(data.resolveAgentInfo?.(value))
          .then((info) => {
            if (current === version) setResolved(info)
          })
          .catch(() => undefined)
      },
    ),
  )
  onCleanup(() => version++)
  return createMemo(() => {
    const found = known() ? local() : (resolved() ?? local())
    const type = forced?.() ?? found?.type ?? "agent"
    return { ...target(), ...found, type, name: clean(found?.name, type) }
  })
}

function hasCallback(
  store: ReturnType<typeof useData>["store"],
  partID: string | undefined,
  agentId?: string,
  sessionId?: string,
) {
  if (!partID || (!agentId && !sessionId)) return false
  const launch = Object.values(store.part)
    .flat()
    .find((part): part is ToolPart => part.type === "tool" && part.id === partID)
  if (!launch) return false
  const order = new Map((store.message[launch.sessionID] ?? []).map((message, index) => [message.id, index]))
  const start = order.get(launch.messageID)
  if (start === undefined) return false
  return Object.values(store.part)
    .flat()
    .filter((part): part is CollabReturnPart => part.type === "collab_return" && part.sessionID === launch.sessionID)
    .some((part) => {
      if (!["child_done", "child_failed", "child_waiting"].includes(part.kind)) return false
      const match = (agentId && part.childAgentId === agentId) || (sessionId && part.childSessionId === sessionId)
      if (!match) return false
      const index = order.get(part.messageID)
      return index !== undefined && index > start
    })
}

function taskTitle(...values: unknown[]) {
  return values
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim().split("\n").find((line) => line.trim())?.replace(/^#+\s*/, ""))
    .find((value): value is string => !!value)
}

const subagents = new Set(["task", "spawn_agent", "resume_agent", "delegate_atom", "delegate_experiment"])
const coordination = new Set(["steer_agent", "pause_agent", "report_parent"])

function action(i18n: UiI18n, tool: string, input: Record<string, unknown>) {
  if (tool === "report_parent") return i18n.t("ui.collab.report")
  if (tool === "pause_agent") return i18n.t(input.paused === false ? "ui.collab.unpause" : "ui.collab.pause")
  return i18n.t(input.priority === "urgent" ? "ui.collab.urgent" : "ui.collab.steer")
}

export function getToolInfo(tool: string, input: any = {}): ToolInfo {
  const i18n = useI18n()
  switch (tool) {
    case "steer_agent":
    case "pause_agent":
    case "report_parent":
      return { icon: "bubble-5", title: action(i18n, tool, input) }
    case "delegate_experiment":
      return { icon: "task", title: i18n.t("ui.collab.delegate"), subtitle: taskTitle(input.prompt) }
    case "read":
      return {
        icon: "glasses",
        title: i18n.t("ui.tool.read"),
        subtitle: input.filePath ? getFilename(input.filePath) : undefined,
      }
    case "list":
      return {
        icon: "bullet-list",
        title: i18n.t("ui.tool.list"),
        subtitle: input.path ? getFilename(input.path) : undefined,
      }
    case "glob":
      return {
        icon: "magnifying-glass-menu",
        title: i18n.t("ui.tool.glob"),
        subtitle: input.pattern,
      }
    case "grep":
      return {
        icon: "magnifying-glass-menu",
        title: i18n.t("ui.tool.grep"),
        subtitle: input.pattern,
      }
    case "webfetch":
      return {
        icon: "window-cursor",
        title: i18n.t("ui.tool.webfetch"),
        subtitle: input.url,
      }
    case "websearch":
      return {
        icon: "window-cursor",
        title: i18n.t("ui.tool.websearch"),
        subtitle: input.query,
      }
    case "codesearch":
      return {
        icon: "code",
        title: i18n.t("ui.tool.codesearch"),
        subtitle: input.query,
      }
    case "huggingface_search":
      return {
        icon: "window-cursor",
        title: i18n.t("ui.tool.huggingface_search"),
        subtitle: input.query,
      }
    case "modelscope_search":
      return {
        icon: "window-cursor",
        title: i18n.t("ui.tool.modelscope_search"),
        subtitle: input.query,
      }
    case "task": {
      const type =
        typeof input.subagent_type === "string" && input.subagent_type
          ? input.subagent_type[0]!.toUpperCase() + input.subagent_type.slice(1)
          : undefined
      return {
        icon: "task",
        title: agentTitle(i18n, type),
        subtitle: input.description,
      }
    }
    case "bash":
      return {
        icon: "console",
        title: i18n.t("ui.tool.shell"),
        subtitle: input.description,
      }
    case "ssh":
      return {
        icon: "server",
        title: i18n.t("ui.tool.shell"),
        subtitle: input.description,
      }
    case "experiment_remote_task_get":
      return {
        icon: "mcp",
        title: "Remote task",
        subtitle: input.expId,
      }
    case "remote_terminal_start":
      return {
        icon: "server",
        title: "Remote terminal",
        subtitle: input.title ?? input.serverId,
      }
    case "remote_terminal_write":
      return {
        icon: "console",
        title: "Write to terminal",
        subtitle: input.ptyID,
      }
    case "remote_terminal_read":
      return {
        icon: "eye",
        title: "Read terminal",
        subtitle: input.ptyID,
      }
    case "remote_terminal_wait":
      return {
        icon: "server",
        title: "Wait for terminal",
        subtitle: input.pattern ?? input.ptyID,
      }
    case "remote_terminal_list":
      return {
        icon: "server",
        title: "Remote terminals",
      }
    case "remote_terminal_stop":
      return {
        icon: "stop",
        title: "Stop terminal",
        subtitle: input.ptyID,
      }
    case "edit":
      return {
        icon: "code-lines",
        title: i18n.t("ui.messagePart.title.edit"),
        subtitle: input.filePath ? getFilename(input.filePath) : undefined,
      }
    case "write":
      return {
        icon: "code-lines",
        title: i18n.t("ui.messagePart.title.write"),
        subtitle: input.filePath ? getFilename(input.filePath) : undefined,
      }
    case "apply_patch":
      return {
        icon: "code-lines",
        title: i18n.t("ui.tool.patch"),
        subtitle: input.files?.length
          ? `${input.files.length} ${i18n.t(input.files.length > 1 ? "ui.common.file.other" : "ui.common.file.one")}`
          : undefined,
      }
    case "todowrite":
      return {
        icon: "checklist",
        title: i18n.t("ui.tool.todos"),
      }
    case "todoread":
      return {
        icon: "checklist",
        title: i18n.t("ui.tool.todos.read"),
      }
    case "question":
      return {
        icon: "bubble-5",
        title: i18n.t("ui.tool.questions"),
      }
    case "workflow":
      return {
        icon: "checklist",
        title: i18n.t("ui.tool.workflow"),
        subtitle: typeof input.action === "string" ? input.action : undefined,
      }
    case "skill":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.skill"),
        subtitle: typeof input.name === "string" ? input.name : undefined,
      }
    default:
      return {
        icon: "mcp",
        title: tool,
      }
  }
}

function urls(text: string | undefined) {
  if (!text) return []
  const seen = new Set<string>()
  return [...text.matchAll(/https?:\/\/[^\s<>"'`)\]]+/g)]
    .map((item) => item[0].replace(/[),.;:!?]+$/g, ""))
    .filter((item) => {
      if (seen.has(item)) return false
      seen.add(item)
      return true
    })
}

const CONTEXT_GROUP_TOOLS = new Set(["read", "glob", "grep", "list"])
const HIDDEN_TOOLS = new Set(["todowrite", "todoread"])

function createGroupOpenState() {
  const [state, setState] = createStore<Record<string, boolean>>({})
  const read = (key?: string, collapse?: boolean) => {
    if (!key) return true
    const value = state[key]
    if (value !== undefined) return value
    return !collapse
  }
  const controlled = (key?: string) => {
    if (!key) return false
    return state[key] !== undefined
  }
  const write = (key: string, value: boolean) => {
    setState(key, value)
  }
  return { read, controlled, write }
}

function renderable(part: PartType, showReasoningSummaries = true) {
  if (part.type === "tool") {
    if (HIDDEN_TOOLS.has(part.tool)) return false
    if (part.tool === "question") return part.state.status !== "pending" && part.state.status !== "running"
    return true
  }
  if (part.type === "text") return !!part.text?.trim()
  if (part.type === "reasoning") return showReasoningSummaries && !!part.text?.trim()
  return !!PART_MAPPING[part.type]
}

function toolDefaultOpen(tool: string, shell = false, edit = false) {
  if (tool === "bash" || tool === "ssh") return shell
  if (tool === "edit" || tool === "write") return edit
  if (tool === "apply_patch") return false
}

function partDefaultOpen(part: PartType, shell = false, edit = false) {
  if (part.type !== "tool") return
  return toolDefaultOpen(part.tool, shell, edit)
}

function PartGrow(props: {
  children: JSX.Element
  animate?: boolean
  animateToggle?: boolean
  gap?: number
  fade?: boolean
  edge?: boolean
  edgeHeight?: number
  edgeOpacity?: number
  edgeIdle?: number
  edgeFade?: number
  edgeRise?: number
  grow?: boolean
  watch?: boolean
  open?: boolean
  spring?: import("./motion").SpringConfig
  toggleSpring?: import("./motion").SpringConfig
}) {
  return (
    <GrowBox
      animate={props.animate !== false}
      animateToggle={props.animateToggle}
      fade={props.fade}
      edge={props.edge}
      edgeHeight={props.edgeHeight}
      edgeOpacity={props.edgeOpacity}
      edgeIdle={props.edgeIdle}
      edgeFade={props.edgeFade}
      edgeRise={props.edgeRise}
      gap={props.gap}
      grow={props.grow}
      watch={props.watch}
      open={props.open}
      spring={props.spring}
      toggleSpring={props.toggleSpring}
      slot="assistant-part-grow"
    >
      {props.children}
    </GrowBox>
  )
}

export function AssistantParts(props: {
  messages: AssistantMessage[]
  showAssistantCopyPartID?: string | null
  showTurnDiffSummary?: boolean
  turnDiffSummary?: () => JSX.Element
  working?: boolean
  showReasoningSummaries?: boolean
  shellToolDefaultOpen?: boolean
  editToolDefaultOpen?: boolean
  animate?: boolean
}) {
  const data = useData()
  const emptyParts: PartType[] = []
  const groupState = createGroupOpenState()
  const grouped = createMemo(() => {
    const keys: string[] = []
    const items: Record<
      string,
      | {
          type: "part"
          part: PartType
          message: AssistantMessage
          context?: boolean
          groupKey?: string
          afterTool?: boolean
          groupTail?: boolean
          groupParts?: { part: ToolPart; message: AssistantMessage }[]
        }
      | {
          type: "context"
          groupKey: string
          parts: { part: ToolPart; message: AssistantMessage }[]
          tail: boolean
          afterTool: boolean
        }
    > = {}
    const push = (key: string, item: (typeof items)[string]) => {
      keys.push(key)
      items[key] = item
    }
    const id = (part: PartType) => {
      if (part.type === "tool") return part.callID || part.id
      return part.id
    }
    const parts = props.messages.flatMap((message) =>
      list(data.store.part?.[message.id], emptyParts)
        .filter((part) => renderable(part, props.showReasoningSummaries ?? true))
        .map((part) => ({ message, part })),
    )

    let start = -1

    const flush = (end: number, tail: boolean, afterTool: boolean) => {
      if (start < 0) return
      const group = parts
        .slice(start, end + 1)
        .filter((entry): entry is { part: ToolPart; message: AssistantMessage } => isContextGroupTool(entry.part))
      if (!group.length) {
        start = -1
        return
      }
      const groupKey = `context:${group[0].message.id}:${id(group[0].part)}`
      push(groupKey, {
        type: "context",
        groupKey,
        parts: group,
        tail,
        afterTool,
      })
      group.forEach((entry) => {
        push(`part:${entry.message.id}:${id(entry.part)}`, {
          type: "part",
          part: entry.part,
          message: entry.message,
          context: true,
          groupKey,
          afterTool,
          groupTail: tail,
          groupParts: group,
        })
      })
      start = -1
    }
    parts.forEach((item, index) => {
      if (isContextGroupTool(item.part)) {
        if (start < 0) start = index
        return
      }

      flush(index - 1, false, (item as { part: PartType }).part.type === "tool")
      push(`part:${item.message.id}:${id(item.part)}`, { type: "part", part: item.part, message: item.message })
    })

    flush(parts.length - 1, true, false)
    return { keys, items }
  })

  const last = createMemo(() => grouped().keys.at(-1))

  return (
    <div data-component="assistant-parts">
      <For each={grouped().keys}>
        {(key) => {
          const item = createMemo(() => grouped().items[key])
          const ctx = createMemo(() => {
            const value = item()
            if (!value) return
            if (value.type !== "context") return
            return value
          })
          const part = createMemo(() => {
            const value = item()
            if (!value) return
            if (value.type !== "part") return
            return value
          })
          const tail = createMemo(() => last() === key)
          const tool = createMemo(() => {
            const value = part()
            if (!value) return false
            return value.part.type === "tool"
          })
          const context = createMemo(() => !!part()?.context)
          const contextSpring = createMemo(() => {
            const entry = part()
            if (!entry?.context) return undefined
            if (!groupState.controlled(entry.groupKey)) return undefined
            return COLLAPSIBLE_SPRING
          })
          const contextOpen = createMemo(() => {
            const value = ctx()
            if (value) return groupState.read(value.groupKey, true)
            return groupState.read(part()?.groupKey, true)
          })
          const visible = createMemo(() => {
            if (!context()) return true
            if (ctx()) return true
            return false
          })

          const turnSummary = createMemo(() => {
            const value = part()
            if (!value) return false
            if (value.part.type !== "text") return false
            if (!props.showTurnDiffSummary) return false
            return props.showAssistantCopyPartID === value.part.id
          })
          const fade = createMemo(() => {
            if (ctx()) return true
            return tool()
          })
          const edge = createMemo(() => {
            const entry = part()
            if (!entry) return false
            if (entry.part.type !== "text") return false
            if (!props.working) return false
            return tail()
          })
          const watch = createMemo(() => !context() && !tool() && tail() && !turnSummary())
          const ctxPartsCache = new Map<string, ToolPart>()
          let ctxPartsPrev: ToolPart[] = []
          const ctxParts = createMemo(() => {
            const parts = ctx()?.parts ?? []
            if (parts.length === 0 && ctxPartsPrev.length > 0) return ctxPartsPrev
            const result: ToolPart[] = []
            for (const item of parts) {
              const k = item.part.callID || item.part.id
              const cached = ctxPartsCache.get(k)
              if (cached) {
                result.push(cached)
              } else {
                ctxPartsCache.set(k, item.part)
                result.push(item.part)
              }
            }
            ctxPartsPrev = result
            return result
          })
          const ctxPending = useContextToolPending(ctxParts, () => !!(props.working && ctx()?.tail))
          const shell = createMemo(() => {
            const value = part()
            if (!value) return
            if (value.part.type !== "tool") return
            if (value.part.tool !== "bash" && value.part.tool !== "ssh") return
            return value.part
          })
          const kind = createMemo(() => {
            if (ctx()) return "context"
            if (shell()) return "shell"
            const value = part()
            if (!value) return "part"
            return value.part.type
          })
          const shown = createMemo(() => {
            if (ctx()) return true
            if (shell()) return true
            const entry = part()
            if (!entry) return false
            return !entry.context
          })
          const partGrowProps = () => ({
            animate: props.animate,
            gap: 0,
            fade: fade(),
            edge: edge(),
            edgeHeight: 20,
            edgeOpacity: 0.95,
            edgeIdle: 100,
            edgeFade: 0.6,
            edgeRise: 0.1,
            grow: true,
            watch: watch(),
            animateToggle: true,
            open: visible(),
            toggleSpring: contextSpring(),
          })
          return (
            <Show when={shown()}>
              <div data-component="assistant-part-item" data-kind={kind()} data-last={tail() ? "true" : "false"}>
                <Show when={ctx()}>
                  {(entry) => (
                    <>
                      <PartGrow {...partGrowProps()}>
                        <ContextToolGroupHeader
                          parts={ctxParts()}
                          pending={ctxPending()}
                          open={contextOpen()}
                          onOpenChange={(value: boolean) => groupState.write(entry().groupKey, value)}
                        />
                      </PartGrow>
                      <ContextToolExpandedList parts={ctxParts()} expanded={contextOpen() && !ctxPending()} />
                      <ContextToolRollingResults parts={ctxParts()} pending={contextOpen() && ctxPending()} />
                    </>
                  )}
                </Show>
                <Show when={shell()}>
                  {(value) => (
                    <ShellRollingResults
                      part={value()}
                      animate={props.animate}
                      defaultOpen={props.shellToolDefaultOpen}
                    />
                  )}
                </Show>
                <Show when={!shell() ? part() : undefined}>
                  {(entry) => (
                    <Show when={!entry().context}>
                      <PartGrow {...partGrowProps()}>
                        <div>
                          <Part
                            part={entry().part}
                            message={entry().message}
                            showAssistantCopyPartID={props.showAssistantCopyPartID}
                            showTurnDiffSummary={props.showTurnDiffSummary}
                            turnDiffSummary={props.turnDiffSummary}
                            defaultOpen={partDefaultOpen(
                              entry().part,
                              props.shellToolDefaultOpen,
                              props.editToolDefaultOpen,
                            )}
                            hideDetails={false}
                            animate={props.animate}
                            working={props.working}
                          />
                        </div>
                      </PartGrow>
                    </Show>
                  )}
                </Show>
              </div>
            </Show>
          )
        }}
      </For>
    </div>
  )
}

function isContextGroupTool(part: PartType): part is ToolPart {
  return part.type === "tool" && CONTEXT_GROUP_TOOLS.has(part.tool)
}

function ExaOutput(props: { output?: string }) {
  const links = createMemo(() => urls(props.output))

  return (
    <Show when={links().length > 0}>
      <div data-component="exa-tool-output">
        <div data-slot="exa-tool-links">
          <For each={links()}>
            {(url) => (
              <a
                data-slot="exa-tool-link"
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => event.stopPropagation()}
              >
                {url}
              </a>
            )}
          </For>
        </div>
      </div>
    </Show>
  )
}

export function registerPartComponent(type: string, component: PartComponent) {
  PART_MAPPING[type] = component
}

export function UserMessageDisplay(props: {
  message: UserMessage
  parts: PartType[]
  interrupted?: boolean
  animate?: boolean
  queued?: boolean
}) {
  const data = useData()
  const dialog = useDialog()
  const i18n = useI18n()
  const [copied, setCopied] = createSignal(false)

  const textPart = createMemo(
    () => props.parts?.find((p) => p.type === "text" && !(p as TextPart).synthetic) as TextPart | undefined,
  )

  const text = createMemo(() => textPart()?.text || "")

  // Collab auto-wake posts parts like `collab_return` as user-role messages so
  // the parent LLM's next turn can see them. Render them inline via PART_MAPPING
  // so the user-side shows a compact "child completed" card rather than a blank
  // message block between intermediate turns.
  //
  // Filter to parts that actually render SOMETHING visible. Keep this aligned
  // with CollabReturnPartDisplay so the wrapping chrome doesn't reserve blank
  // space for hidden progress/system pings.
  const isVisibleSystemPart = (p: PartType): boolean => {
    if (!PART_MAPPING[p.type]) return false
    if (p.type === "text" || p.type === "file") return false
    if (p.type === "collab_return")
      return ["child_done", "child_failed", "child_waiting", "child_attention", "child_milestone", "remote_task_terminal", "scheduled_task_due"].includes(
        (p as unknown as { kind: string }).kind,
      )
    return true
  }
  const systemParts = createMemo(() => (props.parts?.filter(isVisibleSystemPart) ?? []) as PartType[])

  const files = createMemo(() => (props.parts?.filter((p) => p.type === "file") as FilePart[]) ?? [])

  const attachments = createMemo(() =>
    (files() ?? []).filter((f) => {
      const mime = f.mime
      return mime.startsWith("image/") || mime === "application/pdf"
    }),
  )

  const inlineFiles = createMemo(() =>
    files().filter((f) => {
      const mime = f.mime
      return !mime.startsWith("image/") && mime !== "application/pdf" && f.source?.text?.start !== undefined
    }),
  )

  const agents = createMemo(() => (props.parts?.filter((p) => p.type === "agent") as AgentPart[]) ?? [])

  const model = createMemo(() => {
    const providerID = props.message.model?.providerID
    const modelID = props.message.model?.modelID
    if (!providerID || !modelID) return ""
    const match = data.store.provider?.all?.find((p) => p.id === providerID)
    return match?.models?.[modelID]?.name ?? modelID
  })

  const stamp = createMemo(() => {
    const created = props.message?.time?.created
    if (typeof created !== "number") return ""
    const date = new Date(created)
    const hours = date.getHours()
    const hour12 = hours % 12 || 12
    const minute = String(date.getMinutes()).padStart(2, "0")
    return `${hour12}:${minute} ${hours < 12 ? "AM" : "PM"}`
  })

  const userMeta = createMemo(() => {
    const agent = props.message.agent
    const items = [agent ? agent[0]?.toUpperCase() + agent.slice(1) : "", model(), stamp()]
    return items.filter((x) => !!x).join("\u00A0\u00B7\u00A0")
  })

  const openImagePreview = (url: string, alt?: string) => {
    dialog.show(() => <ImagePreview src={url} alt={alt} />)
  }

  const handleCopy = async () => {
    const content = text()
    if (!content) return
    await navigator.clipboard.writeText(content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  // When the message has nothing visible at all (e.g. auto-wake posted only
  // hidden progress pings), skip rendering entirely so no empty bubble shows
  // up between intermediate rounds.
  const empty = createMemo(() => !text() && files().length === 0 && systemParts().length === 0)
  // When the message is driven entirely by framework parts (e.g. collab auto-wake
  // where the only visible part is a `child_done` card), skip the standard
  // user-message chrome — padding / copy button / meta line don't apply to
  // framework injections.
  const onlySystem = createMemo(() => systemParts().length > 0 && !text() && files().length === 0)

  return (
    <Show when={!empty()}>
      <Show
        when={!onlySystem()}
        fallback={
          <div data-component="user-message-system" class="w-full min-w-0 self-stretch">
            <For each={systemParts()}>{(part) => <Part part={part} message={props.message} />}</For>
          </div>
        }
      >
        <GrowBox animate={!!props.animate} fade class="w-full min-w-0 self-stretch max-w-full">
          <div data-component="user-message" data-interrupted={props.interrupted ? "" : undefined}>
            <Show when={systemParts().length > 0}>
              <div data-slot="user-message-system-parts" class="w-full">
                <For each={systemParts()}>{(part) => <Part part={part} message={props.message} />}</For>
              </div>
            </Show>
            <div data-slot="user-message-inner">
              <Show when={attachments().length > 0}>
                <div data-slot="user-message-attachments">
                  <For each={attachments()}>
                    {(file) => (
                      <div
                        data-slot="user-message-attachment"
                        data-type={file.mime.startsWith("image/") ? "image" : "file"}
                        data-queued={props.queued ? "" : undefined}
                        onClick={() => {
                          if (file.mime.startsWith("image/") && file.url) {
                            openImagePreview(file.url, file.filename)
                          }
                        }}
                      >
                        <Show
                          when={file.mime.startsWith("image/") && file.url}
                          fallback={
                            <div data-slot="user-message-attachment-icon">
                              <Icon name="folder" />
                            </div>
                          }
                        >
                          <img
                            data-slot="user-message-attachment-image"
                            src={file.url}
                            alt={file.filename ?? i18n.t("ui.message.attachment.alt")}
                          />
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
              <Show when={text()}>
                <>
                  <div data-slot="user-message-body">
                    <div data-slot="user-message-text" data-queued={props.queued ? "" : undefined}>
                      <HighlightedText text={text()} references={inlineFiles()} agents={agents()} />
                    </div>
                    <GrowBox animate={!!props.animate} open={!!props.queued}>
                      <div data-slot="user-message-queued-indicator">
                        <TextShimmer text={i18n.t("ui.message.queued")} />
                      </div>
                    </GrowBox>
                  </div>
                  <div data-slot="user-message-copy-wrapper" data-interrupted={props.interrupted ? "" : undefined}>
                    <Show when={userMeta()}>
                      <span data-slot="user-message-meta" class="text-12-regular text-text-weak cursor-default">
                        {userMeta()}
                      </span>
                    </Show>
                    <Tooltip
                      value={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copyMessage")}
                      placement="top"
                      gutter={4}
                    >
                      <IconButton
                        icon={copied() ? "check" : "copy"}
                        size="normal"
                        variant="ghost"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(event) => {
                          event.stopPropagation()
                          handleCopy()
                        }}
                        aria-label={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copyMessage")}
                      />
                    </Tooltip>
                  </div>
                </>
              </Show>
            </div>
          </div>
        </GrowBox>
      </Show>
    </Show>
  )
}

type HighlightSegment = { text: string; type?: "file" | "agent" }

function HighlightedText(props: { text: string; references: FilePart[]; agents: AgentPart[] }) {
  const segments = createMemo(() => {
    const text = props.text ?? ""
    if (!text) return [{ text: "" }] as HighlightSegment[]

    const allRefs: { start: number; end: number; type: "file" | "agent" }[] = [
      ...props.references
        .filter((r) => r.source?.text?.start !== undefined && r.source?.text?.end !== undefined)
        .map((r) => ({ start: r.source!.text!.start, end: r.source!.text!.end, type: "file" as const })),
      ...props.agents
        .filter((a) => a.source?.start !== undefined && a.source?.end !== undefined)
        .map((a) => ({ start: a.source!.start, end: a.source!.end, type: "agent" as const })),
    ].sort((a, b) => a.start - b.start)

    const result: HighlightSegment[] = []
    let lastIndex = 0

    for (const ref of allRefs) {
      if (ref.start < lastIndex) continue

      if (ref.start > lastIndex) {
        result.push({ text: text.slice(lastIndex, ref.start) })
      }

      result.push({ text: text.slice(ref.start, ref.end), type: ref.type })
      lastIndex = ref.end
    }

    if (lastIndex < text.length) {
      result.push({ text: text.slice(lastIndex) })
    }

    return result
  })

  return <For each={segments()}>{(segment) => <span data-highlight={segment.type}>{segment.text}</span>}</For>
}

export function Part(props: MessagePartProps) {
  const component = createMemo(() => PART_MAPPING[props.part.type])
  return (
    <Show when={component()}>
      <Dynamic
        component={component()}
        part={props.part}
        message={props.message}
        hideDetails={props.hideDetails}
        defaultOpen={props.defaultOpen}
        showAssistantCopyPartID={props.showAssistantCopyPartID}
        showTurnDiffSummary={props.showTurnDiffSummary}
        turnDiffSummary={props.turnDiffSummary}
        animate={props.animate}
        working={props.working}
      />
    </Show>
  )
}

export interface ToolProps {
  input: Record<string, any>
  metadata: Record<string, any>
  tool: string
  partID?: string
  callID?: string
  output?: string
  status?: string
  hideDetails?: boolean
  defaultOpen?: boolean
  forceOpen?: boolean
  locked?: boolean
  animate?: boolean
  reveal?: boolean
}

export type ToolComponent = Component<ToolProps>

const atomLabels = {
  claim: "ui.tool.research.claim",
  evidence: "ui.tool.research.evidence",
  assessment: "ui.tool.research.assessment",
} as const

function atomLabel(i18n: UiI18n, kind: AtomFileKind) {
  return i18n.t(atomLabels[kind])
}

function atomBadge(i18n: UiI18n, kind: AtomFileKind) {
  return `${i18n.t("ui.tool.research.family.atom")} · ${atomLabel(i18n, kind)}`
}

function atomPathBadge(i18n: UiI18n, path: string) {
  const atom = atomFile(path)
  return atom ? atomBadge(i18n, atom.kind) : undefined
}

const state: Record<
  string,
  {
    name: string
    render?: ToolComponent
  }
> = {}

export function registerTool(input: { name: string; render?: ToolComponent }) {
  state[input.name] = input
  return input
}

export function getTool(name: string) {
  return state[name]?.render
}

export const ToolRegistry = {
  register: registerTool,
  render: getTool,
}

registerResearchTools(ToolRegistry.register)

function ToolFileAccordion(props: { path: string; badge?: string; actions?: JSX.Element; children: JSX.Element }) {
  const value = createMemo(() => props.path || "tool-file")

  return (
    <Accordion
      multiple
      data-scope="apply-patch"
      style={{ "--sticky-accordion-offset": "37px" }}
      defaultValue={[value()]}
    >
      <Accordion.Item value={value()}>
        <StickyAccordionHeader>
          <Accordion.Trigger>
            <div data-slot="apply-patch-trigger-content">
              <div data-slot="apply-patch-file-info">
                <FileIcon node={{ path: props.path, type: "file" }} />
                <div data-slot="apply-patch-file-name-container">
                  <Show when={props.path.includes("/")}>
                    <span data-slot="apply-patch-directory">{`\u202A${getDirectory(props.path)}\u202C`}</span>
                  </Show>
                  <span data-slot="apply-patch-filename">{getFilename(props.path)}</span>
                  <Show when={props.badge}>{(badge) => <span data-slot="atom-file-badge">{badge()}</span>}</Show>
                </div>
              </div>
              <div data-slot="apply-patch-trigger-actions">
                {props.actions}
                <Icon name="chevron-grabber-vertical" size="small" />
              </div>
            </div>
          </Accordion.Trigger>
        </StickyAccordionHeader>
        <Accordion.Content>{props.children}</Accordion.Content>
      </Accordion.Item>
    </Accordion>
  )
}

PART_MAPPING["tool"] = function ToolPartDisplay(props) {
  const data = useData()
  const i18n = useI18n()
  const part = props.part as ToolPart
  const hideQuestion = createMemo(() => part.tool === "question" && busy(part.state.status))

  const emptyInput: Record<string, any> = {}
  const emptyMetadata: Record<string, any> = {}

  const input = () => part.state?.input ?? emptyInput
  // @ts-expect-error
  const partMetadata = () => part.state?.metadata ?? emptyMetadata

  const render = createMemo(() => ToolRegistry.render(part.tool) ?? GenericTool)

  return (
    <Show when={!hideQuestion()}>
      <div data-component="tool-part-wrapper" data-tool={part.tool}>
        <Switch>
          <Match when={part.state.status === "error" && part.state.error}>
            {(error) => {
              const cleaned = error().replace("Error: ", "")
              if (coordination.has(part.tool)) {
                return (
                  <CoordinationTool
                    tool={part.tool}
                    input={input()}
                    metadata={partMetadata()}
                    status="error"
                    error={cleaned}
                    hideDetails={props.hideDetails}
                  />
                )
              }
              if (subagents.has(part.tool)) {
                const meta = part.state.status === "error" ? (part.state.metadata ?? {}) : {}
                const agentId = meta.agentId ?? meta.agent_id
                const sessionId = meta.sessionId ?? meta.session_id
                const atomId = input().atom_id
                const experiment = input().exp_id
                const target: AgentTarget = {
                  agentId: typeof agentId === "string" ? agentId : undefined,
                  sessionId: typeof sessionId === "string" ? sessionId : undefined,
                  atomId: typeof atomId === "string" ? atomId : undefined,
                  experimentId: typeof experiment === "string" ? experiment : undefined,
                }
                const info = localAgentInfo(data.store, target)
                const raw =
                  part.tool === "task"
                    ? input().subagent_type
                    : part.tool === "spawn_agent"
                      ? (input().agent_type ?? input().subagent_type)
                      : undefined
                const agent = part.tool === "delegate_experiment"
                  ? "experiment"
                  : part.tool === "delegate_atom" ? "atom" : typeof raw === "string" && raw ? raw : (info?.type ?? "agent")
                const title =
                  part.tool === "task" || part.tool === "spawn_agent"
                    ? taskTitle(input().description, input().name)
                    : clean(info?.name, agent) ?? taskTitle(input().prompt)
                return (
                  <SubagentSessionItem
                    agent={agent}
                    title={title ?? i18n.t("ui.tool.agent.default")}
                    status={i18n.t("ui.tool.agent.status.failed")}
                    statusTone="error"
                    sessionId={target.sessionId ?? info?.sessionId}
                    tooltip={cleaned}
                  />
                )
              }
              if (isResearchTool(part.tool)) return <ResearchToolError tool={part.tool} error={cleaned} />
              if (part.tool === "question" && cleaned.includes("dismissed this question")) {
                return (
                  <div style="width: 100%; display: flex; justify-content: flex-end;">
                    <span class="text-13-regular text-text-weak cursor-default">
                      {i18n.t("ui.messagePart.questions.dismissed")}
                    </span>
                  </div>
                )
              }
              const [title, ...rest] = cleaned.split(": ")
              return (
                <Card variant="error">
                  <div data-component="tool-error">
                    <Icon name="circle-ban-sign" size="small" />
                    <Switch>
                      <Match when={title && title.length < 30}>
                        <div data-slot="message-part-tool-error-content">
                          <div data-slot="message-part-tool-error-title">{title}</div>
                          <span data-slot="message-part-tool-error-message">{rest.join(": ")}</span>
                        </div>
                      </Match>
                      <Match when={true}>
                        <span data-slot="message-part-tool-error-message">{cleaned}</span>
                      </Match>
                    </Switch>
                  </div>
                </Card>
              )
            }}
          </Match>
          <Match when={true}>
            <Dynamic
              component={render()}
              input={input()}
              tool={part.tool}
              partID={part.id}
              callID={part.callID}
              metadata={partMetadata()}
              // @ts-expect-error
              output={part.state.output}
              status={part.state.status}
              hideDetails={props.hideDetails}
              defaultOpen={props.defaultOpen}
              animate
              reveal={props.animate}
            />
          </Match>
        </Switch>
      </div>
    </Show>
  )
}

PART_MAPPING["compaction"] = function CompactionPartDisplay() {
  const i18n = useI18n()
  return (
    <div data-component="compaction-part">
      <div data-slot="compaction-part-divider">
        <span data-slot="compaction-part-line" />
        <span data-slot="compaction-part-label" class="text-12-regular text-text-weak">
          {i18n.t("ui.messagePart.compaction")}
        </span>
        <span data-slot="compaction-part-line" />
      </div>
    </div>
  )
}

PART_MAPPING["text"] = function TextPartDisplay(props) {
  const part = () => props.part as TextPart

  const displayText = () => (part().text ?? "").trim()
  const throttledText = createThrottledValue(displayText)
  const summary = createMemo(() => {
    if (props.message.role !== "assistant") return
    if (!props.showTurnDiffSummary) return
    if (props.showAssistantCopyPartID !== part().id) return
    return props.turnDiffSummary
  })

  return (
    <Show when={throttledText()}>
      <div data-component="text-part">
        <div data-slot="text-part-body">
          <Markdown text={throttledText()} cacheKey={part().id} />
        </div>
        <Show when={summary()}>
          {(render) => (
            <GrowBox animate={!!props.animate} fade gap={4} class="w-full min-w-0">
              <div data-slot="text-part-turn-summary">{render()()}</div>
            </GrowBox>
          )}
        </Show>
      </div>
    </Show>
  )
}

PART_MAPPING["reasoning"] = function ReasoningPartDisplay(props) {
  const part = () => props.part as ReasoningPart
  const text = () => part().text.trim()
  const throttledText = createThrottledValue(text)

  return (
    <Show when={throttledText()}>
      <div data-component="reasoning-part">
        <Markdown text={throttledText()} cacheKey={part().id} />
      </div>
    </Show>
  )
}

function CollabNotice(props: {
  icon: "branch" | "bubble-5" | "clock"
  agent?: string
  title: string
  time?: Date
  badge?: string
  attention?: boolean
  body: JSX.Element
}) {
  const data = useData()
  const i18n = useI18n()
  const tint = () => props.agent ? data.agentColor(props.agent) : undefined
  return (
    <Collapsible class="collab-notice" defaultOpen={false}>
      <Collapsible.Trigger style={{ "--agent-color": tint() }}>
        <Icon name={props.icon} size="small" style={{ color: "var(--agent-color, currentColor)" }} />
        <span data-slot="notice-title" title={props.title}>
          {props.title}
        </span>
        <Show when={props.time}>
          {(time) => (
            <time data-slot="notice-time" datetime={time().toISOString()} title={time().toLocaleString(i18n.locale())}>
              {time().toLocaleString(i18n.locale(), { dateStyle: "short", timeStyle: "short" })}
            </time>
          )}
        </Show>
        <Show when={props.badge}>
          {(badge) => (
            <span data-slot="notice-badge" data-attention={props.attention ? "" : undefined}>
              {badge()}
            </span>
          )}
        </Show>
        <Collapsible.Arrow />
      </Collapsible.Trigger>
      <Collapsible.Content>
        <div data-slot="notice-body" data-scrollable>
          {props.body}
        </div>
      </Collapsible.Content>
    </Collapsible>
  )
}

PART_MAPPING["collab_instruction"] = function Instruction(props) {
  const i18n = useI18n()
  const part = props.part
  if (part.type !== "collab_instruction") return null
  const info = useAgentInfo(() => ({ agentId: part.sender ?? undefined }))
  return (
    <CollabNotice
      icon="bubble-5"
      agent={part.sender ? info().type : undefined}
      title={i18n.t(part.sender ? "ui.collab.parent" : "ui.collab.human")}
      badge={part.priority === "urgent" ? i18n.t("ui.collab.priority") : undefined}
      attention={part.priority === "urgent"}
      body={part.text}
    />
  )
}

PART_MAPPING["collab_return"] = function CollabReturnPartDisplay(props) {
  const i18n = useI18n()
  const part = () =>
    props.part as unknown as {
      id: string
      type: "collab_return"
      kind: string
      childAgentId?: string
      childName?: string
      childSessionId?: string
      headline: string
      body: string
      payload?: Record<string, unknown>
    }

  if (part().kind === "child_attention" || part().kind === "child_milestone") {
    const attention = () => part().kind === "child_attention"
    const info = useAgentInfo(() => ({ agentId: part().childAgentId, sessionId: part().childSessionId }))
    return (
      <CollabNotice
        icon="branch"
        agent={info().type}
        title={part().childName?.trim() || i18n.t("ui.tool.agent.default")}
        badge={i18n.t(attention() ? "ui.collab.attention" : "ui.collab.milestone")}
        attention={attention()}
        body={part().body}
      />
    )
  }
  const visible = () =>
    part().kind === "child_done" ||
    part().kind === "child_failed" ||
    part().kind === "child_waiting" ||
    part().kind === "remote_task_terminal" ||
    part().kind === "scheduled_task_due"
  if (!visible()) return null as unknown as JSX.Element

  if (part().kind === "remote_task_terminal") {
    return <RemoteTaskTerminalItem headline={part().headline} body={part().body} payload={part().payload} />
  }

  if (part().kind === "scheduled_task_due") {
    const due = part().payload?.dueAt
    const at = typeof due === "number" ? new Date(due) : undefined
    const value = part().payload?.prompt
    return (
      <CollabNotice
        icon="clock"
        title={i18n.t("ui.scheduledTask.label")}
        time={at && Number.isFinite(at.getTime()) ? at : undefined}
        body={<Markdown text={typeof value === "string" ? value : part().body} />}
      />
    )
  }

  const waiting = () => part().kind === "child_waiting"
  const childFailed = () => part().kind === "child_failed"
  const canceled = () =>
    childFailed() && (part().payload?.reason === "canceled" || /\(canceled\)\s*$/.test(part().headline))
  const failed = () => childFailed() && !canceled()
  const label = (): string => {
    if (waiting()) return i18n.t("ui.tool.agent.waitingInteraction")
    if (canceled()) return i18n.t("ui.tool.agent.status.canceled")
    if (childFailed()) return i18n.t("ui.tool.agent.status.failed")
    return i18n.t("ui.tool.agent.status.done")
  }
  const info = useAgentInfo(() => ({ agentId: part().childAgentId, sessionId: part().childSessionId }))
  const title = createMemo(() => info().name ?? part().childName?.trim() ?? i18n.t("ui.tool.agent.childCompleted"))

  return (
    <SubagentSessionItem
      agent={info().type}
      title={title()}
      status={label()}
      statusTone={canceled() ? "muted" : waiting() ? "waiting" : failed() ? "error" : "success"}
      sessionId={part().childSessionId}
    />
  )
}

ToolRegistry.register({
  name: "read",
  render(props) {
    const data = useData()
    const i18n = useI18n()
    const args: string[] = []
    if (props.input.offset) args.push("offset=" + props.input.offset)
    if (props.input.limit) args.push("limit=" + props.input.limit)
    const loaded = createMemo(() => {
      const value = props.metadata.loaded
      if (!value || !Array.isArray(value)) return []
      return value.filter((p): p is string => typeof p === "string")
    })
    const pending = createMemo(() => busy(props.status))
    return (
      <>
        <ToolCall
          variant="row"
          {...props}
          icon="glasses"
          trigger={
            <ToolTriggerRow
              title={i18n.t("ui.tool.read")}
              pending={pending()}
              subtitle={props.input.filePath ? getFilename(props.input.filePath) : ""}
              args={args}
              animate={props.reveal}
            />
          }
        />
        <For each={loaded()}>
          {(filepath) => (
            <ToolLoadedFile
              text={`${i18n.t("ui.tool.loaded")} ${relativizeProjectPath(filepath, data.directory)}`}
              animate={props.reveal}
            />
          )}
        </For>
      </>
    )
  },
})

ToolRegistry.register({
  name: "list",
  render(props) {
    const i18n = useI18n()
    const pending = createMemo(() => busy(props.status))
    return (
      <ToolCall
        variant="panel"
        {...props}
        icon="bullet-list"
        trigger={
          <ToolTriggerRow
            title={i18n.t("ui.tool.list")}
            pending={pending()}
            subtitle={getDirectory(props.input.path)}
            animate={props.reveal}
          />
        }
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown text={output()} />
            </div>
          )}
        </Show>
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "glob",
  render(props) {
    const i18n = useI18n()
    const pending = createMemo(() => busy(props.status))
    return (
      <ToolCall
        variant="panel"
        {...props}
        icon="magnifying-glass-menu"
        trigger={
          <ToolTriggerRow
            title={i18n.t("ui.tool.glob")}
            pending={pending()}
            subtitle={getDirectory(props.input.path)}
            args={props.input.pattern ? ["pattern=" + props.input.pattern] : []}
            animate={props.reveal}
          />
        }
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown text={output()} />
            </div>
          )}
        </Show>
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "grep",
  render(props) {
    const i18n = useI18n()
    const args: string[] = []
    if (props.input.pattern) args.push("pattern=" + props.input.pattern)
    if (props.input.include) args.push("include=" + props.input.include)
    const pending = createMemo(() => busy(props.status))
    return (
      <ToolCall
        variant="panel"
        {...props}
        icon="magnifying-glass-menu"
        trigger={
          <ToolTriggerRow
            title={i18n.t("ui.tool.grep")}
            pending={pending()}
            subtitle={getDirectory(props.input.path)}
            args={args}
            animate={props.reveal}
          />
        }
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown text={output()} />
            </div>
          )}
        </Show>
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "experiment_remote_task_start",
  render(props) {
    const pending = createMemo(() => busy(props.status))
    const reveal = useToolReveal(pending, () => props.reveal !== false)
    const title = () => (typeof props.input.title === "string" ? props.input.title : undefined)
    const command = () => (typeof props.input.command === "string" ? props.input.command : "")

    return (
      <ToolCall
        variant="panel"
        {...props}
        icon="mcp"
        animate
        springContent
        defaultOpen={false}
        trigger={
          <div data-slot="basic-tool-tool-info-structured">
            <div data-slot="basic-tool-tool-info-main">
              <span data-slot="basic-tool-tool-title">
                <TextShimmer text="Start remote task" active={pending()} />
              </span>
              <Show when={title()}>{(text) => <ToolText text={text()} animate={reveal()} />}</Show>
            </div>
          </div>
        }
      >
        <div data-component="tool-output" data-scrollable>
          <div class="text-11-regular text-text-weak pb-1">Command</div>
          <pre class="text-11-regular text-text-base whitespace-pre-wrap break-words">
            <code>{command()}</code>
          </pre>
        </div>
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "experiment_remote_task_get",
  render(props) {
    const pending = createMemo(() => busy(props.status))
    const reveal = useToolReveal(pending, () => props.reveal !== false)
    const meta = () => props.metadata ?? {}
    const phase = () => (typeof meta().phase === "string" ? meta().phase : undefined)
    const remote = () => (typeof meta().status === "string" ? meta().status : undefined)
    const title = () => {
      if (phase() === "waiting_terminal") return "Waiting for remote task"
      if (phase() === "listening_terminal") return "Listening for remote task"
      if (remote()) return "Remote task"
      return "Inspect remote task"
    }
    const subtitle = () => {
      const value = meta().title
      if (typeof value === "string" && value) return value
      const input = props.input.expId
      if (typeof input === "string") return input
      return undefined
    }
    const lines = createMemo(() => {
      const items: string[] = []
      const kind = meta().kind
      const status = remote()
      const taskId = meta().taskId
      const expId = meta().expId ?? props.input.expId
      if (typeof status === "string") items.push(`status: ${status}`)
      if (typeof kind === "string") items.push(`kind: ${kind}`)
      if (typeof taskId === "string") items.push(`task: ${taskId}`)
      if (typeof expId === "string") items.push(`exp: ${expId}`)
      return items
    })
    const output = createMemo(() => (typeof props.output === "string" ? stripAnsi(props.output) : ""))
    return (
      <ToolCall
        variant="panel"
        {...props}
        icon="mcp"
        animate
        springContent
        defaultOpen={false}
        trigger={
          <div data-slot="basic-tool-tool-info-structured">
            <div data-slot="basic-tool-tool-info-main">
              <span data-slot="basic-tool-tool-title">
                <TextShimmer text={title()} active={pending()} />
              </span>
              <Show when={subtitle()}>{(text) => <ToolText text={text()} animate={reveal()} />}</Show>
            </div>
          </div>
        }
      >
        <div data-component="tool-output" data-scrollable>
          <Show when={phase() === "waiting_terminal"}>
            <div class="text-12-regular text-text-weak pb-2">
              Waiting until the remote task reaches a terminal status.
            </div>
          </Show>
          <Show when={phase() === "listening_terminal"}>
            <div class="text-12-regular text-text-weak pb-2">
              This session will resume automatically when the remote task reaches a terminal status.
            </div>
          </Show>
          <Show when={lines().length > 0}>
            <pre class="text-11-regular text-text-weak whitespace-pre-wrap break-words pb-2">
              <code>{lines().join("\n")}</code>
            </pre>
          </Show>
          <Show when={output()}>{(text) => <Markdown text={text()} />}</Show>
        </div>
      </ToolCall>
    )
  },
})

const REMOTE_TERMINAL_TOOLS = [
  "remote_terminal_start",
  "remote_terminal_write",
  "remote_terminal_read",
  "remote_terminal_wait",
  "remote_terminal_list",
  "remote_terminal_stop",
]

function text(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function terminalTitle(props: ToolProps) {
  if (props.tool === "remote_terminal_start") return "Remote terminal"
  if (props.tool === "remote_terminal_write") return "Write to terminal"
  if (props.tool === "remote_terminal_read") return "Read terminal"
  if (props.tool === "remote_terminal_wait") {
    if (busy(props.status)) return "Waiting for terminal"
    if (props.metadata.matched === true) return "Terminal matched"
    if (props.metadata.matched === false) return "Terminal timeout"
    return "Wait for terminal"
  }
  if (props.tool === "remote_terminal_list") return "Remote terminals"
  if (props.tool === "remote_terminal_stop") return "Stopped terminal"
  return "Remote terminal"
}

function terminalSubtitle(props: ToolProps) {
  if (props.tool === "remote_terminal_wait") return text(props.input.pattern) ?? text(props.metadata.title) ?? text(props.input.ptyID)
  if (props.tool === "remote_terminal_list") {
    const terminals = props.metadata.terminals
    if (Array.isArray(terminals)) return `${terminals.length} active`
  }
  return text(props.metadata.remoteLabel) ?? text(props.metadata.title) ?? text(props.input.title) ?? text(props.input.ptyID)
}

function terminalLines(props: ToolProps) {
  const lines: string[] = []
  const ptyID = text(props.metadata.ptyID) ?? text(props.input.ptyID)
  const server = text(props.metadata.remoteLabel) ?? text(props.metadata.remoteServerId) ?? text(props.input.serverId)
  const prev = number(props.metadata.previousCursor)
  const cursor = number(props.metadata.cursor)
  if (ptyID) lines.push(`pty: ${ptyID}`)
  if (server) lines.push(`server: ${server}`)
  if (text(props.metadata.status)) lines.push(`status: ${props.metadata.status}`)
  if (prev !== undefined && cursor !== undefined) lines.push(`cursor: ${prev} -> ${cursor}`)
  else if (cursor !== undefined) lines.push(`cursor: ${cursor}`)
  if (props.metadata.truncated === true) lines.push("truncated: true")
  if (props.tool === "remote_terminal_wait") {
    if (text(props.input.pattern)) lines.push(`pattern: ${props.input.pattern}`)
    if (props.input.timeoutMs) lines.push(`timeout: ${props.input.timeoutMs}ms`)
  }
  if (props.tool === "remote_terminal_write") {
    if (props.input.enter === true) lines.push("submitted: true")
  }
  if (props.tool === "remote_terminal_start") {
    if (text(props.input.cwd)) lines.push(`cwd: ${props.input.cwd}`)
    if (text(props.input.command)) lines.push(`command: ${props.input.command}`)
  }
  return lines
}

function terminalOutput(props: ToolProps) {
  const meta = text(props.metadata.output)
  if (meta) return stripAnsi(meta)
  if (props.output && !props.output.startsWith("PTY ID:")) return stripAnsi(props.output)
  return ""
}

function terminalStatus(props: ToolProps) {
  if (busy(props.status)) return "working"
  if (props.tool === "remote_terminal_start") return "opened"
  if (props.tool === "remote_terminal_write") return "sent"
  if (props.tool === "remote_terminal_read") return "read"
  if (props.tool === "remote_terminal_list") return "listed"
  if (props.tool === "remote_terminal_stop") return "stopped"
  if (props.tool === "remote_terminal_wait") {
    if (props.metadata.matched === true) return "matched"
    if (props.metadata.matched === false) return "timeout"
  }
  return undefined
}

function RemoteTerminalTool(props: ToolProps) {
  const pending = createMemo(() => busy(props.status))
  const reveal = useToolReveal(pending, () => props.reveal !== false)
  const lines = createMemo(() => terminalLines(props))
  const out = createMemo(() => terminalOutput(props))
  const terminals = createMemo(() => {
    const value = props.metadata.terminals
    if (!Array.isArray(value)) return []
    return value.filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
  })

  return (
    <ToolCall
      variant="panel"
      icon={props.tool === "remote_terminal_write" ? "console" : "server"}
      status={props.status}
      animate
      springContent
      defaultOpen={false}
      trigger={
        <div data-slot="basic-tool-tool-info-structured">
          <div data-slot="basic-tool-tool-info-main">
            <span data-slot="basic-tool-tool-title">
              <TextShimmer text={terminalTitle(props)} active={pending()} />
            </span>
            <Show when={terminalSubtitle(props)}>{(value) => <ToolText text={value()} animate={reveal()} />}</Show>
          </div>
        </div>
      }
    >
      <div data-component="tool-output" data-scrollable>
        <Show when={lines().length > 0 || terminalStatus(props)}>
          <pre class="text-11-regular text-text-weak whitespace-pre-wrap break-words pb-2">
            <code>{[terminalStatus(props) ? `status: ${terminalStatus(props)}` : undefined, ...lines()].filter(Boolean).join("\n")}</code>
          </pre>
        </Show>
        <Show when={terminals().length > 0}>
          <pre class="text-11-regular text-text-weak whitespace-pre-wrap break-words pb-2">
            <code>
              {terminals()
                .map((item) =>
                  [
                    text(item.title) ?? text(item.ptyID) ?? "terminal",
                    text(item.status) ? `status=${text(item.status)}` : undefined,
                    text(item.remoteLabel) ? `server=${text(item.remoteLabel)}` : undefined,
                    text(item.ptyID) ? `pty=${text(item.ptyID)}` : undefined,
                  ]
                    .filter(Boolean)
                    .join(" "),
                )
                .join("\n")}
            </code>
          </pre>
        </Show>
        <Show when={out()}>
          {(value) => (
            <pre class="text-12-regular text-text-base whitespace-pre-wrap break-words">
              <code>{value()}</code>
              </pre>
          )}
        </Show>
      </div>
    </ToolCall>
  )
}

for (const name of REMOTE_TERMINAL_TOOLS) {
  ToolRegistry.register({ name, render: RemoteTerminalTool })
}

function useToolReveal(pending: () => boolean, animate?: () => boolean) {
  const enabled = () => animate?.() ?? true
  const [live, setLive] = createSignal(pending() || enabled())
  createEffect(() => {
    if (pending()) setLive(true)
  })
  return () => enabled() && live()
}

function WebfetchMeta(props: { url: string; animate?: boolean }) {
  let ref: HTMLSpanElement | undefined
  useToolFade(() => ref, { wipe: true, animate: props.animate })

  return (
    <span ref={ref} data-slot="webfetch-meta">
      <a
        data-slot="basic-tool-tool-subtitle"
        class="clickable subagent-link"
        href={props.url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => event.stopPropagation()}
      >
        {props.url}
      </a>
      <div data-component="tool-action">
        <Icon name="square-arrow-top-right" size="small" />
      </div>
    </span>
  )
}

function ToolText(props: { text: string; delay?: number; animate?: boolean }) {
  let ref: HTMLSpanElement | undefined
  useToolFade(() => ref, { delay: props.delay, wipe: true, animate: props.animate })

  return (
    <span ref={ref} data-slot="basic-tool-tool-subtitle">
      {props.text}
    </span>
  )
}

function ToolLoadedFile(props: { text: string; animate?: boolean }) {
  let ref: HTMLDivElement | undefined
  useToolFade(() => ref, { delay: 0.02, wipe: true, animate: props.animate })

  return (
    <GrowBox animate={props.animate !== false} fade={false} class="w-full min-w-0">
      <div ref={ref} data-component="tool-loaded-file">
        <Icon name="enter" size="small" />
        <span>{props.text}</span>
      </div>
    </GrowBox>
  )
}

function ToolTriggerRow(props: {
  title: string
  pending: boolean
  chip?: string
  tint?: string
  attention?: boolean
  subtitle?: string
  args?: string[]
  action?: JSX.Element
  animate?: boolean
  revealOnMount?: boolean
}) {
  const reveal = useToolReveal(
    () => props.pending,
    () => props.animate !== false,
  )
  const detail = createMemo(() => [props.subtitle, ...(props.args ?? [])].filter((x): x is string => !!x).join(" "))
  const detailAnimate = createMemo(() => {
    if (props.animate === false) return false
    if (props.revealOnMount) return true
    if (!props.pending && !reveal()) return true
    return reveal()
  })

  return (
    <div data-slot="basic-tool-tool-info-structured">
      <div data-slot="basic-tool-tool-info-main">
        <span data-slot="basic-tool-tool-title">
          <TextShimmer text={props.title} active={props.pending} />
        </span>
        <Show when={props.chip}>
          {(label) => (
            <span
              data-slot="collab-tool-chip"
              data-attention={props.attention ? "" : undefined}
              style={{ "--agent-color": props.tint }}
              title={label()}
            >
              {label()}
            </span>
          )}
        </Show>
        <Show when={detail()}>{(text) => <ToolText text={text()} animate={detailAnimate()} />}</Show>
      </div>
      <Show when={props.action}>{props.action}</Show>
    </div>
  )
}

type DiffValue = { additions: number; deletions: number } | { additions: number; deletions: number }[]

function ToolMetaLine(props: {
  filename: string
  path?: string
  changes?: DiffValue
  delay?: number
  animate?: boolean
  soft?: boolean
}) {
  let ref: HTMLSpanElement | undefined
  useToolFade(() => ref, { delay: props.delay ?? 0.02, wipe: true, animate: props.animate })

  return (
    <span
      ref={ref}
      data-slot={props.soft ? "basic-tool-tool-subtitle" : "message-part-meta-line"}
      classList={{
        "message-part-meta-line": !!props.soft,
        soft: !!props.soft,
      }}
    >
      <span data-slot="message-part-title-filename">{props.filename}</span>
      <Show when={props.path}>
        <span data-slot="message-part-directory-inline">{props.path}</span>
      </Show>
      <Show when={props.changes}>{(changes) => <DiffChanges changes={changes()} />}</Show>
    </span>
  )
}

function ToolChanges(props: { changes: DiffValue; animate?: boolean }) {
  let ref: HTMLDivElement | undefined
  useToolFade(() => ref, { delay: 0.04, animate: props.animate })

  return (
    <div ref={ref}>
      <DiffChanges changes={props.changes} />
    </div>
  )
}

function ShellText(props: { text: string; animate?: boolean }) {
  let ref: HTMLSpanElement | undefined
  useToolFade(() => ref, { wipe: true, animate: props.animate })

  return (
    <span data-component="shell-submessage">
      <span data-slot="basic-tool-tool-subtitle">
        <span ref={ref} data-slot="shell-submessage-value">
          {props.text}
        </span>
      </span>
    </span>
  )
}

ToolRegistry.register({
  name: "webfetch",
  render(props) {
    const i18n = useI18n()
    const pending = createMemo(() => busy(props.status))
    const reveal = useToolReveal(pending, () => props.reveal !== false)
    const url = createMemo(() => {
      const value = props.input.url
      if (typeof value !== "string") return ""
      return value
    })
    return (
      <ToolCall
        variant="row"
        {...props}
        icon="window-cursor"
        trigger={
          <div data-slot="basic-tool-tool-info-structured">
            <div data-slot="basic-tool-tool-info-main">
              <span data-slot="basic-tool-tool-title">
                <TextShimmer text={i18n.t("ui.tool.webfetch")} active={pending()} />
              </span>
              <Show when={url()}>{(value) => <WebfetchMeta url={value()} animate={reveal()} />}</Show>
            </div>
          </div>
        }
      />
    )
  },
})

ToolRegistry.register({
  name: "websearch",
  render(props) {
    const i18n = useI18n()
    const query = createMemo(() => {
      const value = props.input.query
      if (typeof value !== "string") return ""
      return value
    })

    return (
      <ToolCall
        variant="panel"
        {...props}
        icon="window-cursor"
        trigger={{
          title: i18n.t("ui.tool.websearch"),
          subtitle: query(),
          subtitleClass: "exa-tool-query",
        }}
      >
        <ExaOutput output={props.output} />
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "codesearch",
  render(props) {
    const i18n = useI18n()
    const query = createMemo(() => {
      const value = props.input.query
      if (typeof value !== "string") return ""
      return value
    })

    return (
      <ToolCall
        variant="panel"
        {...props}
        icon="code"
        trigger={{
          title: i18n.t("ui.tool.codesearch"),
          subtitle: query(),
          subtitleClass: "exa-tool-query",
        }}
      >
        <ExaOutput output={props.output} />
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "huggingface_search",
  render(props) {
    const i18n = useI18n()
    const query = createMemo(() => {
      const value = props.input.query
      if (typeof value !== "string") return ""
      return value
    })

    return (
      <ToolCall
        variant="panel"
        {...props}
        icon="window-cursor"
        trigger={{
          title: i18n.t("ui.tool.huggingface_search"),
          subtitle: query(),
          subtitleClass: "exa-tool-query",
        }}
      >
        <ExaOutput output={props.output} />
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "modelscope_search",
  render(props) {
    const i18n = useI18n()
    const query = createMemo(() => {
      const value = props.input.query
      if (typeof value !== "string") return ""
      return value
    })

    return (
      <ToolCall
        variant="panel"
        {...props}
        icon="window-cursor"
        trigger={{
          title: i18n.t("ui.tool.modelscope_search"),
          subtitle: query(),
          subtitleClass: "exa-tool-query",
        }}
      >
        <ExaOutput output={props.output} />
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "workflow",
  render(props) {
    const i18n = useI18n()
    const pending = createMemo(() => busy(props.status))
    let stepsRef: HTMLDivElement | undefined
    const stepRefs: Array<HTMLDivElement | undefined> = []
    const meta = createMemo(
      () =>
        props.metadata as {
          action?: string
          flow_summary?: string
          instance?: {
            title: string
            flow_title: string
            status: "running" | "waiting_interaction" | "completed" | "failed" | "cancelled"
            current_index: number
            current_step?: {
              title: string
              summary: string
              result?: Record<string, unknown>
              interaction?: {
                reason?: string
                message?: string
                last_user_message?: string
              }
            }
            steps: Array<{
              id: string
              title: string
              summary: string
              status: "pending" | "active" | "done" | "waiting_interaction" | "skipped"
              result?: Record<string, unknown>
            }>
          }
          diff?: {
            inserted?: Array<{ id: string; title: string }>
            deleted?: string[]
          }
        },
    )

    const action = createMemo(() => {
      const value = meta().action
      const code = meta().instance?.current_step?.result?.code
      if (value === "start") return i18n.t("ui.workflow.action.start")
      if (value === "inspect") return i18n.t("ui.workflow.action.inspect")
      if (value === "next") return i18n.t("ui.workflow.action.next")
      if (value === "edit") return i18n.t("ui.workflow.action.edit")
      if (value === "wait_interaction") return i18n.t("ui.workflow.action.wait")
      if (value === "fail") {
        return code === "STEP_KIND_LIMIT_EXCEEDED"
          ? i18n.t("ui.workflow.action.auto_fail")
          : i18n.t("ui.workflow.action.fail")
      }
      return undefined
    })
    const failLabel = createMemo(() => {
      const code = meta().instance?.current_step?.result?.code
      if (code === "STEP_KIND_LIMIT_EXCEEDED") return i18n.t("ui.workflow.failed.auto")
      return i18n.t("ui.workflow.failed.manual")
    })
    const failText = createMemo(() => {
      const result = meta().instance?.current_step?.result
      if (!result) return i18n.t("ui.workflow.status.failed")
      if (result.code === "STEP_KIND_LIMIT_EXCEEDED") {
        return String(result.message ?? i18n.t("ui.workflow.failed.autoMessage"))
      }
      return String(result.message ?? result.code ?? i18n.t("ui.workflow.failed.manualMessage"))
    })
    const trigger = createMemo(() => {
      const inst = meta().instance
      if (!inst) return { title: i18n.t("ui.tool.workflow") }
      const state =
        inst.status === "waiting_interaction"
          ? i18n.t("ui.workflow.status.waiting")
          : inst.status === "completed"
            ? i18n.t("ui.workflow.status.completed")
            : inst.status === "failed"
              ? i18n.t("ui.workflow.status.failed")
              : inst.status === "cancelled"
                ? i18n.t("ui.workflow.status.cancelled")
                : i18n.t("ui.workflow.status.running")
      const stepLabel =
        inst.current_index >= 0
          ? `${i18n.t("ui.workflow.step")} ${Math.min(inst.current_index + 1, inst.steps.length)}/${inst.steps.length}`
          : null
      return {
        title: i18n.t("ui.tool.workflow"),
        subtitle: `${action() ?? i18n.t("ui.tool.workflow")} · ${inst.title} · ${state}`,
        args: stepLabel ? [stepLabel] : [],
      }
    })

    createEffect(() => {
      const inst = meta().instance
      const list = stepsRef
      if (!inst || !list) return
      const target = stepRefs[inst.current_index]
      if (!target) return
      queueMicrotask(() => {
        const top = target.offsetTop - list.clientHeight / 2 + target.clientHeight / 2
        list.scrollTo({ top: Math.max(0, top), behavior: "smooth" })
      })
    })

    return (
      <ToolCall variant="panel" {...props} icon="checklist" trigger={trigger()}>
        <Show when={meta().instance}>
          {(inst) => (
            <div class="flex flex-col gap-3 text-13-regular">
              <div class="flex flex-col gap-1">
                <Show when={action()}>
                  {(value) => <div class="text-12-medium text-text-weak uppercase tracking-wide">{value()}</div>}
                </Show>
                <Show when={inst().current_step?.title}>
                  {(title) => <div class="text-text-strong text-13-medium">{title()}</div>}
                </Show>
                <Show when={!inst().current_step}>
                  <div class="text-text-strong text-13-medium">{inst().flow_title}</div>
                </Show>
                <Show when={inst().current_step?.summary}>
                  {(summary) => <div class="text-text-base">{summary()}</div>}
                </Show>
                <Show when={!inst().current_step}>
                  <div class="text-text-base">{i18n.t("ui.workflow.flowSummaryHint")}</div>
                </Show>
                {inst().status === "failed" && inst().current_step?.result ? (
                  <div class="rounded-md border border-border-weak bg-background-panel px-3 py-2 text-text-strong whitespace-pre-wrap">
                    <div class="text-12-medium text-text-weak mb-1">{failLabel()}</div>
                    {failText()}
                  </div>
                ) : null}
                <Show when={inst().current_step?.interaction?.message && inst().status === "waiting_interaction"}>
                  {(message) => (
                    <div class="rounded-md border border-border-weak bg-background-panel px-3 py-2 text-text-strong">
                      {message()}
                    </div>
                  )}
                </Show>
              </div>
              <Show when={meta().diff?.inserted?.length || meta().diff?.deleted?.length}>
                <div class="flex flex-col gap-1">
                  <Show when={meta().diff?.inserted?.length}>
                    <div class="text-text-base">
                      {i18n.t("ui.workflow.inserted")}:{" "}
                      {meta()
                        .diff?.inserted?.map((item) => item.title)
                        .join(", ")}
                    </div>
                  </Show>
                  <Show when={meta().diff?.deleted?.length}>
                    <div class="text-text-base">
                      {i18n.t("ui.workflow.deleted")}: {meta().diff?.deleted?.join(", ")}
                    </div>
                  </Show>
                </div>
              </Show>

              <div ref={stepsRef} class="flex flex-col gap-1.5 max-h-44 overflow-y-auto no-scrollbar pr-1">
                <For each={inst().steps}>
                  {(step, idx) => (
                    <div ref={(el) => (stepRefs[idx()] = el)} class="flex items-start gap-2">
                      <div
                        class="mt-1.5 h-2.5 w-2.5 rounded-full shrink-0"
                        style={{
                          background:
                            step.status === "done"
                              ? "var(--text-weak)"
                              : step.status === "waiting_interaction"
                                ? "var(--warning)"
                                : idx() === inst().current_index
                                  ? "var(--text-strong)"
                                  : "var(--border-strong)",
                          opacity: step.status === "pending" ? 0.6 : 1,
                        }}
                      />
                      <div class="min-w-0 flex-1">
                        <div class="text-text-strong truncate">{step.title}</div>
                        <div class="text-12-regular text-text-weak truncate">{step.summary}</div>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </div>
          )}
        </Show>
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "task",
  render(props) {
    const i18n = useI18n()
    const childSessionId = () => props.metadata.sessionId as string | undefined
    const type = createMemo(() => {
      const raw = props.input.subagent_type
      if (typeof raw !== "string" || !raw) return undefined
      return raw
    })
    const description = createMemo(() => {
      const value = props.input.description
      if (typeof value === "string" && value.length > 0) return value
      return undefined
    })
    const prompt = createMemo(() => {
      const value = props.input.prompt
      if (typeof value === "string" && value.length > 0) return value
      return undefined
    })
    const pending = createMemo(() => busy(props.status))
    const status = () =>
      pending()
        ? i18n.t("ui.tool.agent.waiting")
        : props.status === "error"
          ? i18n.t("ui.tool.agent.status.failed")
          : i18n.t("ui.tool.agent.status.done")

    return (
      <SubagentSessionItem
        agent={type() ?? "agent"}
        title={taskTitle(description(), prompt()) ?? i18n.t("ui.tool.agent.default")}
        status={status()}
        statusTone={pending() ? "waiting" : props.status === "error" ? "error" : "success"}
        sessionId={childSessionId()}
        active={pending()}
      />
    )
  },
})

ToolRegistry.register({
  name: "spawn_agent",
  render(props) {
    const data = useData()
    const i18n = useI18n()
    const childAgentId = () => props.metadata.agentId as string | undefined
    const childSessionId = () => props.metadata.sessionId as string | undefined
    const type = createMemo(() => {
      const raw = props.input.agent_type ?? props.input.subagent_type
      if (typeof raw !== "string" || !raw) return undefined
      return raw
    })
    const taskName = createMemo(() => {
      const name = props.input.name
      return typeof name === "string" && name.length > 0 ? name : undefined
    })
    const pending = createMemo(() => busy(props.status))
    const settled = createMemo(() =>
      hasCallback(data.store, props.partID, childAgentId(), childSessionId()),
    )
    const status = () =>
      pending()
        ? i18n.t("ui.tool.agent.status.create")
        : props.status === "error"
          ? i18n.t("ui.tool.agent.status.failed")
          : i18n.t("ui.tool.agent.status.dispatched")

    return (
      <SubagentSessionItem
        agent={type() ?? "agent"}
        title={taskName() ?? i18n.t("ui.tool.agent.default")}
        status={status()}
        statusTone={props.status === "error" ? "error" : "running"}
        sessionId={childSessionId()}
        active={props.status !== "error" && (pending() || !settled())}
      />
    )
  },
})

const ResumeAgentTool = ToolRegistry.register({
  name: "resume_agent",
  render(props) {
    const data = useData()
    const i18n = useI18n()
    const metadata = () =>
      (props.metadata ?? {}) as {
        ok?: boolean
        status?: string
        agent_id?: string
        session_id?: string
        agentId?: string
        sessionId?: string
        atomId?: string
        expId?: string
        exp_id?: string
      }
    const targetAgentId = () => {
      const fromInput = props.input.agent_id
      if (typeof fromInput === "string" && fromInput) return fromInput
      return metadata().agent_id ?? metadata().agentId
    }
    const targetSessionId = () => metadata().session_id ?? metadata().sessionId
    const targetAtomId = () => {
      const value = metadata().atomId ?? props.input.atom_id
      return typeof value === "string" ? value : undefined
    }
    const pending = createMemo(() => busy(props.status))
    const experiment = () => props.tool === "delegate_experiment"
    const delegate = () => props.tool === "delegate_atom" || experiment()
    const info = useAgentInfo(
      () => ({
        agentId: targetAgentId(),
        sessionId: targetSessionId(),
        atomId: targetAtomId(),
        experimentId: metadata().expId ?? metadata().exp_id ?? props.input.exp_id,
      }),
      () => (experiment() ? "experiment" : delegate() ? "atom" : undefined),
    )
    const remote = () => {
      const status = props.metadata.status
      return typeof status === "string" ? status.toLowerCase() : undefined
    }
    const running = () => ["active", "pending", "running"].includes(remote() ?? "")
    const terminal = () =>
      ["completed", "done", "finished", "failed", "canceled", "cancelled"].includes(remote() ?? "")
    const dispatched = () => (delegate() ? running() : metadata().ok === true)
    const settled = createMemo(() =>
      hasCallback(data.store, props.partID, targetAgentId(), targetSessionId()),
    )
    const active = () => pending() || (dispatched() && !settled())
    const statusTone = () => {
      if (pending() || dispatched()) return "running" as const
      if (!delegate() && metadata().ok === false) return "error" as const
      if (["completed", "done", "finished"].includes(remote() ?? "")) return "success" as const
      if (remote() === "failed") return "error" as const
      if (remote() === "canceled" || remote() === "cancelled") return "muted" as const
      if (["busy", "waiting", "waiting_interaction", "blocked_on_children"].includes(remote() ?? "")) {
        return "waiting" as const
      }
      return "neutral" as const
    }
    const status = () => {
      if (pending()) return i18n.t(experiment() ? "ui.collab.delegate" : "ui.tool.agent.status.resume")
      if (!delegate() && metadata().ok === false) return i18n.t("ui.tool.agent.status.failed")
      if (["completed", "done", "finished"].includes(remote() ?? "")) return i18n.t("ui.tool.agent.status.done")
      if (remote() === "failed") return i18n.t("ui.tool.agent.status.failed")
      if (remote() === "canceled" || remote() === "cancelled") return i18n.t("ui.tool.agent.status.canceled")
      if (["busy", "waiting", "waiting_interaction", "blocked_on_children"].includes(remote() ?? "")) {
        return i18n.t("ui.tool.agent.waiting")
      }
      if (dispatched()) return i18n.t("ui.tool.agent.status.dispatched")
      if (terminal()) return i18n.t("ui.tool.agent.status.done")
      return i18n.t("ui.tool.agent.status.failed")
    }

    return (
      <SubagentSessionItem
        agent={info().type}
        title={info().name ?? taskTitle(props.input.prompt) ?? i18n.t("ui.tool.agent.default")}
        status={status()}
        statusTone={statusTone()}
        sessionId={info().sessionId ?? targetSessionId()}
        tooltip={experiment() ? props.input.prompt : undefined}
        active={active()}
      />
    )
  },
})

ToolRegistry.register({
  name: "cancel_agent",
  render(props) {
    const data = useData()
    const i18n = useI18n()
    const pending = createMemo(() => busy(props.status))
    const failed = createMemo(() => props.status === "completed" && props.metadata.ok === false)
    const id = () => {
      const value = props.input.agent_id ?? props.metadata.agent_id
      return typeof value === "string" ? value : undefined
    }
    const info = useAgentInfo(() => ({ agentId: id() }))
    const reason = createMemo(() => {
      if (failed() && props.output) return props.output
      const value = props.input.reason
      return typeof value === "string" && value.length > 0 ? value : undefined
    })
    const title = () => {
      if (pending()) return i18n.t("ui.tool.cancel_agent")
      if (failed()) return i18n.t("ui.tool.cancel_agent.failed")
      return i18n.t("ui.tool.cancel_agent.requested")
    }

    return (
      <div data-component="agent-tool-card">
        <ToolCall
          variant="panel"
          icon="stop"
          status={props.status}
          animate
          springContent
          trigger={
            <ToolTriggerRow
              title={title()}
              pending={pending()}
              chip={info().name}
              tint={data.agentColor(info().type)}
              animate={props.reveal}
            />
          }
        >
          <div data-component="agent-card">
            <Show when={reason()}>
              {(text) => (
                <div data-slot="agent-card-block">
                  <div data-slot="agent-card-label">
                    {failed() ? i18n.t("ui.tool.agent.error") : i18n.t("ui.tool.agent.reason")}
                  </div>
                  <div data-slot="agent-card-body">
                    <Markdown text={text()} />
                  </div>
                </div>
              )}
            </Show>
          </div>
        </ToolCall>
      </div>
    )
  },
})

ToolRegistry.register({
  name: "delegate_atom",
  render: ResumeAgentTool.render,
})

ToolRegistry.register({
  name: "delegate_experiment",
  render: ResumeAgentTool.render,
})

function CoordinationTool(props: ToolProps & { error?: string }) {
  const data = useData()
  const i18n = useI18n()
  const pending = () => busy(props.status)
  const report = () => props.tool === "report_parent"
  const id = () => {
    const value = props.input.agent_id ?? props.metadata.agent_id
    return typeof value === "string" ? value : undefined
  }
  const info = useAgentInfo(() => ({ agentId: id(), sessionId: props.metadata.session_id }))
  const label = () => {
    if (report()) {
      if (props.input.kind === "attention") return i18n.t("ui.collab.attention")
      if (props.input.kind === "milestone") return i18n.t("ui.collab.milestone")
      return
    }
    return info().name ?? i18n.t("ui.tool.agent.default")
  }
  const text = () => typeof props.input.message === "string" ? props.input.message.trim() : undefined
  const receipt = () => {
    if (pending() || props.error) return
    if (report()) return i18n.t(props.metadata.kind === "child_progress" ? "ui.collab.coalesced" : "ui.collab.reported")
    if (props.tool === "pause_agent") return i18n.t(props.input.paused === false ? "ui.collab.released" : "ui.collab.hold")
    if (props.metadata.delivery === "queued") return i18n.t("ui.collab.queued")
  }
  const trigger = (
    <ToolTriggerRow
      title={action(i18n, props.tool, props.input)}
      pending={pending()}
      chip={label()}
      tint={report() ? undefined : data.agentColor(info().type)}
      attention={props.input.priority === "urgent" || props.input.kind === "attention"}
      subtitle={props.error ? i18n.t("ui.tool.agent.status.failed") : props.tool === "pause_agent" ? receipt() : undefined}
      animate={props.reveal}
    />
  )
  return (
    <div data-component="collab-tool" data-error={props.error ? "" : undefined}>
      <Show when={!props.hideDetails} fallback={<ToolCall variant="row" icon="task" trigger={trigger} status={props.status} />}>
        <ToolCall
          variant="panel"
          icon="task"
          trigger={trigger}
          status={props.status}
          animate={props.animate}
          defaultOpen={props.defaultOpen}
          springContent
        >
          <div data-component="agent-card">
            <div data-slot="agent-card-meta">
              <Show when={!report()}>{info().name ?? id()}</Show>
              <Show when={receipt()}>{(value) => <span>{value()}</span>}</Show>
              <Show when={data.navigateToSession && info().sessionId}>
                {(session) => (
                  <button type="button" data-slot="agent-card-open" onClick={() => data.navigateToSession?.(session())}>
                    {i18n.t("ui.tool.agent.openSession")}
                    <Icon name="square-arrow-top-right" size="small" />
                  </button>
                )}
              </Show>
            </div>
            <Show when={props.error}>
              {(error) => <div data-slot="agent-card-body" data-variant="error" data-scrollable>{error()}</div>}
            </Show>
            <Show when={text()}>
              {(body) => <div data-slot="agent-card-body" data-scrollable>{body()}</div>}
            </Show>
          </div>
        </ToolCall>
      </Show>
    </div>
  )
}

for (const name of coordination) ToolRegistry.register({ name, render: CoordinationTool })

function ShellToolRenderer(props: any) {
  const i18n = useI18n()
  const pending = () => busy(props.status)
  const reveal = useToolReveal(pending, () => props.reveal !== false)
  const ssh = () => props.tool === "ssh"
  const title = () => i18n.t("ui.tool.shell")
  const subtitle = () => props.input.description ?? props.metadata.description
  const server = () => {
    if (!ssh()) return
    const value = props.metadata.server
    if (typeof value === "string" && value.trim().length > 0) return value
    if (typeof props.title === "string" && props.title.startsWith("SSH ")) return props.title.slice(4).trim()
  }
  const cmd = createMemo(() => {
    const value = props.input.command ?? props.metadata.command
    if (typeof value === "string") return value
    return ""
  })
  const output = createMemo(() => {
    if (typeof props.output === "string") return props.output
    if (typeof props.metadata.output === "string") return props.metadata.output
    return ""
  })
  const command = createMemo(() => `$ ${cmd()}`)
  const result = createMemo(() => stripAnsi(output()))
  const text = createMemo(() => {
    const value = result()
    return `${command()}${value ? "\n\n" + value : ""}`
  })
  const hasOutput = createMemo(() => result().length > 0)
  const [copied, setCopied] = createSignal(false)

  const handleCopy = async () => {
    const content = text()
    if (!content) return
    await navigator.clipboard.writeText(content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <ToolCall
      variant="panel"
      {...props}
      icon={ssh() ? "server" : "console"}
      animate
      springContent
      defaultOpen={false}
      trigger={
        <div data-slot="basic-tool-tool-info-structured">
          <div data-slot="basic-tool-tool-info-main">
            <span data-slot="basic-tool-tool-title">
              <TextShimmer text={title()} active={pending()} />
            </span>
            <span data-slot="shell-tool-chip" data-kind={ssh() ? "ssh" : "local"}>
              {ssh() ? "SSH" : "LOCAL"}
            </span>
            <Show when={subtitle()}>{(text) => <ShellText text={text()} animate={reveal()} />}</Show>
          </div>
        </div>
      }
    >
      <div data-component="bash-output">
        <Show when={server()}>
          {(server) => (
            <div data-slot="bash-server">
              <Icon name="server" size="small" />
              <span>{server()}</span>
            </div>
          )}
        </Show>
        <div data-slot="bash-copy">
          <Tooltip
            value={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
            placement="top"
            gutter={4}
          >
            <IconButton
              icon={copied() ? "check" : "copy"}
              size="small"
              variant="secondary"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleCopy}
              aria-label={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
            />
          </Tooltip>
        </div>
        <div data-slot="bash-scroll" data-scrollable>
          <pre data-slot="bash-pre">
            <code>{text()}</code>
          </pre>
        </div>
      </div>
    </ToolCall>
  )
}

ToolRegistry.register({
  name: "bash",
  render: ShellToolRenderer,
})

ToolRegistry.register({
  name: "ssh",
  render: ShellToolRenderer,
})

ToolRegistry.register({
  name: "edit",
  render(props) {
    const i18n = useI18n()
    const fileComponent = useFileComponent()
    const diagnostics = createMemo(() => getDiagnostics(props.metadata.diagnostics, props.input.filePath))
    const path = createMemo(() => props.metadata?.filediff?.file || props.input.filePath || "")
    const badge = createMemo(() => atomPathBadge(i18n, path()))
    const filename = () => getFilename(props.input.filePath ?? "")
    const pending = () => busy(props.status)
    const reveal = useToolReveal(pending, () => props.reveal !== false)
    return (
      <div data-component="edit-tool">
        <ToolCall
          variant="panel"
          {...props}
          icon="code-lines"
          defer
          trigger={
            <div data-component="edit-trigger">
              <div data-slot="message-part-title-area">
                <div data-slot="message-part-title">
                  <span data-slot="message-part-title-text">
                    <TextShimmer text={i18n.t("ui.messagePart.title.edit")} active={pending()} />
                  </span>
                  <Show when={filename()}>
                    {(name) => (
                      <ToolMetaLine
                        filename={name()}
                        path={props.input.filePath?.includes("/") ? getDirectory(props.input.filePath!) : undefined}
                        changes={props.metadata.filediff}
                        animate={reveal()}
                      />
                    )}
                  </Show>
                </div>
              </div>
            </div>
          }
        >
          <Show when={path()}>
            <ToolFileAccordion
              path={path()}
              badge={badge()}
              actions={
                <Show when={!pending() && props.metadata.filediff}>
                  {(diff) => <ToolChanges changes={diff()} animate={reveal()} />}
                </Show>
              }
            >
              <div data-component="edit-content">
                <Dynamic
                  component={fileComponent}
                  mode="diff"
                  before={{
                    name: props.metadata?.filediff?.file || props.input.filePath,
                    contents: props.metadata?.filediff?.before || props.input.oldString,
                  }}
                  after={{
                    name: props.metadata?.filediff?.file || props.input.filePath,
                    contents: props.metadata?.filediff?.after || props.input.newString,
                  }}
                />
              </div>
            </ToolFileAccordion>
          </Show>
          <DiagnosticsDisplay diagnostics={diagnostics()} />
        </ToolCall>
      </div>
    )
  },
})

ToolRegistry.register({
  name: "write",
  render(props) {
    const i18n = useI18n()
    const fileComponent = useFileComponent()
    const diagnostics = createMemo(() => getDiagnostics(props.metadata.diagnostics, props.input.filePath))
    const path = createMemo(() => props.input.filePath || "")
    const badge = createMemo(() => atomPathBadge(i18n, path()))
    const filename = () => getFilename(props.input.filePath ?? "")
    const pending = () => busy(props.status)
    const reveal = useToolReveal(pending, () => props.reveal !== false)
    return (
      <div data-component="write-tool">
        <ToolCall
          variant="panel"
          {...props}
          icon="code-lines"
          defer
          trigger={
            <div data-component="write-trigger">
              <div data-slot="message-part-title-area">
                <div data-slot="message-part-title">
                  <span data-slot="message-part-title-text">
                    <TextShimmer text={i18n.t("ui.messagePart.title.write")} active={pending()} />
                  </span>
                  <Show when={filename()}>
                    {(name) => (
                      <ToolMetaLine
                        filename={name()}
                        path={props.input.filePath?.includes("/") ? getDirectory(props.input.filePath!) : undefined}
                        animate={reveal()}
                      />
                    )}
                  </Show>
                </div>
              </div>
            </div>
          }
        >
          <Show when={props.input.content && path()}>
            <ToolFileAccordion path={path()} badge={badge()}>
              <div data-component="write-content">
                <Dynamic
                  component={fileComponent}
                  mode="text"
                  file={{
                    name: props.input.filePath,
                    contents: props.input.content,
                    cacheKey: checksum(props.input.content),
                  }}
                  overflow="scroll"
                />
              </div>
            </ToolFileAccordion>
          </Show>
          <DiagnosticsDisplay diagnostics={diagnostics()} />
        </ToolCall>
      </div>
    )
  },
})

interface ApplyPatchFile {
  filePath: string
  relativePath: string
  type: "add" | "update" | "delete" | "move"
  diff: string
  before: string
  after: string
  additions: number
  deletions: number
  movePath?: string
}

function patchAtom(file: ApplyPatchFile) {
  return atomFile(file.movePath ?? file.filePath ?? file.relativePath)
}

function patchBadge(i18n: UiI18n, file: ApplyPatchFile) {
  const atom = patchAtom(file)
  return atom ? atomBadge(i18n, atom.kind) : undefined
}

ToolRegistry.register({
  name: "apply_patch",
  render(props) {
    const i18n = useI18n()
    const fileComponent = useFileComponent()
    const files = createMemo(() => (props.metadata.files ?? []) as ApplyPatchFile[])
    const pending = createMemo(() => busy(props.status))
    const reveal = useToolReveal(pending, () => props.reveal !== false)
    const single = createMemo(() => {
      const list = files()
      if (list.length !== 1) return
      return list[0]
    })
    const [expanded, setExpanded] = createSignal<string[]>([])
    let seeded = false
    createEffect(() => {
      const list = files()
      if (list.length === 0) return
      if (seeded) return
      seeded = true
      setExpanded(list.filter((f) => f.type !== "delete").map((f) => f.filePath))
    })
    const subtitle = createMemo(() => {
      const count = files().length
      if (count === 0) return ""
      return `${count} ${i18n.t(count > 1 ? "ui.common.file.other" : "ui.common.file.one")}`
    })
    return (
      <div data-component="apply-patch-tool">
        <ToolCall
          variant="panel"
          {...props}
          icon="code-lines"
          defer
          trigger={
            <div data-component={single() ? "edit-trigger" : "write-trigger"}>
              <div data-slot="message-part-title-area">
                <div data-slot="message-part-title">
                  <span data-slot="message-part-title-text">
                    <TextShimmer text={i18n.t("ui.tool.patch")} active={pending()} />
                  </span>
                  <Show when={single()}>
                    {(file) => (
                      <ToolMetaLine
                        filename={getFilename(file().relativePath)}
                        path={file().relativePath.includes("/") ? getDirectory(file().relativePath) : undefined}
                        changes={{ additions: file().additions, deletions: file().deletions }}
                        animate={reveal()}
                        soft
                      />
                    )}
                  </Show>
                  <Show when={!single() && subtitle()}>{(text) => <ToolText text={text()} animate={reveal()} />}</Show>
                </div>
              </div>
            </div>
          }
        >
          <Show
            when={single()}
            fallback={
              <Show when={files().length > 0}>
                <Accordion
                  multiple
                  data-scope="apply-patch"
                  style={{ "--sticky-accordion-offset": "37px" }}
                  value={expanded()}
                  onChange={(value) => setExpanded(Array.isArray(value) ? value : value ? [value] : [])}
                >
                  <For each={files()}>
                    {(file) => {
                      const active = createMemo(() => expanded().includes(file.filePath))
                      const [visible, setVisible] = createSignal(false)
                      createEffect(() => {
                        if (!active()) {
                          setVisible(false)
                          return
                        }
                        requestAnimationFrame(() => {
                          if (!active()) return
                          setVisible(true)
                        })
                      })

                      return (
                        <Accordion.Item value={file.filePath} data-type={file.type}>
                          <StickyAccordionHeader>
                            <Accordion.Trigger>
                              <div data-slot="apply-patch-trigger-content">
                                <div data-slot="apply-patch-file-info">
                                  <FileIcon node={{ path: file.relativePath, type: "file" }} />
                                  <div data-slot="apply-patch-file-name-container">
                                    <Show when={file.relativePath.includes("/")}>
                                      <span data-slot="apply-patch-directory">{`\u202A${getDirectory(file.relativePath)}\u202C`}</span>
                                    </Show>
                                    <span data-slot="apply-patch-filename">{getFilename(file.relativePath)}</span>
                                    <Show when={patchBadge(i18n, file)}>
                                      {(badge) => <span data-slot="atom-file-badge">{badge()}</span>}
                                    </Show>
                                  </div>
                                </div>
                                <div data-slot="apply-patch-trigger-actions">
                                  <Switch>
                                    <Match when={file.type === "add"}>
                                      <span data-slot="apply-patch-change" data-type="added">
                                        {i18n.t("ui.patch.action.created")}
                                      </span>
                                    </Match>
                                    <Match when={file.type === "delete"}>
                                      <span data-slot="apply-patch-change" data-type="removed">
                                        {i18n.t("ui.patch.action.deleted")}
                                      </span>
                                    </Match>
                                    <Match when={file.type === "move"}>
                                      <span data-slot="apply-patch-change" data-type="modified">
                                        {i18n.t("ui.patch.action.moved")}
                                      </span>
                                    </Match>
                                    <Match when={true}>
                                      <DiffChanges changes={{ additions: file.additions, deletions: file.deletions }} />
                                    </Match>
                                  </Switch>
                                  <Icon name="chevron-grabber-vertical" size="small" />
                                </div>
                              </div>
                            </Accordion.Trigger>
                          </StickyAccordionHeader>
                          <Accordion.Content>
                            <Show when={visible()}>
                              <div data-component="apply-patch-file-diff">
                                <Dynamic
                                  component={fileComponent}
                                  mode="diff"
                                  before={{ name: file.filePath, contents: file.before }}
                                  after={{ name: file.movePath ?? file.filePath, contents: file.after }}
                                />
                              </div>
                            </Show>
                          </Accordion.Content>
                        </Accordion.Item>
                      )
                    }}
                  </For>
                </Accordion>
              </Show>
            }
          >
            {(file) => (
              <ToolFileAccordion
                path={file().relativePath}
                badge={patchBadge(i18n, file())}
                actions={
                  <Switch>
                    <Match when={file().type === "add"}>
                      <span data-slot="apply-patch-change" data-type="added">
                        {i18n.t("ui.patch.action.created")}
                      </span>
                    </Match>
                    <Match when={file().type === "delete"}>
                      <span data-slot="apply-patch-change" data-type="removed">
                        {i18n.t("ui.patch.action.deleted")}
                      </span>
                    </Match>
                    <Match when={file().type === "move"}>
                      <span data-slot="apply-patch-change" data-type="modified">
                        {i18n.t("ui.patch.action.moved")}
                      </span>
                    </Match>
                    <Match when={true}>
                      <ToolChanges
                        changes={{ additions: file().additions, deletions: file().deletions }}
                        animate={reveal()}
                      />
                    </Match>
                  </Switch>
                }
              >
                <div data-component="apply-patch-file-diff">
                  <Dynamic
                    component={fileComponent}
                    mode="diff"
                    before={{ name: file().filePath, contents: file().before }}
                    after={{ name: file().movePath ?? file().filePath, contents: file().after }}
                  />
                </div>
              </ToolFileAccordion>
            )}
          </Show>
        </ToolCall>
      </div>
    )
  },
})

ToolRegistry.register({
  name: "todowrite",
  render(props) {
    const i18n = useI18n()
    const todos = createMemo(() => {
      const meta = props.metadata?.todos
      if (Array.isArray(meta)) return meta

      const input = props.input.todos
      if (Array.isArray(input)) return input

      return []
    })
    const pending = createMemo(() => busy(props.status))

    const subtitle = createMemo(() => {
      const list = todos()
      if (list.length === 0) return ""
      return `${list.filter((t: Todo) => t.status === "completed").length}/${list.length}`
    })

    return (
      <ToolCall
        variant="panel"
        {...props}
        defaultOpen
        icon="checklist"
        trigger={
          <ToolTriggerRow
            title={i18n.t("ui.tool.todos")}
            pending={pending()}
            subtitle={subtitle()}
            animate={props.reveal}
          />
        }
      >
        <Show when={todos().length}>
          <div data-component="todos">
            <For each={todos()}>
              {(todo: Todo) => (
                <Checkbox readOnly checked={todo.status === "completed"}>
                  <span
                    data-slot="message-part-todo-content"
                    data-completed={todo.status === "completed" ? "completed" : undefined}
                  >
                    {todo.content}
                  </span>
                </Checkbox>
              )}
            </For>
          </div>
        </Show>
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "question",
  render(props) {
    const i18n = useI18n()
    const questions = createMemo(() => (props.input.questions ?? []) as QuestionInfo[])
    const answers = createMemo(() => (props.metadata.answers ?? []) as QuestionAnswer[])
    const completed = createMemo(() => answers().length > 0)
    const pending = createMemo(() => busy(props.status))

    const subtitle = createMemo(() => {
      const count = questions().length
      if (count === 0) return ""
      if (completed()) return i18n.t("ui.question.subtitle.answered", { count })
      return `${count} ${i18n.t(count > 1 ? "ui.common.question.other" : "ui.common.question.one")}`
    })

    return (
      <ToolCall
        variant="panel"
        {...props}
        defaultOpen={false}
        icon="bubble-5"
        trigger={
          <ToolTriggerRow
            title={i18n.t("ui.tool.questions")}
            pending={pending()}
            subtitle={subtitle()}
            animate={props.reveal}
          />
        }
      >
        <Show when={completed()}>
          <div data-component="question-answers">
            <For each={questions()}>
              {(q, i) => {
                const answer = () => answers()[i()] ?? []
                return (
                  <div data-slot="question-answer-item">
                    <div data-slot="question-text">{q.question}</div>
                    <div data-slot="answer-text">{answer().join(", ") || i18n.t("ui.question.answer.none")}</div>
                  </div>
                )
              }}
            </For>
          </div>
        </Show>
      </ToolCall>
    )
  },
})

ToolRegistry.register({
  name: "skill",
  render(props) {
    const i18n = useI18n()
    const pending = createMemo(() => busy(props.status))
    const name = createMemo(() => {
      const value = props.input.name || props.metadata.name
      if (typeof value === "string") return value
    })
    return (
      <ToolCall
        variant="row"
        icon="brain"
        status={props.status}
        trigger={
          <ToolTriggerRow
            title={i18n.t("ui.tool.skill")}
            pending={pending()}
            subtitle={name()}
            animate={props.reveal}
            revealOnMount
          />
        }
        animate
      />
    )
  },
})
