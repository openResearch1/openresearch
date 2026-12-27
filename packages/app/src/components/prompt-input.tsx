import { useFilteredList } from "@opencode-ai/ui/hooks"
import { useSpring } from "@opencode-ai/ui/motion-spring"
import {
  createEffect,
  on,
  Component,
  Show,
  onCleanup,
  Switch,
  Match,
  createMemo,
  createSignal,
  type JSX,
} from "solid-js"
import { createStore } from "solid-js/store"
import { createFocusSignal } from "@solid-primitives/active-element"
import { useLocal } from "@/context/local"
import { selectionFromLines, type SelectedLineRange, useFile } from "@/context/file"
import {
  ContentPart,
  DEFAULT_PROMPT,
  isPromptEqual,
  Prompt,
  usePrompt,
  ImageAttachmentPart,
  AgentPart,
  AtomPart,
  TerminalPart,
  FileAttachmentPart,
  type AtomKind,
} from "@/context/prompt"
import { useLayout } from "@/context/layout"
import { useSDK } from "@/context/sdk"
import { useSessionID } from "@/context/session-id"
import { useSessionActive, useSessionScope } from "@/context/session-view"
import { useSync } from "@/context/sync"
import { useComments } from "@/context/comments"
import { Button } from "@opencode-ai/ui/button"
import { Switch as Toggle } from "@opencode-ai/ui/switch"
import { DockShellForm, DockTray } from "@opencode-ai/ui/dock-surface"
import { Icon } from "@opencode-ai/ui/icon"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { Tooltip, TooltipKeybind } from "@opencode-ai/ui/tooltip"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Select } from "@opencode-ai/ui/select"
import { RadioGroup } from "@opencode-ai/ui/radio-group"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ModelSelectorPopover } from "@/components/dialog-select-model"
import { DialogSelectModelUnpaid } from "@/components/dialog-select-model-unpaid"
import { useProviders } from "@/hooks/use-providers"
import { useCommand } from "@/context/command"
import { Persist, persisted } from "@/utils/persist"
import { usePermission } from "@/context/permission"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { createTextFragment, getCursorPosition, setCursorPosition, setRangeEdge } from "./prompt-input/editor-dom"
import { createPromptAttachments, ACCEPTED_FILE_TYPES } from "./prompt-input/attachments"
import {
  canNavigateHistoryAtCursor,
  navigatePromptHistory,
  prependHistoryEntry,
  type PromptHistoryComment,
  type PromptHistoryEntry,
  type PromptHistoryStoredEntry,
  promptLength,
} from "./prompt-input/history"
import { createPromptSubmit } from "./prompt-input/submit"
import { PromptPopover, type AtOption, type SlashCommand } from "./prompt-input/slash-popover"
import { PromptContextItems } from "./prompt-input/context-items"
import { PromptImageAttachments } from "./prompt-input/image-attachments"
import { PromptDragOverlay } from "./prompt-input/drag-overlay"
import { promptPlaceholder } from "./prompt-input/placeholder"
import { ImagePreview } from "@opencode-ai/ui/image-preview"
import { Dialog } from "@opencode-ai/ui/dialog"
import { showToast } from "@opencode-ai/ui/toast"

interface PromptInputProps {
  class?: string
  compact?: boolean
  agent?: string
  research?: "main" | "atom" | "experiment"
  ref?: (el: HTMLDivElement) => void
  newSessionWorktree?: string
  onNewSessionWorktreeReset?: () => void
  onSubmit?: () => void
  actions?: JSX.Element
}

const EXAMPLES = [
  "prompt.example.1",
  "prompt.example.2",
  "prompt.example.3",
  "prompt.example.4",
  "prompt.example.5",
  "prompt.example.6",
  "prompt.example.7",
  "prompt.example.8",
  "prompt.example.9",
  "prompt.example.10",
  "prompt.example.11",
  "prompt.example.12",
  "prompt.example.13",
  "prompt.example.14",
  "prompt.example.15",
  "prompt.example.16",
  "prompt.example.17",
  "prompt.example.18",
  "prompt.example.19",
  "prompt.example.20",
  "prompt.example.21",
  "prompt.example.22",
  "prompt.example.23",
  "prompt.example.24",
  "prompt.example.25",
] as const

const NON_EMPTY_TEXT = /[^\s\u200B]/
const AT_AGENT_LIST = [
  "research_project_init",
  "experiment_plan",
  "experiment_commit",
  "project_runtime_env_setup",
  "experiment_resource_prepare",
  "general",
  "explore",
] as const
const SESSION_AGENTS = {
  experiment: ["experiment", "plan", "build"],
  atom: ["plan", "build", "research"],
  main: ["research", "deep_research", "plan", "build"],
} as const

type Mode = "normal" | "shell" | "ssh" | "remote-task"

type ServerConfig =
  | {
      mode: "direct"
      address: string
      port: number
      user: string
      resource_root?: string
    }
  | {
      mode: "ssh_config"
      host_alias: string
      user?: string
      resource_root?: string
    }

type ServerRow = {
  id: string
  config: ServerConfig
}

function serverLabel(row: ServerRow) {
  if (row.config.mode === "ssh_config") {
    return row.config.user ? `${row.config.user}@${row.config.host_alias}` : row.config.host_alias
  }
  return `${row.config.user}@${row.config.address}:${row.config.port}`
}

function DialogNewIdea(props: { onCancel: () => void; onSubmit: (idea: string) => void }) {
  const dialog = useDialog()
  const [idea, setIdea] = createSignal("")

  const submit = () => {
    const value = idea().trim()
    if (!value) return
    dialog.close()
    props.onSubmit(value)
  }

  return (
    <Dialog title="Add New Idea" fit class="w-full max-w-[560px] mx-auto">
      <div class="px-6 py-5 flex flex-col gap-4">
        <p class="text-13-regular text-text-weak">
          Describe the idea you want to turn into a validation-oriented atom tree.
        </p>
        <textarea
          value={idea()}
          onInput={(e) => setIdea(e.currentTarget.value)}
          placeholder="Example: I think balancing the singular value spectrum helps continual learning."
          rows={6}
          class="w-full rounded-lg border border-border-base bg-background-base px-3 py-2 text-14-regular text-text-strong outline-none resize-y min-h-[140px]"
        />
        <div class="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => {
              dialog.close()
              props.onCancel()
            }}
          >
            Cancel
          </Button>
          <Button disabled={!idea().trim()} onClick={submit}>
            Start
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

export const PromptInput: Component<PromptInputProps> = (props) => {
  const sdk = useSDK()
  const sync = useSync()
  const local = useLocal()
  const files = useFile()
  const prompt = usePrompt()
  const layout = useLayout()
  const comments = useComments()
  const params = useSessionID()
  const active = useSessionActive()
  const scope = useSessionScope()
  const dialog = useDialog()
  const providers = useProviders()
  const command = useCommand()
  const permission = usePermission()
  const language = useLanguage()
  const platform = usePlatform()
  let editorRef!: HTMLDivElement
  let fileInputRef: HTMLInputElement | undefined
  let scrollRef!: HTMLDivElement
  let slashPopoverRef!: HTMLDivElement

  const mirror = { input: false }
  const inset = 44
  const editable = () => active() && editorRef?.isConnected

  const scrollCursorIntoView = () => {
    if (!editable()) return
    const container = scrollRef
    const selection = window.getSelection()
    if (!container || !selection || selection.rangeCount === 0) return

    const range = selection.getRangeAt(0)
    if (!editorRef.contains(range.startContainer)) return

    const cursor = getCursorPosition(editorRef)
    const length = promptLength(prompt.current().filter((part) => part.type !== "image"))
    if (cursor >= length) {
      container.scrollTop = container.scrollHeight
      return
    }

    const rect = range.getClientRects().item(0) ?? range.getBoundingClientRect()
    if (!rect.height) return

    const containerRect = container.getBoundingClientRect()
    const top = rect.top - containerRect.top + container.scrollTop
    const bottom = rect.bottom - containerRect.top + container.scrollTop
    const padding = 12

    if (top < container.scrollTop + padding) {
      container.scrollTop = Math.max(0, top - padding)
      return
    }

    if (bottom > container.scrollTop + container.clientHeight - inset) {
      container.scrollTop = bottom - container.clientHeight + inset
    }
  }

  const queueScroll = () => {
    requestAnimationFrame(scrollCursorIntoView)
  }

  const sessionKey = createMemo(() => {
    const id = params.id ?? scope()
    return `${params.dir}${id ? "/" + id : ""}`
  })
  const tabs = createMemo(() => layout.tabs(sessionKey))
  const view = createMemo(() => layout.view(sessionKey))

  const commentInReview = (path: string) => {
    const sessionID = params.id
    if (!sessionID) return false

    const diffs = sync.data.session_diff[sessionID]
    if (!diffs) return false
    return diffs.some((diff) => diff.file === path)
  }

  const openComment = (item: { path: string; commentID?: string; commentOrigin?: "review" | "file" }) => {
    if (!active()) return
    if (!item.commentID) return

    const draft = comments.capture()
    const focus = { file: item.path, id: item.commentID }
    comments.setActive(focus)

    const queueCommentFocus = (attempts = 6) => {
      const schedule = (left: number) => {
        requestAnimationFrame(() => {
          if (!editable() || comments.capture() !== draft) return
          comments.setFocus({ ...focus })
          if (left <= 0) return
          requestAnimationFrame(() => {
            if (!editable() || comments.capture() !== draft) return
            const current = comments.focus()
            if (!current) return
            if (current.file !== focus.file || current.id !== focus.id) return
            schedule(left - 1)
          })
        })
      }

      schedule(attempts)
    }

    const wantsReview = item.commentOrigin === "review" || (item.commentOrigin !== "file" && commentInReview(item.path))
    if (wantsReview) {
      if (!view().reviewPanel.opened()) view().reviewPanel.open()
      layout.fileTree.setTab("changes")
      tabs().setActive("review")
      queueCommentFocus()
      return
    }

    if (!view().reviewPanel.opened()) view().reviewPanel.open()
    layout.fileTree.setTab("all")
    const tab = files.tab(item.path)
    tabs().open(tab)
    tabs().setActive(tab)
    Promise.resolve(files.load(item.path)).finally(() => queueCommentFocus())
  }

  const recent = createMemo(() => {
    const all = tabs().all()
    const active = tabs().active()
    const order = active ? [active, ...all.filter((x) => x !== active)] : all
    const seen = new Set<string>()
    const paths: string[] = []

    for (const tab of order) {
      const path = files.pathFromTab(tab)
      if (!path) continue
      if (seen.has(path)) continue
      seen.add(path)
      paths.push(path)
    }

    return paths
  })
  const info = createMemo(() => (params.id ? sync.session.get(params.id) : undefined))
  const status = createMemo(
    () =>
      sync.data.session_status[params.id ?? ""] ?? {
        type: "idle",
      },
  )
  const working = createMemo(() => status()?.type !== "idle")
  const steering = createMemo(() => {
    const current = status()
    if (current.type !== "idle") return current.steering
  })
  const imageAttachments = createMemo(() =>
    prompt.current().filter((part): part is ImageAttachmentPart => part.type === "image"),
  )

  const [store, setStore] = createStore<{
    popover: "at" | "slash" | null
    historyIndex: number
    savedPrompt: PromptHistoryEntry | null
    placeholder: number
    draggingType: "image" | "@mention" | null
    mode: Mode
    sshServerId: string | undefined
    applyingHistory: boolean
  }>({
    popover: null,
    historyIndex: -1,
    savedPrompt: null as PromptHistoryEntry | null,
    placeholder: Math.floor(Math.random() * EXAMPLES.length),
    draggingType: null,
    mode: "normal",
    sshServerId: undefined,
    applyingHistory: false,
  })

  const buttonsSpring = useSpring(() => (store.mode === "normal" ? 1 : 0), { visualDuration: 0.2, bounce: 0 })

  const commentCount = createMemo(() => {
    if (store.mode !== "normal") return 0
    return prompt.context.items().filter((item) => !!item.comment?.trim()).length
  })

  const contextItems = createMemo(() => {
    const items = prompt.context.items()
    if (store.mode === "normal") return items
    return items.filter((item) => !item.comment?.trim())
  })

  const [servers, setServers] = createSignal<ServerRow[]>([])
  let serverVersion = 0
  const loadServers = () => {
    const current = ++serverVersion
    void sdk.client.research.server
      .list()
      .then((res) => {
        if (current !== serverVersion) return
        setServers(
          ((res.data ?? []) as ServerRow[]).filter(
            (item) => item.config.mode === "direct" || item.config.mode === "ssh_config",
          ),
        )
      })
      .catch(() => {
        if (current === serverVersion) setServers([])
      })
  }
  createEffect(loadServers)
  onCleanup(() => serverVersion++)

  const sshServers = createMemo(() => servers())
  const sshServerOptions = createMemo(() => sshServers().map((item) => item.id))
  const policy = createMemo(() => {
    if (props.agent) return { names: [props.agent], default: props.agent }
    if (props.research === "experiment") return { names: [...SESSION_AGENTS.experiment], default: "experiment" }
    if (props.research === "atom") return { names: [...SESSION_AGENTS.atom], default: "research" }
    if (props.research === "main") return { names: [...SESSION_AGENTS.main], default: "research" }
  })
  const agents = createMemo(() => {
    const value = policy()
    if (!value) return local.agent.list()
    return value.names.flatMap((name) => local.agent.list().find((agent) => agent.name === name) ?? [])
  })
  const selectedAgent = createMemo(() => {
    const available = agents()
    const current = local.agent.current()
    if (current && available.some((agent) => agent.name === current.name)) return current
    const fallback = policy()?.default
    return available.find((agent) => agent.name === fallback) ?? available[0]
  })
  const selectAgent = (name: string | undefined) => {
    if (!active()) return
    if (!name || !agents().some((agent) => agent.name === name)) return
    local.agent.set(name)
  }
  const moveAgent = (direction: 1 | -1) => {
    const available = agents()
    if (available.length === 0) return
    const current = selectedAgent()?.name
    const index = Math.max(0, available.findIndex((agent) => agent.name === current))
    const next = (index + direction + available.length) % available.length
    selectAgent(available[next]?.name)
  }
  const remoteTaskAvailable = createMemo(() => props.research === "experiment")

  createEffect(() => {
    if (store.mode !== "ssh") return
    const list = sshServers()
    if (list.length === 0) {
      setStore("sshServerId", undefined)
      return
    }
    if (store.sshServerId && list.some((item) => item.id === store.sshServerId)) return
    setStore("sshServerId", list[0].id)
  })

  createEffect(() => {
    if (store.mode !== "remote-task") return
    if (remoteTaskAvailable()) return
    setStore("mode", "normal")
  })

  const hasUserPrompt = createMemo(() => {
    const sessionID = params.id
    if (!sessionID) return false
    const messages = sync.data.message[sessionID]
    if (!messages) return false
    return messages.some((m) => m.role === "user")
  })

  const [history, setHistory] = persisted(
    Persist.global("prompt-history", ["prompt-history.v1"]),
    createStore<{
      entries: PromptHistoryStoredEntry[]
    }>({
      entries: [],
    }),
  )
  const [shellHistory, setShellHistory] = persisted(
    Persist.global("prompt-history-shell", ["prompt-history-shell.v1"]),
    createStore<{
      entries: PromptHistoryStoredEntry[]
    }>({
      entries: [],
    }),
  )

  const suggest = createMemo(() => !hasUserPrompt())

  const placeholder = createMemo(() => {
    if (steering() && store.mode === "normal" && !commentCount()) return language.t("session.collab.instruction")
    return promptPlaceholder({
      mode: store.mode,
      commentCount: commentCount(),
      example: suggest() ? language.t(EXAMPLES[store.placeholder]) : "",
      suggest: suggest(),
      t: (key, params) => language.t(key as Parameters<typeof language.t>[0], params as never),
    })
  })

  const historyComments = () => {
    const byID = new Map(comments.all().map((item) => [`${item.file}\n${item.id}`, item] as const))
    return prompt.context.items().flatMap((item) => {
      if (item.type !== "file") return []
      const comment = item.comment?.trim()
      if (!comment) return []

      const selection = item.commentID ? byID.get(`${item.path}\n${item.commentID}`)?.selection : undefined
      const nextSelection =
        selection ??
        (item.selection
          ? ({
              start: item.selection.startLine,
              end: item.selection.endLine,
            } satisfies SelectedLineRange)
          : undefined)
      if (!nextSelection) return []

      return [
        {
          id: item.commentID ?? item.key,
          path: item.path,
          selection: { ...nextSelection },
          comment,
          time: item.commentID ? (byID.get(`${item.path}\n${item.commentID}`)?.time ?? Date.now()) : Date.now(),
          origin: item.commentOrigin,
          preview: item.preview,
        } satisfies PromptHistoryComment,
      ]
    })
  }

  const applyHistoryComments = (items: PromptHistoryComment[]) => {
    comments.replace(
      items.map((item) => ({
        id: item.id,
        file: item.path,
        selection: { ...item.selection },
        comment: item.comment,
        time: item.time,
      })),
    )
    prompt.context.replaceComments(
      items.map((item) => ({
        type: "file" as const,
        path: item.path,
        selection: selectionFromLines(item.selection),
        comment: item.comment,
        commentID: item.id,
        commentOrigin: item.origin,
        preview: item.preview,
      })),
    )
  }

  const applyHistoryPrompt = (entry: PromptHistoryEntry, position: "start" | "end") => {
    const p = entry.prompt
    const length = position === "start" ? 0 : promptLength(p)
    setStore("applyingHistory", true)
    applyHistoryComments(entry.comments)
    prompt.set(p, length)
    requestAnimationFrame(() => {
      setStore("applyingHistory", false)
      if (!editable()) return
      editorRef.focus()
      setCursorPosition(editorRef, length)
      queueScroll()
    })
  }

  const getCaretState = () => {
    const selection = window.getSelection()
    const textLength = promptLength(prompt.current())
    if (!selection || selection.rangeCount === 0) {
      return { collapsed: false, cursorPosition: 0, textLength }
    }
    const anchorNode = selection.anchorNode
    if (!anchorNode || !editorRef.contains(anchorNode)) {
      return { collapsed: false, cursorPosition: 0, textLength }
    }
    return {
      collapsed: selection.isCollapsed,
      cursorPosition: getCursorPosition(editorRef),
      textLength,
    }
  }

  const isFocused = createFocusSignal(() => editorRef)
  const escBlur = () => platform.platform === "desktop" && platform.os === "macos"

  const pick = () => {
    if (active()) fileInputRef?.click()
  }

  const setMode = (mode: Mode) => {
    if (!active()) return
    if (props.agent && mode !== "normal") return
    setStore("mode", mode)
    setStore("popover", null)
    if (mode === "ssh") loadServers()
    requestAnimationFrame(() => {
      if (editable()) editorRef.focus()
    })
  }

  const shellModeKey = "mod+shift+x"
  const sshModeKey = "mod+shift+s"
  const normalModeKey = "mod+shift+e"

  command.register(() => {
    if (!active()) return []
    return [
      {
        id: "file.attach",
        title: language.t("prompt.action.attachFile"),
        category: language.t("command.category.file"),
        keybind: "mod+u",
        disabled: store.mode !== "normal",
        onSelect: pick,
      },
      {
        id: "prompt.mode.shell",
        title: language.t("command.prompt.mode.shell"),
        category: language.t("command.category.session"),
        keybind: shellModeKey,
        disabled: !!props.agent || store.mode === "shell",
        onSelect: () => setMode("shell"),
      },
      {
        id: "prompt.mode.ssh",
        title: language.t("command.prompt.mode.ssh"),
        category: language.t("command.category.session"),
        keybind: sshModeKey,
        disabled: !!props.agent || store.mode === "ssh",
        onSelect: () => setMode("ssh"),
      },
      {
        id: "prompt.mode.remoteTask",
        title: language.t("command.prompt.mode.remoteTask"),
        category: language.t("command.category.session"),
        disabled: !!props.agent || store.mode === "remote-task" || !remoteTaskAvailable(),
        onSelect: () => setMode("remote-task"),
      },
      {
        id: "prompt.mode.normal",
        title: language.t("command.prompt.mode.normal"),
        category: language.t("command.category.session"),
        keybind: normalModeKey,
        disabled: store.mode === "normal",
        onSelect: () => setMode("normal"),
      },
      {
        id: "agent.cycle",
        title: language.t("command.agent.cycle"),
        description: language.t("command.agent.cycle.description"),
        category: language.t("command.category.agent"),
        keybind: "mod+.",
        slash: "agent",
        disabled: !!props.agent || agents().length < 2,
        onSelect: () => moveAgent(1),
      },
      {
        id: "agent.cycle.reverse",
        title: language.t("command.agent.cycle.reverse"),
        description: language.t("command.agent.cycle.reverse.description"),
        category: language.t("command.category.agent"),
        keybind: "shift+mod+.",
        disabled: !!props.agent || agents().length < 2,
        onSelect: () => moveAgent(-1),
      },
    ]
  })

  const closePopover = () => setStore("popover", null)

  const resetHistoryNavigation = (force = false) => {
    if (!force && (store.historyIndex < 0 || store.applyingHistory)) return
    setStore("historyIndex", -1)
    setStore("savedPrompt", null)
  }

  const clearEditor = () => {
    editorRef.innerHTML = ""
  }

  const setEditorText = (text: string) => {
    clearEditor()
    editorRef.textContent = text
  }

  const focusEditorEnd = () => {
    requestAnimationFrame(() => {
      if (!editable()) return
      editorRef.focus()
      const range = document.createRange()
      const selection = window.getSelection()
      range.selectNodeContents(editorRef)
      range.collapse(false)
      selection?.removeAllRanges()
      selection?.addRange(range)
    })
  }

  const currentCursor = () => {
    if (!editable()) return null
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || !editorRef.contains(selection.anchorNode)) return null
    return getCursorPosition(editorRef)
  }

  const renderEditorWithCursor = (parts: Prompt) => {
    const cursor = currentCursor()
    renderEditor(parts)
    if (cursor !== null) setCursorPosition(editorRef, cursor)
  }

  createEffect(() => {
    params.id
    if (params.id) return
    if (!suggest()) return
    const interval = setInterval(() => {
      setStore("placeholder", (prev) => (prev + 1) % EXAMPLES.length)
    }, 6500)
    onCleanup(() => clearInterval(interval))
  })

  const [composing, setComposing] = createSignal(false)
  const isImeComposing = (event: KeyboardEvent) => event.isComposing || composing() || event.keyCode === 229

  const handleBlur = () => {
    closePopover()
    setComposing(false)
  }

  const agentList = createMemo(() => [
    { type: "action" as const, name: "add_new_idea", display: "add_new_idea" },
    ...sync.data.agent
      .filter((agent) => AT_AGENT_LIST.includes(agent.name as (typeof AT_AGENT_LIST)[number]))
      .sort(
        (a, b) =>
          AT_AGENT_LIST.indexOf(a.name as (typeof AT_AGENT_LIST)[number]) -
          AT_AGENT_LIST.indexOf(b.name as (typeof AT_AGENT_LIST)[number]),
      )
      .map((agent): AtOption => ({ type: "agent", name: agent.name, display: agent.name })),
  ])
  const agentNames = createMemo(() => agents().map((agent) => agent.name))

  const startIdeaWorkflow = async (idea: string) => {
    const sessionID = params.id
    if (!sessionID) {
      showToast({
        title: "Idea Not Started",
        description: "Open a session before adding a new idea.",
        variant: "error",
      })
      return
    }

    const currentModel = local.model.current()
    if (!currentModel) {
      showToast({
        title: "Idea Not Started",
        description: "Select a model before adding a new idea.",
        variant: "error",
      })
      return
    }

    const text = [
      "Build a validation-oriented atom tree for the following research idea.",
      "",
      `Idea: ${idea}`,
      "",
      "The tree should consider whether this idea is related to existing atoms and should link conservatively when appropriate.",
      "If the idea extends an existing direction, treat it incrementally instead of rebuilding unrelated trees.",
    ].join("\n")

    await sdk.client.session.promptAsync({
      sessionID,
      agent: "research_idea",
      model: {
        modelID: currentModel.id,
        providerID: currentModel.provider.id,
      },
      variant: local.model.variant.current(),
      serviceTier: local.model.fast.available() ? (local.model.fast.enabled() ? "priority" : "default") : undefined,
      parts: [{ type: "text", text }],
    })

    showToast({
      title: "Idea Workflow Started",
      description: "Started building a validation tree for the new idea.",
      variant: "success",
    })
  }

  const handleAtSelect = (option: AtOption | undefined) => {
    if (!active()) return
    if (!option) return
    if (option.type === "action") {
      closePopover()
      if (option.name === "add_new_idea") {
        dialog.show(() => (
          <DialogNewIdea
            onCancel={() => {}}
            onSubmit={(idea) =>
              void startIdeaWorkflow(idea).catch((error) => {
                console.error("Failed to start idea workflow:", error)
                showToast({
                  title: "Idea Not Started",
                  description: error instanceof Error ? error.message : "Failed to start idea workflow.",
                  variant: "error",
                })
              })
            }
          />
        ))
      }
      return
    }
    if (option.type === "agent") {
      addPart({ type: "agent", name: option.name, content: "@" + option.name, start: 0, end: 0 })
    } else {
      addPart({ type: "file", path: option.path, content: "@" + option.path, start: 0, end: 0 })
    }
  }

  const atKey = (x: AtOption | undefined) => {
    if (!x) return ""
    if (x.type === "agent") return `agent:${x.name}`
    if (x.type === "action") return `action:${x.name}`
    return `file:${x.path}`
  }

  const {
    flat: atFlat,
    active: atActive,
    setActive: setAtActive,
    onInput: atOnInput,
    onKeyDown: atOnKeyDown,
  } = useFilteredList<AtOption>({
    items: async (query) => {
      const agents = agentList()
      if (!query.trim()) return agents
      const open = recent()
      const seen = new Set(open)
      const pinned: AtOption[] = open.map((path) => ({ type: "file", path, display: path, recent: true }))
      const paths = await files.searchFilesAndDirectories(query)
      const fileOptions: AtOption[] = paths
        .filter((path) => !seen.has(path))
        .map((path) => ({ type: "file", path, display: path }))
      return [...agents, ...pinned, ...fileOptions]
    },
    key: atKey,
    filterKeys: ["display"],
    groupBy: (item) => {
      if (item.type === "agent" || item.type === "action") return "agent"
      if (item.recent) return "recent"
      return "file"
    },
    sortGroupsBy: (a, b) => {
      const rank = (category: string) => {
        if (category === "agent") return 0
        if (category === "recent") return 1
        return 2
      }
      return rank(a.category) - rank(b.category)
    },
    onSelect: handleAtSelect,
  })

  const slashCommands = createMemo<SlashCommand[]>(() => {
    const builtin = command.options
      .filter((opt) => !opt.disabled && !opt.id.startsWith("suggested.") && opt.slash)
      .map((opt) => ({
        id: opt.id,
        trigger: opt.slash!,
        title: opt.title,
        description: opt.description,
        keybind: opt.keybind,
        type: "builtin" as const,
      }))

    const custom = sync.data.command.map((cmd) => ({
      id: `custom.${cmd.name}`,
      trigger: cmd.name,
      title: cmd.name,
      description: cmd.description,
      type: "custom" as const,
      source: cmd.source,
    }))

    return [...custom, ...builtin]
  })

  const handleSlashSelect = (cmd: SlashCommand | undefined) => {
    if (!active()) return
    if (!cmd) return
    closePopover()

    if (cmd.type === "custom") {
      const text = `/${cmd.trigger} `
      setEditorText(text)
      prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
      focusEditorEnd()
      return
    }

    clearEditor()
    prompt.set([{ type: "text", content: "", start: 0, end: 0 }], 0)
    command.trigger(cmd.id, "slash")
  }

  const {
    flat: slashFlat,
    active: slashActive,
    setActive: setSlashActive,
    onInput: slashOnInput,
    onKeyDown: slashOnKeyDown,
  } = useFilteredList<SlashCommand>({
    items: slashCommands,
    key: (x) => x?.id,
    filterKeys: ["trigger", "title"],
    onSelect: handleSlashSelect,
  })

  const createPill = (part: FileAttachmentPart | AgentPart | AtomPart | TerminalPart) => {
    const pill = document.createElement("span")
    pill.textContent = part.content
    pill.setAttribute("data-type", part.type)
    if (part.type === "file") pill.setAttribute("data-path", part.path)
    if (part.type === "agent") pill.setAttribute("data-name", part.name)
    if (part.type === "atom") {
      pill.setAttribute("data-atom-id", part.atomId)
      pill.setAttribute("data-name", part.name)
      pill.setAttribute("data-atom-kind", part.atomType)
      pill.setAttribute("data-label", "ATOM")
      pill.setAttribute("title", `${part.atomType}: ${part.name}`)
    }
    if (part.type === "terminal") {
      pill.setAttribute("data-pty-id", part.ptyID)
      pill.setAttribute("data-title", part.title)
      if (part.terminalType) pill.setAttribute("data-terminal-type", part.terminalType)
      if (part.remoteLabel) pill.setAttribute("data-remote-label", part.remoteLabel)
      pill.setAttribute("data-label", "TERM")
      pill.setAttribute("title", [part.title, part.remoteLabel, part.ptyID].filter(Boolean).join(" · "))
    }
    pill.setAttribute("contenteditable", "false")
    pill.style.userSelect = "text"
    pill.style.cursor = "default"
    return pill
  }

  const isNormalizedEditor = () =>
    Array.from(editorRef.childNodes).every((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? ""
        if (!text.includes("\u200B")) return true
        if (text !== "\u200B") return false

        const prev = node.previousSibling
        const next = node.nextSibling
        const prevIsBr = prev?.nodeType === Node.ELEMENT_NODE && (prev as HTMLElement).tagName === "BR"
        return !!prevIsBr && !next
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return false
      const el = node as HTMLElement
      if (el.dataset.type === "file") return true
      if (el.dataset.type === "agent") return true
      if (el.dataset.type === "atom") return true
      if (el.dataset.type === "terminal") return true
      return el.tagName === "BR"
    })

  const renderEditor = (parts: Prompt) => {
    clearEditor()
    for (const part of parts) {
      if (part.type === "text") {
        editorRef.appendChild(createTextFragment(part.content))
        continue
      }
      if (part.type === "file" || part.type === "agent" || part.type === "atom" || part.type === "terminal") {
        editorRef.appendChild(createPill(part))
      }
    }

    const last = editorRef.lastChild
    if (last?.nodeType === Node.ELEMENT_NODE && (last as HTMLElement).tagName === "BR") {
      editorRef.appendChild(document.createTextNode("\u200B"))
    }
  }

  // Auto-scroll active command into view when navigating with keyboard
  createEffect(() => {
    const activeId = slashActive()
    if (!activeId || !slashPopoverRef) return

    requestAnimationFrame(() => {
      if (!editable()) return
      const element = slashPopoverRef.querySelector(`[data-slash-id="${activeId}"]`)
      element?.scrollIntoView({ block: "nearest", behavior: "smooth" })
    })
  })

  const selectPopoverActive = () => {
    if (store.popover === "at") {
      const items = atFlat()
      if (items.length === 0) return
      const active = atActive()
      const item = items.find((entry) => atKey(entry) === active) ?? items[0]
      handleAtSelect(item)
      return
    }

    if (store.popover === "slash") {
      const items = slashFlat()
      if (items.length === 0) return
      const active = slashActive()
      const item = items.find((entry) => entry.id === active) ?? items[0]
      handleSlashSelect(item)
    }
  }

  createEffect(
    on(
      () => prompt.current(),
      (currentParts) => {
        const inputParts = currentParts.filter((part) => part.type !== "image")

        if (mirror.input) {
          mirror.input = false
          if (isNormalizedEditor()) return

          renderEditorWithCursor(inputParts)
          return
        }

        const domParts = parseFromDOM()
        if (isNormalizedEditor() && isPromptEqual(inputParts, domParts)) return

        renderEditorWithCursor(inputParts)
      },
    ),
  )

  const parseFromDOM = (): Prompt => {
    const parts: Prompt = []
    let position = 0
    let buffer = ""

    const flushText = () => {
      let content = buffer
      if (content.includes("\r")) content = content.replace(/\r\n?/g, "\n")
      if (content.includes("\u200B")) content = content.replace(/\u200B/g, "")
      buffer = ""
      if (!content) return
      parts.push({ type: "text", content, start: position, end: position + content.length })
      position += content.length
    }

    const pushFile = (file: HTMLElement) => {
      const content = file.textContent ?? ""
      parts.push({
        type: "file",
        path: file.dataset.path!,
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const pushAgent = (agent: HTMLElement) => {
      const content = agent.textContent ?? ""
      parts.push({
        type: "agent",
        name: agent.dataset.name!,
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const pushAtom = (atom: HTMLElement) => {
      const content = atom.textContent ?? ""
      parts.push({
        type: "atom",
        atomId: atom.dataset.atomId!,
        name: atom.dataset.name!,
        atomType: (atom.dataset.atomKind as AtomKind) ?? "fact",
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const pushTerminal = (terminal: HTMLElement) => {
      const content = terminal.textContent ?? ""
      parts.push({
        type: "terminal",
        ptyID: terminal.dataset.ptyId!,
        title: terminal.dataset.title!,
        terminalType: terminal.dataset.terminalType as "local" | "remote" | undefined,
        remoteLabel: terminal.dataset.remoteLabel,
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const visit = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        buffer += node.textContent ?? ""
        return
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return

      const el = node as HTMLElement
      if (el.dataset.type === "file") {
        flushText()
        pushFile(el)
        return
      }
      if (el.dataset.type === "agent") {
        flushText()
        pushAgent(el)
        return
      }
      if (el.dataset.type === "atom") {
        flushText()
        pushAtom(el)
        return
      }
      if (el.dataset.type === "terminal") {
        flushText()
        pushTerminal(el)
        return
      }
      if (el.tagName === "BR") {
        buffer += "\n"
        return
      }

      for (const child of Array.from(el.childNodes)) {
        visit(child)
      }
    }

    const children = Array.from(editorRef.childNodes)
    children.forEach((child, index) => {
      const isBlock = child.nodeType === Node.ELEMENT_NODE && ["DIV", "P"].includes((child as HTMLElement).tagName)
      visit(child)
      if (isBlock && index < children.length - 1) {
        buffer += "\n"
      }
    })

    flushText()

    if (parts.length === 0) parts.push(...DEFAULT_PROMPT)
    return parts
  }

  const handleInput = () => {
    if (!editable()) return
    const rawParts = parseFromDOM()
    const images = imageAttachments()
    const cursorPosition = getCursorPosition(editorRef)
    const rawText =
      rawParts.length === 1 && rawParts[0]?.type === "text"
        ? rawParts[0].content
        : rawParts.map((p) => ("content" in p ? p.content : "")).join("")
    const hasNonText = rawParts.some((part) => part.type !== "text")
    const shouldReset = !NON_EMPTY_TEXT.test(rawText) && !hasNonText && images.length === 0

    if (shouldReset) {
      closePopover()
      resetHistoryNavigation()
      if (prompt.dirty()) {
        mirror.input = true
        prompt.set(DEFAULT_PROMPT, 0)
      }
      queueScroll()
      return
    }

    const shellMode = store.mode === "shell"

    if (!shellMode) {
      const atMatch = rawText.substring(0, cursorPosition).match(/@(\S*)$/)
      const slashMatch = rawText.match(/^\/(\S*)$/)

      if (atMatch) {
        atOnInput(atMatch[1])
        setStore("popover", "at")
      } else if (slashMatch) {
        slashOnInput(slashMatch[1])
        setStore("popover", "slash")
      } else {
        closePopover()
      }
    } else {
      closePopover()
    }

    resetHistoryNavigation()

    mirror.input = true
    prompt.set([...rawParts, ...images], cursorPosition)
    queueScroll()
  }

  const addPart = (part: ContentPart) => {
    if (!editable()) return false
    if (part.type === "image") return false

    const selection = window.getSelection()
    if (!selection) return false

    if (selection.rangeCount === 0 || !editorRef.contains(selection.anchorNode)) {
      editorRef.focus()
      const cursor = prompt.cursor() ?? promptLength(prompt.current())
      setCursorPosition(editorRef, cursor)
    }

    if (selection.rangeCount === 0) return false
    const range = selection.getRangeAt(0)
    if (!editorRef.contains(range.startContainer) || !editorRef.contains(range.endContainer)) return false

    if (part.type === "file" || part.type === "agent" || part.type === "atom" || part.type === "terminal") {
      const cursorPosition = getCursorPosition(editorRef)
      const rawText = prompt
        .current()
        .map((p) => ("content" in p ? p.content : ""))
        .join("")
      const textBeforeCursor = rawText.substring(0, cursorPosition)
      const atMatch = textBeforeCursor.match(/@(\S*)$/)
      const pill = createPill(part)
      const gap = document.createTextNode(" ")

      if (atMatch) {
        const start = atMatch.index ?? cursorPosition - atMatch[0].length
        setRangeEdge(editorRef, range, "start", start)
        setRangeEdge(editorRef, range, "end", cursorPosition)
      }

      range.deleteContents()
      range.insertNode(gap)
      range.insertNode(pill)
      range.setStartAfter(gap)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }

    if (part.type === "text") {
      const fragment = createTextFragment(part.content)
      const last = fragment.lastChild
      range.deleteContents()
      range.insertNode(fragment)
      if (last) {
        if (last.nodeType === Node.TEXT_NODE) {
          const text = last.textContent ?? ""
          if (text === "\u200B") {
            range.setStart(last, 0)
          }
          if (text !== "\u200B") {
            range.setStart(last, text.length)
          }
        }
        if (last.nodeType !== Node.TEXT_NODE) {
          const isBreak = last.nodeType === Node.ELEMENT_NODE && (last as HTMLElement).tagName === "BR"
          const next = last.nextSibling
          const emptyText = next?.nodeType === Node.TEXT_NODE && (next.textContent ?? "") === ""
          if (isBreak && (!next || emptyText)) {
            const placeholder = next && emptyText ? next : document.createTextNode("\u200B")
            if (!next) last.parentNode?.insertBefore(placeholder, null)
            placeholder.textContent = "\u200B"
            range.setStart(placeholder, 0)
          } else {
            range.setStartAfter(last)
          }
        }
      }
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }

    handleInput()
    closePopover()
    return true
  }

  const addToHistory = (prompt: Prompt, mode: Mode) => {
    const currentHistory = mode === "normal" ? history : shellHistory
    const setCurrentHistory = mode === "normal" ? setHistory : setShellHistory
    const next = prependHistoryEntry(currentHistory.entries, prompt, mode === "normal" ? historyComments() : [])
    if (next === currentHistory.entries) return
    setCurrentHistory("entries", next)
  }

  const navigateHistory = (direction: "up" | "down") => {
    const result = navigatePromptHistory({
      direction,
      entries: store.mode === "normal" ? history.entries : shellHistory.entries,
      historyIndex: store.historyIndex,
      currentPrompt: prompt.current(),
      currentComments: historyComments(),
      savedPrompt: store.savedPrompt,
    })
    if (!result.handled) return false
    setStore("historyIndex", result.historyIndex)
    setStore("savedPrompt", result.savedPrompt)
    applyHistoryPrompt(result.entry, result.cursor)
    return true
  }

  const { addImageAttachment, removeImageAttachment, handlePaste } = createPromptAttachments({
    editor: () => editorRef,
    isFocused,
    isDialogActive: () => !!dialog.active,
    setDraggingType: (type) => setStore("draggingType", type),
    focusEditor: () => {
      if (!editable()) return
      editorRef.focus()
      setCursorPosition(editorRef, promptLength(prompt.current()))
    },
    addPart,
    readClipboardImage: platform.readClipboardImage,
  })

  const variants = createMemo(() => ["default", ...local.model.variant.list()])
  const accepting = createMemo(() => {
    const id = params.id
    if (!id) return permission.isAutoAcceptingDirectory(sdk.directory)
    return permission.isAutoAccepting(id, sdk.directory)
  })

  const { abort, handleSubmit } = createPromptSubmit({
    info,
    imageAttachments,
    commentCount,
    autoAccept: () => accepting(),
    mode: () => store.mode,
    remoteServerId: () => store.sshServerId,
    remoteTaskAvailable,
    agent: () => props.agent ?? selectedAgent()?.name,
    working,
    run: () => steering()?.runID,
    editor: () => editorRef,
    queueScroll,
    promptLength,
    addToHistory,
    resetHistoryNavigation: () => {
      resetHistoryNavigation(true)
    },
    setMode: (mode) => setStore("mode", mode),
    setPopover: (popover) => setStore("popover", popover),
    newSessionWorktree: () => props.newSessionWorktree,
    onNewSessionWorktreeReset: props.onNewSessionWorktreeReset,
    onSubmit: props.onSubmit,
  })

  const appending = () => steering() && store.mode === "normal" && (prompt.dirty() || commentCount() > 0)
  const stopping = () => working() && !appending()
  const action = () => language.t(appending() ? "prompt.action.append" : "prompt.action.send")

  const handleKeyDown = (event: KeyboardEvent) => {
    if (!editable()) return
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "u") {
      event.preventDefault()
      if (store.mode !== "normal") return
      pick()
      return
    }

    if (event.key === "Backspace") {
      const selection = window.getSelection()
      if (selection && selection.isCollapsed) {
        const node = selection.anchorNode
        const offset = selection.anchorOffset
        if (node && editorRef.contains(node) && node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent ?? ""
          if (/^\u200B+$/.test(text) && offset > 0) {
            const range = document.createRange()
            range.setStart(node, 0)
            range.collapse(true)
            selection.removeAllRanges()
            selection.addRange(range)
          }
        }
      }
    }

    if (event.key === "!" && store.mode === "normal") {
      const cursorPosition = getCursorPosition(editorRef)
      if (cursorPosition === 0) {
        setMode("shell")
        setStore("popover", null)
        event.preventDefault()
        return
      }
    }

    if (event.key === "Escape") {
      if (store.popover) {
        closePopover()
        event.preventDefault()
        event.stopPropagation()
        return
      }

      if (store.mode !== "normal") {
        setStore("mode", "normal")
        event.preventDefault()
        event.stopPropagation()
        return
      }

      if (working()) {
        abort()
        event.preventDefault()
        event.stopPropagation()
        return
      }

      if (escBlur()) {
        editorRef.blur()
        event.preventDefault()
        event.stopPropagation()
        return
      }
    }

    if (store.mode === "shell") {
      const { collapsed, cursorPosition, textLength } = getCaretState()
      if (event.key === "Backspace" && collapsed && cursorPosition === 0 && textLength === 0) {
        setStore("mode", "normal")
        event.preventDefault()
        return
      }
    }

    // Handle Shift+Enter BEFORE IME check - Shift+Enter is never used for IME input
    // and should always insert a newline regardless of composition state
    if (event.key === "Enter" && event.shiftKey) {
      addPart({ type: "text", content: "\n", start: 0, end: 0 })
      event.preventDefault()
      return
    }

    if (event.key === "Enter" && isImeComposing(event)) {
      return
    }

    const ctrl = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey

    if (store.popover) {
      if (event.key === "Tab") {
        selectPopoverActive()
        event.preventDefault()
        return
      }
      const nav = event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Enter"
      const ctrlNav = ctrl && (event.key === "n" || event.key === "p")
      if (nav || ctrlNav) {
        if (store.popover === "at") {
          atOnKeyDown(event)
          event.preventDefault()
          return
        }
        if (store.popover === "slash") {
          slashOnKeyDown(event)
        }
        event.preventDefault()
        return
      }
    }

    if (ctrl && event.code === "KeyG") {
      if (store.popover) {
        closePopover()
        event.preventDefault()
        return
      }
      if (working()) {
        abort()
        event.preventDefault()
      }
      return
    }

    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const { collapsed } = getCaretState()
      if (!collapsed) return

      const cursorPosition = getCursorPosition(editorRef)
      const textContent = prompt
        .current()
        .map((part) => ("content" in part ? part.content : ""))
        .join("")
      const direction = event.key === "ArrowUp" ? "up" : "down"
      if (!canNavigateHistoryAtCursor(direction, textContent, cursorPosition, store.historyIndex >= 0)) return
      if (navigateHistory(direction)) {
        event.preventDefault()
      }
      return
    }

    // Note: Shift+Enter is handled earlier, before IME check
    if (event.key === "Enter" && !event.shiftKey) {
      handleSubmit(event, ctrl && steering() ? "urgent" : "normal")
    }
  }

  return (
    <div
      classList={{
        "relative size-full _max-h-[320px] flex flex-col gap-0": true,
        "compact": !!props.compact,
      }}
    >
      <PromptPopover
        popover={store.popover}
        setSlashPopoverRef={(el) => (slashPopoverRef = el)}
        atFlat={atFlat()}
        atActive={atActive() ?? undefined}
        atKey={atKey}
        setAtActive={setAtActive}
        onAtSelect={handleAtSelect}
        slashFlat={slashFlat()}
        slashActive={slashActive() ?? undefined}
        setSlashActive={setSlashActive}
        onSlashSelect={handleSlashSelect}
        commandKeybind={command.keybind}
        t={(key) => language.t(key as Parameters<typeof language.t>[0])}
      />
      <DockShellForm
        onSubmit={(event) => handleSubmit(event)}
        classList={{
          "group/prompt-input": true,
          "focus-within:shadow-xs-border": true,
          "border-icon-info-active border-dashed": store.draggingType !== null,
          "rounded-[14px]": !!props.compact,
          [props.class ?? ""]: !!props.class,
        }}
      >
        <PromptDragOverlay
          type={store.draggingType}
          label={language.t(store.draggingType === "@mention" ? "prompt.dropzone.file.label" : "prompt.dropzone.label")}
        />
        <PromptContextItems
          items={contextItems()}
          active={(item) => {
            const active = comments.active()
            return !!item.commentID && item.commentID === active?.id && item.path === active?.file
          }}
          openComment={openComment}
          remove={(item) => {
            if (item.commentID) comments.remove(item.path, item.commentID)
            prompt.context.remove(item.key)
          }}
          t={(key) => language.t(key as Parameters<typeof language.t>[0])}
        />
        <PromptImageAttachments
          attachments={imageAttachments()}
          onOpen={(attachment) =>
            dialog.show(() => <ImagePreview src={attachment.dataUrl} alt={attachment.filename} />)
          }
          onRemove={removeImageAttachment}
          removeLabel={language.t("prompt.attachment.remove")}
        />
        <div
          class="relative"
          onMouseDown={(e) => {
            if (!editable()) return
            const target = e.target
            if (!(target instanceof HTMLElement)) return
            if (
              target.closest(
                '[data-action="prompt-attach"], [data-action="prompt-submit"], [data-action="prompt-stop"], [data-action="prompt-urgent"], [data-action="prompt-permissions"], [data-action="prompt-ssh-server"]',
              )
            ) {
              return
            }
            editorRef?.focus()
          }}
        >
          <div
            classList={{
              "relative overflow-y-auto no-scrollbar": true,
              "max-h-[240px]": !props.compact,
              "max-h-[160px]": !!props.compact,
            }}
            ref={(el) => (scrollRef = el)}
          >
            <div
              data-component="prompt-input"
              ref={(el) => {
                editorRef = el
                props.ref?.(el)
              }}
              role="textbox"
              aria-multiline="true"
              aria-label={placeholder()}
              contenteditable="true"
              autocapitalize={store.mode === "normal" ? "sentences" : "off"}
              autocorrect={store.mode === "normal" ? "on" : "off"}
              spellcheck={store.mode === "normal"}
              onInput={handleInput}
              onPaste={handlePaste}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onBlur={handleBlur}
              onKeyDown={handleKeyDown}
              classList={{
                "select-text": true,
                "w-full text-14-regular text-text-strong focus:outline-none whitespace-pre-wrap": true,
                "pl-3 pr-2 pt-2 pb-11": !props.compact,
                "pl-3.5 pr-2.5 pt-3 pb-11 min-h-[92px]": !!props.compact,
                "[&_[data-type=file]]:text-syntax-property": true,
                "[&_[data-type=agent]]:text-syntax-type": true,
                "font-mono!": store.mode !== "normal",
              }}
            />
            <Show when={!prompt.dirty()}>
              <div
                classList={{
                  "absolute top-0 inset-x-0 text-14-regular text-text-weak pointer-events-none whitespace-nowrap truncate": true,
                  "pl-3 pr-2 pt-2 pb-11": !props.compact,
                  "pl-3.5 pr-2.5 pt-3 pb-11": !!props.compact,
                  "font-mono!": store.mode !== "normal",
                }}
              >
                {placeholder()}
              </div>
            </Show>
          </div>

          <div class="pointer-events-none absolute bottom-2 right-2 flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept={ACCEPTED_FILE_TYPES.join(",")}
              class="hidden"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0]
                if (file) addImageAttachment(file)
                e.currentTarget.value = ""
              }}
            />

            <div
              aria-hidden={store.mode !== "normal"}
              class="flex items-center gap-1"
              style={{
                "pointer-events": buttonsSpring() > 0.5 ? "auto" : "none",
              }}
            >
              <TooltipKeybind
                placement="top"
                title={language.t("prompt.action.attachFile")}
                keybind={command.keybind("file.attach")}
              >
                <Button
                  data-action="prompt-attach"
                  type="button"
                  variant="ghost"
                  class={props.compact ? "size-[34px] p-0" : "size-8 p-0"}
                  style={{
                    opacity: buttonsSpring(),
                    transform: `scale(${0.95 + buttonsSpring() * 0.05})`,
                    filter: `blur(${(1 - buttonsSpring()) * 2}px)`,
                  }}
                  onClick={pick}
                  disabled={store.mode !== "normal"}
                  tabIndex={store.mode === "normal" ? undefined : -1}
                  aria-label={language.t("prompt.action.attachFile")}
                >
                  <Icon name="plus" class="size-4.5" />
                </Button>
              </TooltipKeybind>

              <Show when={appending()}>
                <TooltipKeybind placement="top" title={language.t("prompt.action.stop")} keybind={language.t("common.key.esc")}>
                  <IconButton
                    data-action="prompt-stop"
                    type="button"
                    icon="stop"
                    variant="ghost"
                    class="size-8"
                    aria-label={language.t("prompt.action.stop")}
                    onClick={() => void abort()}
                  />
                </TooltipKeybind>
                <TooltipKeybind placement="top" title={language.t("prompt.action.urgent")} keybind="Ctrl+Enter">
                  <IconButton
                    data-action="prompt-urgent"
                    type="button"
                    icon="chevron-double-right"
                    variant="ghost"
                    class="size-8"
                    aria-label={language.t("prompt.action.urgent")}
                    onClick={(event) => void handleSubmit(event, "urgent")}
                  />
                </TooltipKeybind>
              </Show>
              <Tooltip
                placement="top"
                inactive={!prompt.dirty() && !working()}
                value={
                  <Switch>
                    <Match when={stopping()}>
                      <div class="flex items-center gap-2">
                        <span>{language.t("prompt.action.stop")}</span>
                        <span class="text-icon-base text-12-medium text-[10px]!">{language.t("common.key.esc")}</span>
                      </div>
                    </Match>
                    <Match when={true}>
                      <div class="flex items-center gap-2">
                        <span>{action()}</span>
                        <Icon name="enter" size="small" class="text-icon-base" />
                      </div>
                    </Match>
                  </Switch>
                }
              >
                <IconButton
                  data-action="prompt-submit"
                  type={stopping() && steering() ? "button" : "submit"}
                  onClick={() => {
                    if (stopping() && steering()) void abort()
                  }}
                  disabled={store.mode !== "normal" || (!prompt.dirty() && !working() && commentCount() === 0)}
                  tabIndex={store.mode === "normal" ? undefined : -1}
                  icon={stopping() ? "stop" : "arrow-up"}
                  variant="primary"
                  class={props.compact ? "size-[34px]" : "size-8"}
                  style={{
                    opacity: buttonsSpring(),
                    transform: `scale(${0.95 + buttonsSpring() * 0.05})`,
                    filter: `blur(${(1 - buttonsSpring()) * 2}px)`,
                  }}
                  aria-label={stopping() ? language.t("prompt.action.stop") : action()}
                />
              </Tooltip>
            </div>
          </div>

          <div class="pointer-events-none absolute bottom-2 left-2">
            <div class="pointer-events-auto">
              <TooltipKeybind
                placement="top"
                gutter={8}
                title={language.t(
                  accepting() ? "command.permissions.autoaccept.disable" : "command.permissions.autoaccept.enable",
                )}
                keybind={command.keybind("permissions.autoaccept")}
              >
                <Button
                  data-action="prompt-permissions"
                  variant="ghost"
                  onClick={() => {
                    if (!params.id) {
                      permission.toggleAutoAcceptDirectory(sdk.directory)
                      return
                    }
                    permission.toggleAutoAccept(params.id, sdk.directory)
                  }}
                  classList={{
                    "size-6 flex items-center justify-center": true,
                    "text-text-base": !accepting(),
                    "hover:bg-surface-success-base": accepting(),
                  }}
                  aria-label={
                    accepting()
                      ? language.t("command.permissions.autoaccept.disable")
                      : language.t("command.permissions.autoaccept.enable")
                  }
                  aria-pressed={accepting()}
                >
                  <Icon
                    name="chevron-double-right"
                    size="small"
                    classList={{ "text-icon-success-base": accepting() }}
                  />
                </Button>
              </TooltipKeybind>
            </div>
          </div>
        </div>
      </DockShellForm>
      <Show when={store.mode === "normal" || store.mode === "shell" || store.mode === "ssh" || store.mode === "remote-task"}>
        <DockTray attach="top">
          <div
            classList={{
              "flex items-center min-w-0": true,
              "px-1.75 pt-5.5 pb-2 gap-2": !props.compact,
              "px-2 pt-5 pb-2 gap-1.5": !!props.compact,
            }}
          >
            <div class="flex items-center gap-1.5 min-w-0 flex-1 relative overflow-hidden">
              <div
                class="h-7 flex items-center gap-1.5 max-w-[360px] min-w-0 absolute inset-y-0 left-0 overflow-hidden"
                style={{
                  padding: "0 4px 0 8px",
                  opacity: 1 - buttonsSpring(),
                  transform: `scale(${0.95 + (1 - buttonsSpring()) * 0.05})`,
                  filter: `blur(${buttonsSpring() * 2}px)`,
                  "pointer-events": buttonsSpring() < 0.5 ? "auto" : "none",
                }}
              >
                <span class="truncate text-13-medium text-text-strong">
                  {language.t(
                    store.mode === "ssh"
                      ? "prompt.mode.ssh"
                      : store.mode === "remote-task"
                        ? "prompt.mode.remoteTask"
                        : "prompt.mode.shell",
                  )}
                </span>
                <Show when={store.mode === "ssh"}>
                  <div data-action="prompt-ssh-server" class="min-w-0 max-w-[260px]">
                    <Select
                      size="normal"
                      options={sshServerOptions()}
                      current={store.sshServerId ?? ""}
                      label={(id) => {
                        const row = sshServers().find((item) => item.id === id)
                        return row ? serverLabel(row) : language.t("prompt.ssh.noServers")
                      }}
                      onSelect={(id) => id && setStore("sshServerId", id)}
                      class="max-w-[260px]"
                      valueClass="truncate text-13-regular"
                      triggerStyle={{ height: "28px" }}
                      variant="ghost"
                    />
                  </div>
                </Show>
                <div class="size-4 shrink-0" />
              </div>
              <div class="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
                <TooltipKeybind
                  placement="top"
                  gutter={4}
                  title={language.t("command.agent.cycle")}
                  keybind={command.keybind("agent.cycle")}
                >
                  <Show
                    when={props.agent}
                    fallback={
                      <Select
                        size="normal"
                        options={agentNames()}
                        current={selectedAgent()?.name ?? ""}
                        onSelect={selectAgent}
                        class={props.compact ? "capitalize min-w-0 max-w-[96px]" : "capitalize min-w-0 max-w-[160px]"}
                        valueClass="truncate text-13-regular"
                        triggerStyle={{
                          height: "28px",
                          opacity: buttonsSpring(),
                          transform: `scale(${0.95 + buttonsSpring() * 0.05})`,
                          filter: `blur(${(1 - buttonsSpring()) * 2}px)`,
                          "pointer-events": buttonsSpring() > 0.5 ? "auto" : "none",
                        }}
                        variant="ghost"
                      />
                    }
                  >
                    {(agent) => (
                      <div class="h-7 px-2 flex items-center text-13-regular text-text-strong capitalize">
                        {agent()}
                      </div>
                    )}
                  </Show>
                </TooltipKeybind>
                <Show
                  when={providers.paid().length > 0}
                  fallback={
                    <TooltipKeybind
                      placement="top"
                      gutter={4}
                      title={language.t("command.model.choose")}
                      keybind={command.keybind("model.choose")}
                    >
                      <Button
                        as="div"
                        variant="ghost"
                        size="normal"
                        class={
                          props.compact
                            ? "min-w-0 max-w-[150px] text-13-regular group"
                            : "min-w-0 max-w-[320px] text-13-regular group"
                        }
                        style={{
                          height: "28px",
                          opacity: buttonsSpring(),
                          transform: `scale(${0.95 + buttonsSpring() * 0.05})`,
                          filter: `blur(${(1 - buttonsSpring()) * 2}px)`,
                          "pointer-events": buttonsSpring() > 0.5 ? "auto" : "none",
                        }}
                        onClick={() => dialog.show(() => <DialogSelectModelUnpaid />)}
                      >
                        <Show when={local.model.current()?.provider?.id}>
                          <ProviderIcon
                            id={local.model.current()!.provider.id}
                            class="size-4 shrink-0 opacity-40 group-hover:opacity-100 transition-opacity duration-150"
                            style={{ "will-change": "opacity", transform: "translateZ(0)" }}
                          />
                        </Show>
                        <span class="truncate">
                          {local.model.current()?.name ?? language.t("dialog.model.select.title")}
                        </span>
                        <Icon name="chevron-down" size="small" class="shrink-0" />
                      </Button>
                    </TooltipKeybind>
                  }
                >
                  <TooltipKeybind
                    placement="top"
                    gutter={4}
                    title={language.t("command.model.choose")}
                    keybind={command.keybind("model.choose")}
                  >
                    <ModelSelectorPopover
                      triggerAs={Button}
                      triggerProps={{
                        variant: "ghost",
                        size: "normal",
                        style: {
                          height: "28px",
                          opacity: buttonsSpring(),
                          transform: `scale(${0.95 + buttonsSpring() * 0.05})`,
                          filter: `blur(${(1 - buttonsSpring()) * 2}px)`,
                          "pointer-events": buttonsSpring() > 0.5 ? "auto" : "none",
                        },
                        class: props.compact
                          ? "min-w-0 max-w-[150px] text-13-regular group"
                          : "min-w-0 max-w-[320px] text-13-regular group",
                      }}
                    >
                      <Show when={local.model.current()?.provider?.id}>
                        <ProviderIcon
                          id={local.model.current()!.provider.id}
                          class="size-4 shrink-0 opacity-40 group-hover:opacity-100 transition-opacity duration-150"
                          style={{ "will-change": "opacity", transform: "translateZ(0)" }}
                        />
                      </Show>
                      <span class="truncate">
                        {local.model.current()?.name ?? language.t("dialog.model.select.title")}
                      </span>
                      <Icon name="chevron-down" size="small" class="shrink-0" />
                    </ModelSelectorPopover>
                  </TooltipKeybind>
                </Show>
                <Show when={!props.compact}>
                  <TooltipKeybind
                    placement="top"
                    gutter={4}
                    title={language.t("command.model.variant.cycle")}
                    keybind={command.keybind("model.variant.cycle")}
                  >
                    <Select
                      size="normal"
                      options={variants()}
                      current={local.model.variant.current() ?? "default"}
                      label={(x) => (x === "default" ? language.t("common.default") : x)}
                      onSelect={(x) => local.model.variant.set(x === "default" ? undefined : x)}
                      class="capitalize min-w-0 max-w-[160px]"
                      valueClass="truncate text-13-regular"
                      triggerStyle={{
                        height: "28px",
                        opacity: buttonsSpring(),
                        transform: `scale(${0.95 + buttonsSpring() * 0.05})`,
                        filter: `blur(${(1 - buttonsSpring()) * 2}px)`,
                        "pointer-events": buttonsSpring() > 0.5 ? "auto" : "none",
                      }}
                      variant="ghost"
                    />
                  </TooltipKeybind>
                </Show>
                <Show when={!props.compact && local.model.fast.available()}>
                  <TooltipKeybind
                    placement="top"
                    gutter={4}
                    title={language.t("command.model.fast.toggle")}
                    keybind={command.keybind("model.fast.toggle")}
                  >
                    <Toggle
                      class="h-7"
                      checked={local.model.fast.enabled()}
                      onChange={() => local.model.fast.toggle()}
                      style={{
                        opacity: buttonsSpring(),
                        transform: `scale(${0.95 + buttonsSpring() * 0.05})`,
                        filter: `blur(${(1 - buttonsSpring()) * 2}px)`,
                        "pointer-events": buttonsSpring() > 0.5 ? "auto" : "none",
                      }}
                    >
                      {language.t("prompt.model.fast")}
                    </Toggle>
                  </TooltipKeybind>
                </Show>
              </div>
            </div>
            <div class="shrink-0 flex items-center gap-1">
              {props.actions}
              <RadioGroup
                options={(remoteTaskAvailable() ? ["shell", "ssh", "remote-task", "normal"] : ["shell", "ssh", "normal"]) as Mode[]}
                current={store.mode}
                value={(mode) => mode}
                label={(mode) => (
                  <TooltipKeybind
                    placement="top"
                    gutter={4}
                    openDelay={2000}
                    title={language.t(
                      mode === "shell"
                        ? "prompt.mode.shell"
                        : mode === "ssh"
                          ? "prompt.mode.ssh"
                          : mode === "remote-task"
                            ? "prompt.mode.remoteTask"
                            : "prompt.mode.normal",
                    )}
                    keybind={command.keybind(
                      mode === "shell"
                        ? "prompt.mode.shell"
                        : mode === "ssh"
                          ? "prompt.mode.ssh"
                          : mode === "remote-task"
                            ? "prompt.mode.remoteTask"
                            : "prompt.mode.normal",
                    )}
                    class="size-full flex items-center justify-center"
                  >
                    <Icon
                      name={mode === "normal" ? "prompt" : mode === "ssh" ? "server" : mode === "remote-task" ? "task" : "console"}
                      class="size-[18px]"
                      classList={{
                        "text-icon-strong-base": store.mode === mode,
                        "text-icon-weak": store.mode !== mode,
                      }}
                    />
                  </TooltipKeybind>
                )}
                onSelect={(mode) => mode && setMode(mode)}
                fill
                pad="none"
                class={
                  props.compact
                    ? remoteTaskAvailable()
                      ? "w-[112px]"
                      : "w-[84px]"
                    : remoteTaskAvailable()
                      ? "w-[136px]"
                      : "w-[102px]"
                }
              />
            </div>
          </div>
        </DockTray>
      </Show>
    </div>
  )
}
