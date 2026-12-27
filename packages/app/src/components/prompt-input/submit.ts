import type { Message } from "@opencode-ai/sdk/v2/client"
import { showToast } from "@opencode-ai/ui/toast"
import { base64Encode } from "@opencode-ai/util/encode"
import { useNavigate } from "@solidjs/router"
import { useSessionID } from "@/context/session-id"
import { useSessionActive, useSessionView } from "@/context/session-view"
import type { Accessor } from "solid-js"
import { unwrap } from "solid-js/store"
import { useComments } from "@/context/comments"
import { useGlobalSync } from "@/context/global-sync"
import * as Outbox from "@/context/global-sync/outbox"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useLocal } from "@/context/local"
import { usePermission } from "@/context/permission"
import { type ImageAttachmentPart, type Prompt, usePrompt } from "@/context/prompt"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { Identifier } from "@/utils/id"
import { Worktree as WorktreeState } from "@/utils/worktree"
import { buildRequestParts } from "./build-request-parts"
import { setCursorPosition } from "./editor-dom"
import { formatServerError } from "@/utils/server-errors"

type PendingPrompt = {
  abort: AbortController
  cleanup: VoidFunction
}

const pending = new Map<string, PendingPrompt>()

type PromptSubmitInput = {
  info: Accessor<{ id: string } | undefined>
  imageAttachments: Accessor<ImageAttachmentPart[]>
  commentCount: Accessor<number>
  autoAccept: Accessor<boolean>
  mode: Accessor<"normal" | "shell" | "ssh" | "remote-task">
  remoteServerId?: Accessor<string | undefined>
  remoteTaskAvailable?: Accessor<boolean>
  agent?: Accessor<string | undefined>
  working: Accessor<boolean>
  run?: Accessor<string | undefined>
  editor: () => HTMLDivElement | undefined
  queueScroll: () => void
  promptLength: (prompt: Prompt) => number
  addToHistory: (prompt: Prompt, mode: "normal" | "shell" | "ssh" | "remote-task") => void
  resetHistoryNavigation: () => void
  setMode: (mode: "normal" | "shell" | "ssh" | "remote-task") => void
  setPopover: (popover: "at" | "slash" | null) => void
  newSessionWorktree?: Accessor<string | undefined>
  onNewSessionWorktreeReset?: () => void
  onSubmit?: () => void
}

export function createPromptSubmit(input: PromptSubmitInput) {
  const navigate = useNavigate()
  const sdk = useSDK()
  const sync = useSync()
  const globalSync = useGlobalSync()
  const local = useLocal()
  const permission = usePermission()
  const prompt = usePrompt()
  const comments = useComments()
  const layout = useLayout()
  const language = useLanguage()
  const params = useSessionID()
  const active = useSessionActive()
  const view = useSessionView()

  const errorMessage = (err: unknown) => {
    if (err && typeof err === "object" && "data" in err) {
      const data = (err as { data?: { message?: string } }).data
      if (data?.message) return data.message
    }
    if (err instanceof Error) return err.message
    return language.t("common.requestFailed")
  }

  const abort = async () => {
    const sessionID = params.id
    if (!sessionID) return Promise.resolve()

    globalSync.todo.set(sessionID, [])
    const [, setStore] = globalSync.child(sdk.directory)
    setStore("todo", sessionID, [])

    const queued = pending.get(sessionID)
    if (queued) {
      queued.abort.abort()
      queued.cleanup()
      pending.delete(sessionID)
      return Promise.resolve()
    }
    return sdk.client.session
      .abort({
        sessionID,
      })
      .catch(() => {})
  }

  const handleSubmit = async (event: Event, priority: "normal" | "urgent" = "normal") => {
    event.preventDefault()

    const draft = prompt.capture()
    const annotations = comments.capture()
    const notes = structuredClone(unwrap(annotations.all()))
    const currentPrompt = structuredClone(unwrap(draft.current()))
    const text = currentPrompt.map((part) => ("content" in part ? part.content : "")).join("")
    const images = structuredClone(unwrap(input.imageAttachments()))
    const context = structuredClone(unwrap(draft.context.items()))
    const commentItems = context.filter((item) => item.type === "file" && !!item.comment?.trim())
    const mode = input.mode()
    const runID = mode === "normal" && params.id ? input.run?.() : undefined

    if (text.trim().length === 0 && images.length === 0 && input.commentCount() === 0) {
      if (!runID && input.working()) abort()
      return
    }

    const currentModel = local.model.current()
    const currentAgent = local.agent.current()
    const remoteServerId = input.remoteServerId?.()
    if (!currentModel || !currentAgent) {
      showToast({
        title: language.t("prompt.toast.modelAgentRequired.title"),
        description: language.t("prompt.toast.modelAgentRequired.description"),
      })
      return
    }
    if (mode === "ssh" && !remoteServerId) {
      showToast({
        title: language.t("prompt.toast.sshServerRequired.title"),
        description: language.t("prompt.toast.sshServerRequired.description"),
      })
      return
    }
    if (mode === "remote-task" && !input.remoteTaskAvailable?.()) {
      showToast({
        title: language.t("prompt.toast.remoteTaskUnavailable.title"),
        description: language.t("prompt.toast.remoteTaskUnavailable.description"),
      })
      return
    }

    input.addToHistory(currentPrompt, mode)
    input.resetHistoryNavigation()

    const projectDirectory = sdk.directory
    const isNewSession = !params.id
    const shouldAutoAccept = isNewSession && input.autoAccept()
    const worktreeSelection = input.newSessionWorktree?.() || "main"
    const model = {
      modelID: currentModel.id,
      providerID: currentModel.provider.id,
    }
    const agent = input.agent?.() ?? currentAgent.name
    const variant = local.model.variant.current()
    const serviceTier = local.model.fast.available()
      ? local.model.fast.enabled()
        ? ("priority" as const)
        : ("default" as const)
      : undefined
    const customCommand = text.startsWith("/") && sync.data.command.some((c) => c.name === text.split(" ")[0].slice(1))

    let sessionDirectory = projectDirectory
    let client = sdk.client
    let session = input.info()
    let href: string | undefined

    if (isNewSession) {
      if (worktreeSelection === "create") {
        const createdWorktree = await client.worktree
          .create({ directory: projectDirectory })
          .then((x) => x.data)
          .catch((err) => {
            showToast({
              title: language.t("prompt.toast.worktreeCreateFailed.title"),
              description: errorMessage(err),
            })
            return undefined
          })

        if (!createdWorktree?.directory) {
          showToast({
            title: language.t("prompt.toast.worktreeCreateFailed.title"),
            description: language.t("common.requestFailed"),
          })
          return
        }
        WorktreeState.pending(createdWorktree.directory)
        sessionDirectory = createdWorktree.directory
      }

      if (worktreeSelection !== "main" && worktreeSelection !== "create") {
        sessionDirectory = worktreeSelection
      }

      if (sessionDirectory !== projectDirectory) {
        client = sdk.createClient({
          directory: sessionDirectory,
          throwOnError: true,
        })
        globalSync.child(sessionDirectory)
      }

      if (active() && prompt.capture() === draft) input.onNewSessionWorktreeReset?.()
    }

    if (!session && isNewSession) {
      session = await client.session
        .create()
        .then((x) => x.data ?? undefined)
        .catch((err) => {
          showToast({
            title: language.t("prompt.toast.sessionCreateFailed.title"),
            description: errorMessage(err),
          })
          return undefined
        })
      if (session) {
        if (shouldAutoAccept) permission.enableAutoAccept(session.id, sessionDirectory)
        href = `/${base64Encode(sessionDirectory)}/session/${session.id}`
      }
    }
    if (!session) {
      showToast({
        title: language.t("prompt.toast.promptSendFailed.title"),
        description: language.t("prompt.toast.promptSendFailed.description"),
      })
      return
    }

    const clearInput = () => {
      const current = prompt.capture() === draft
      draft.reset()
      annotations.clear()
      if (current) {
        input.setMode("normal")
        input.setPopover(null)
        if (active()) input.onSubmit?.()
      }
      if (!href) return
      if (!view && active() && current) layout.handoff.setTabs(base64Encode(sessionDirectory), session.id)
      // Promotion replaces this tab even when it is no longer the active view.
      if (view) view.promote(href)
      else if (active() && current) navigate(href)
    }

    const restoreInput = () => {
      const target = prompt.capture(session.id, base64Encode(sessionDirectory))
      target.set(currentPrompt, input.promptLength(currentPrompt))
      context.forEach((item) => target.context.add(item))
      comments.capture(session.id, base64Encode(sessionDirectory)).replace(notes)
      if (prompt.capture() !== target) return
      input.setMode(mode)
      input.setPopover(null)
      requestAnimationFrame(() => {
        if (!active() || prompt.capture() !== target) return
        const editor = input.editor()
        if (!editor?.isConnected) return
        editor.focus()
        setCursorPosition(editor, input.promptLength(currentPrompt))
        input.queueScroll()
      })
    }

    if (mode === "shell" || mode === "ssh") {
      clearInput()
      client.session
        .shell({
          sessionID: session.id,
          agent,
          model,
          command: text,
          ...(mode === "ssh" ? { remoteServerId } : {}),
        })
        .catch((err) => {
          showToast({
            title: language.t("prompt.toast.shellSendFailed.title"),
            description: errorMessage(err),
          })
          restoreInput()
        })
      return
    }

    if (mode === "remote-task") {
      clearInput()
      client.session
        .remoteTask({
          sessionID: session.id,
          agent,
          model,
          command: text,
        })
        .catch((err) => {
          showToast({
            title: language.t("prompt.toast.remoteTaskSendFailed.title"),
            description: errorMessage(err),
          })
          restoreInput()
        })
      return
    }

    if (text.startsWith("/")) {
      const [cmdName, ...args] = text.split(" ")
      const commandName = cmdName.slice(1)
      if (customCommand) {
        clearInput()
        const request = {
          sessionID: session.id,
          command: commandName,
          arguments: args.join(" "),
          agent,
          model: `${model.providerID}/${model.modelID}`,
          variant,
          ...(serviceTier ? { serviceTier } : {}),
          parts: images.map((attachment) => ({
            id: Identifier.ascending("part"),
            type: "file" as const,
            mime: attachment.mime,
            url: attachment.dataUrl,
            filename: attachment.filename,
          })),
        }
        client.session.command(request).catch((err) => {
          showToast({
            title: language.t("prompt.toast.commandSendFailed.title"),
            description: formatServerError(err, language.t, language.t("common.requestFailed")),
          })
          restoreInput()
        })
        return
      }
    }

    const messageID = Identifier.ascending("message")
    const { requestParts, optimisticParts } = buildRequestParts({
      prompt: currentPrompt,
      context,
      images,
      text,
      sessionID: session.id,
      messageID,
      sessionDirectory,
    })

    commentItems.forEach((item) => draft.context.remove(item.key))
    const optimisticMessage: Message = {
      id: messageID,
      sessionID: session.id,
      role: "user",
      time: { created: Date.now() },
      agent,
      model,
      variant,
      ...(serviceTier ? { serviceTier } : {}),
    }

    if (runID) {
      const history = sync.data.message[session.id]?.filter((msg) => msg.role === "user") ?? []
      const sent = Outbox.send(client, sync.set, {
        message: optimisticMessage,
        parts: optimisticParts,
        request: requestParts,
        runID,
        priority,
        after: Outbox.timeline(history, sync.data.outbox[session.id]).keys.at(-1),
      })
      clearInput()
      return sent
    }

    const addOptimisticMessage = () =>
      sync.session.optimistic.add({
        directory: sessionDirectory,
        sessionID: session.id,
        message: optimisticMessage,
        parts: optimisticParts,
      })

    const removeOptimisticMessage = () =>
      sync.session.optimistic.remove({
        directory: sessionDirectory,
        sessionID: session.id,
        messageID,
      })

    clearInput()
    addOptimisticMessage()

    const waitForWorktree = async () => {
      const worktree = WorktreeState.get(sessionDirectory)
      if (!worktree || worktree.status !== "pending") return true

      if (sessionDirectory === projectDirectory) {
        sync.set("session_status", session.id, { type: "busy" })
      }

      const controller = new AbortController()
      const cleanup = () => {
        if (sessionDirectory === projectDirectory) {
          sync.set("session_status", session.id, { type: "idle" })
        }
        removeOptimisticMessage()
        restoreInput()
      }

      pending.set(session.id, { abort: controller, cleanup })

      const abortWait = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        if (controller.signal.aborted) {
          resolve({ status: "failed", message: "aborted" })
          return
        }
        controller.signal.addEventListener(
          "abort",
          () => {
            resolve({ status: "failed", message: "aborted" })
          },
          { once: true },
        )
      })

      const timeoutMs = 5 * 60 * 1000
      const timer = { id: undefined as number | undefined }
      const timeout = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        timer.id = window.setTimeout(() => {
          resolve({
            status: "failed",
            message: language.t("workspace.error.stillPreparing"),
          })
        }, timeoutMs)
      })

      const result = await Promise.race([WorktreeState.wait(sessionDirectory), abortWait, timeout]).finally(() => {
        if (timer.id === undefined) return
        clearTimeout(timer.id)
      })
      pending.delete(session.id)
      if (controller.signal.aborted) return false
      if (result.status === "failed") throw new Error(result.message)
      return true
    }

    const send = async () => {
      const ok = await waitForWorktree()
      if (!ok) return
      const request = {
        sessionID: session.id,
        agent,
        model,
        messageID,
        parts: requestParts,
        variant,
        ...(serviceTier ? { serviceTier } : {}),
      }
      await client.session.promptAsync(request)
    }

    void send().catch((err) => {
      pending.delete(session.id)
      if (sessionDirectory === projectDirectory) {
        sync.set("session_status", session.id, { type: "idle" })
      }
      showToast({
        title: language.t("prompt.toast.promptSendFailed.title"),
        description: errorMessage(err),
      })
      removeOptimisticMessage()
      restoreInput()
    })
  }

  return {
    abort,
    handleSubmit,
  }
}
