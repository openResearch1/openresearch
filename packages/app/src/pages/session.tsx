import type { Project, UserMessage } from "@opencode-ai/sdk/v2"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { onCleanup, Show, Match, Suspense, Switch, createMemo, createEffect, on, untrack } from "solid-js"
import { createMediaQuery } from "@solid-primitives/media"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { useLocal } from "@/context/local"
import { selectionFromLines, useFile, type FileSelection, type SelectedLineRange } from "@/context/file"
import { createStore } from "solid-js/store"
import { ResizeHandle } from "@opencode-ai/ui/resize-handle"
import { Select } from "@opencode-ai/ui/select"
import { Button } from "@opencode-ai/ui/button"
import { showToast } from "@opencode-ai/ui/toast"
import { base64Encode, checksum } from "@opencode-ai/util/encode"
import { useNavigate, useParams, useSearchParams } from "@solidjs/router"
import { NewSessionView, ResearchSessionView, SessionHeader, type ResearchSessionKind } from "@/components/session"
import { useComments } from "@/context/comments"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePrompt } from "@/context/prompt"
import { useSDK } from "@/context/sdk"
import { useSessionActive, useSessionScope } from "@/context/session-view"
import { useSync } from "@/context/sync"
import { createSessionComposerState, SessionComposerRegion } from "@/pages/session/composer"
import { useCollabActivity } from "@/pages/session/composer/session-collab-activity"
import { createOpenReviewFile, createSizing } from "@/pages/session/helpers"
import { MessageTimeline } from "@/pages/session/message-timeline"
import { type DiffStyle, SessionReviewTab, type SessionReviewTabProps } from "@/pages/session/review-tab"
import { latest, resetSessionModel, syncSessionModel } from "@/pages/session/session-model-helpers"
import { createScrollSpy } from "@/pages/session/scroll-spy"
import { SessionMobileTabs } from "@/pages/session/session-mobile-tabs"
import { SessionSidePanel } from "@/pages/session/session-side-panel"
import { TerminalPanel } from "@/pages/session/terminal-panel"
import { createSessionHistoryWindow, emptyUserMessages } from "@/pages/session/history-window"
import { useSessionCommands } from "@/pages/session/use-session-commands"
import { createSessionScroll, useSessionHashScroll } from "@/pages/session/use-session-hash-scroll"
import { useSessionResearch } from "@/pages/session/session-research"
import { same } from "@/utils/same"
import * as MessageOrder from "@/utils/message"
import { formatServerError } from "@/utils/server-errors"
import { Icon } from "@opencode-ai/ui/icon"

const sessionFreshness = 15_000

export default function Page(props: { remote?: boolean; backHref?: string } = {}) {
  const globalSync = useGlobalSync()
  const layout = useLayout()
  const local = useLocal()
  const file = useFile()
  const sync = useSync()
  const dialog = useDialog()
  const language = useLanguage()
  const params = useParams()
  const active = useSessionActive()
  const scope = useSessionScope()
  const navigate = useNavigate()
  const sdk = useSDK()
  const prompt = usePrompt()
  const comments = useComments()
  const [searchParams, setSearchParams] = useSearchParams<{ prompt?: string }>()

  createEffect(() => {
    if (!active()) return
    if (!untrack(() => prompt.ready())) return
    prompt.ready()
    untrack(() => {
      if (params.id || !prompt.ready()) return
      const text = searchParams.prompt
      if (!text) return
      prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
      setSearchParams({ ...searchParams, prompt: undefined })
    })
  })

  const [ui, setUi] = createStore({
    git: false,
    pendingMessage: undefined as string | undefined,
    scrollGesture: 0,
    timelineStaging: true,
    scroll: {
      overflow: false,
      bottom: true,
    },
  })

  const collabActivity = useCollabActivity(() => params.id)
  const research = useSessionResearch(() => params.id)
  const reviewEnabled = createMemo(
    () => !!sync.project?.id && research.ready() && !research.error() && !research.project(),
  )
  const composer = createSessionComposerState()

  const sessionKey = createMemo(() => `${params.dir}${scope() ? "/" + scope() : ""}`)
  const workspaceKey = createMemo(() => params.dir ?? "")
  const workspaceTabs = createMemo(() => layout.tabs(workspaceKey))
  const tabs = createMemo(() => layout.tabs(sessionKey))
  const view = createMemo(() => layout.view(sessionKey))

  createEffect(
    on(
      () => params.id,
      (id, prev) => {
        if (!id) return
        if (prev) return

        const pending = layout.handoff.tabs()
        if (!pending) return
        if (Date.now() - pending.at > 60_000) {
          layout.handoff.clearTabs()
          return
        }

        if (pending.id !== id) return
        layout.handoff.clearTabs()
        if (pending.dir !== (params.dir ?? "")) return

        const from = workspaceTabs().tabs()
        if (from.all.length === 0 && !from.active) return

        const current = tabs().tabs()
        if (current.all.length > 0 || current.active) return

        const all = normalizeTabs(from.all)
        const active = from.active ? normalizeTab(from.active) : undefined
        tabs().setAll(all)
        tabs().setActive(active && all.includes(active) ? active : all[0])

        workspaceTabs().setAll([])
        workspaceTabs().setActive(undefined)
      },
      { defer: true },
    ),
  )

  const viewportDesktop = createMediaQuery("(min-width: 768px)")
  const isDesktop = createMemo(() => viewportDesktop() && !props.remote)
  const size = createSizing()
  const desktopReviewOpen = createMemo(() => isDesktop() && view().reviewPanel.opened())
  const desktopFileTreeOpen = createMemo(() => isDesktop() && layout.fileTree.opened())
  const desktopSidePanelOpen = createMemo(() => desktopReviewOpen() || desktopFileTreeOpen())
  const sessionPanelWidth = createMemo(() => {
    if (!desktopSidePanelOpen()) return "100%"
    if (desktopReviewOpen()) return `${layout.session.width()}px`
    return `calc(100% - ${layout.fileTree.width()}px)`
  })
  const centered = createMemo(() => isDesktop() && !desktopReviewOpen())

  function normalizeTab(tab: string) {
    if (!tab.startsWith("file://")) return tab
    return file.tab(tab)
  }

  function normalizeTabs(list: string[]) {
    const seen = new Set<string>()
    const next: string[] = []
    for (const item of list) {
      const value = normalizeTab(item)
      if (seen.has(value)) continue
      seen.add(value)
      next.push(value)
    }
    return next
  }

  const openReviewPanel = () => {
    if (!view().reviewPanel.opened()) view().reviewPanel.open()
  }

  createEffect(() => {
    if (!active()) return
    const tab = tabs().active()
    if (!tab) return

    const path = file.pathFromTab(tab)
    if (path) file.load(path)
  })

  const info = createMemo(() => (params.id ? sync.session.get(params.id) : undefined))
  const diffs = createMemo(() => (params.id ? (sync.data.session_diff[params.id] ?? []) : []))
  const title = createMemo(() => {
    const value = info()?.title
    if (!value) return "Session"
    if (/^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))
      return "New session"
    return value
  })
  const reviewCount = createMemo(() => Math.max(info()?.summary?.files ?? 0, diffs().length))
  const hasReview = createMemo(() => reviewCount() > 0)
  const revertMessageID = createMemo(() => info()?.revert?.messageID)
  const messages = createMemo(() => (params.id ? (sync.data.message[params.id] ?? []) : []))
  const messagesReady = createMemo(() => {
    const id = params.id
    if (!id) return true
    return sync.data.message[id] !== undefined
  })
  const historyMore = createMemo(() => {
    const id = params.id
    if (!id) return false
    return sync.session.history.more(id)
  })
  const historyLoading = createMemo(() => {
    const id = params.id
    if (!id) return false
    return sync.session.history.loading(id)
  })

  const visibleUserMessages = createMemo(
    () => MessageOrder.prefix(messages(), revertMessageID()).filter((m): m is UserMessage => m.role === "user"),
    emptyUserMessages,
    {
      equals: same,
    },
  )
  const lastUserMessage = createMemo(() => latest(visibleUserMessages(), sync.data.part))

  createEffect(
    on(
      () => (active() && local.model.ready() ? lastUserMessage()?.id : undefined),
      (id) => {
        // Returning to a view must not overwrite an unsent model choice.
        if (!id || local.model.initialized()) return
        const msg = lastUserMessage()
        if (!msg) return
        syncSessionModel(local, msg)
      },
    ),
  )

  createEffect(
    on(
      () => ({ dir: params.dir, id: params.id }),
      (next, prev) => {
        if (!prev) return
        if (next.dir === prev.dir && next.id === prev.id) return
        if (!next.id && !local.model.initialized()) resetSessionModel(local)
      },
      { defer: true },
    ),
  )

  const [store, setStore] = createStore({
    messageId: undefined as string | undefined,
    mobileTab: "session" as "session" | "changes",
    changes: "session" as "session" | "turn",
    newSessionWorktree: "main",
  })

  const turnDiffs = createMemo(() => lastUserMessage()?.summary?.diffs ?? [])
  const reviewDiffs = createMemo(() => (store.changes === "session" ? diffs() : turnDiffs()))

  const newSessionWorktree = createMemo(() => {
    if (store.newSessionWorktree === "create") return "create"
    const project = sync.project
    if (project && sdk.directory !== project.worktree) return sdk.directory
    return "main"
  })

  const sessionKind = createMemo<ResearchSessionKind | "main" | undefined>(() => {
    const kind = research.kind()
    if (kind === "experiment" || kind === "atom") return kind
    if (!collabActivity.ready() || !research.ready()) return
    if (collabActivity.controllerRoot()) return "controller"
    const metadata = collabActivity.rootAgent()?.spec.metadata
    if (typeof metadata?.expId === "string") return "experiment"
    if (typeof metadata?.atomId === "string") return "atom"
    return kind
  })
  const researchSessionKind = createMemo<ResearchSessionKind | undefined>(() => {
    const kind = sessionKind()
    return kind === "main" ? undefined : kind
  })
  const setActiveMessage = (message: UserMessage | undefined) => {
    setStore("messageId", message?.id)
  }

  function navigateMessageByOffset(offset: number) {
    const msgs = visibleUserMessages()
    if (msgs.length === 0) return

    const current = store.messageId
    const base = current ? msgs.findIndex((m) => m.id === current) : msgs.length
    const currentIndex = base === -1 ? msgs.length : base
    const targetIndex = currentIndex + offset
    if (targetIndex < 0 || targetIndex > msgs.length) return

    if (targetIndex === msgs.length) {
      resumeScroll()
      return
    }

    autoScroll.pause()
    scrollToMessage(msgs[targetIndex], "auto")
  }

  const diffsReady = createMemo(() => {
    const id = params.id
    if (!id) return true
    if (!hasReview()) return true
    return sync.data.session_diff[id] !== undefined
  })
  const reviewEmptyKey = createMemo(() => {
    const project = sync.project
    if (project && !project.vcs) return "session.review.noVcs"
    if (sync.data.config.snapshot === false) return "session.review.noSnapshot"
    return "session.review.empty"
  })

  function upsert(next: Project) {
    const list = globalSync.data.project
    sync.set("project", next.id)
    const idx = list.findIndex((item) => item.id === next.id)
    if (idx >= 0) {
      globalSync.set(
        "project",
        list.map((item, i) => (i === idx ? { ...item, ...next } : item)),
      )
      return
    }
    const at = list.findIndex((item) => item.id > next.id)
    if (at >= 0) {
      globalSync.set("project", [...list.slice(0, at), next, ...list.slice(at)])
      return
    }
    globalSync.set("project", [...list, next])
  }

  function initGit() {
    if (!active() || ui.git) return
    setUi("git", true)
    void sdk.client.project
      .initGit()
      .then((x) => {
        if (!x.data) return
        upsert(x.data)
      })
      .catch((err) => {
        if (!active()) return
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: formatServerError(err, language.t),
        })
      })
      .finally(() => {
        setUi("git", false)
      })
  }

  let inputRef!: HTMLDivElement
  let promptDock: HTMLDivElement | undefined
  let dockHeight = 0
  let scroller: HTMLDivElement | undefined
  let content: HTMLDivElement | undefined

  const scrollGestureWindowMs = 250

  const markScrollGesture = (target?: EventTarget | null) => {
    if (!active()) return
    const root = scroller
    if (!root) return

    const el = target instanceof Element ? target : undefined
    const nested = el?.closest("[data-scrollable]")
    if (nested && nested !== root) return

    setUi("scrollGesture", Date.now())
  }

  const hasScrollGesture = () => active() && Date.now() - ui.scrollGesture < scrollGestureWindowMs

  let refreshFrame: number | undefined
  let refreshTimer: number | undefined
  let refreshed = ""
  const clearRefresh = () => {
    if (refreshFrame !== undefined) cancelAnimationFrame(refreshFrame)
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
    refreshFrame = undefined
    refreshTimer = undefined
  }
  createEffect(
    on([active, () => sdk.directory, () => params.id, messagesReady] as const, ([enabled, directory, id, ready]) => {
      clearRefresh()
      if (!enabled || !id) return
      const key = `${directory}/${id}`
      const initial = refreshed !== key
      refreshed = key
      const status = untrack(() => sync.data.session_status[id]?.type)
      const stale =
        initial && ready && status !== "busy" && status !== "retry" && !sync.session.fresh(id, sessionFreshness)
      if (stale) {
        refreshFrame = requestAnimationFrame(() => {
          refreshFrame = undefined
          refreshTimer = window.setTimeout(() => {
            refreshTimer = undefined
            if (!active() || sdk.directory !== directory || params.id !== id) return
            if (sync.session.fresh(id, sessionFreshness)) return
            const status = sync.data.session_status[id]?.type
            if (status === "busy" || status === "retry") return
            void sync.session.reload(id)
          }, 0)
        })
      }
      // Shared sync is a cache hit for hot views, but recovers incomplete history after streaming races.
      void sync.session.sync(id)
      if (initial) {
        void sync.session.todo(id)
        void sync.session.workflow(id)
      }
    }),
  )
  onCleanup(clearRefresh)

  createEffect(
    on(
      () => ({ id: params.id, status: sync.data.session_status[params.id ?? ""]?.type ?? "idle" }),
      (next, prev) => {
        if (!active()) return
        if (!prev) return
        if (!next.id || next.id !== prev.id) return
        if (next.status !== "idle") return
        if (prev.status !== "busy" && prev.status !== "retry") return
        if (sync.data.message[next.id] === undefined) return
        untrack(() => void sync.session.reload(next.id!))
      },
      { defer: true },
    ),
  )

  createEffect(() => {
    if (!active() || !props.remote) return
    const id = params.id
    if (!id) return

    let busy = false
    const reload = () => {
      if (!active() || busy) return
      busy = true
      void sync.session.reload(id).finally(() => {
        busy = false
      })
    }
    const interval = setInterval(reload, 1_000)
    onCleanup(() => clearInterval(interval))
  })

  createEffect(
    on(
      () => visibleUserMessages().at(-1),
      (last, prev) => {
        if (last && prev && MessageOrder.compare(last, prev) > 0) {
          setStore("messageId", undefined)
        }
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      sessionKey,
      () => {
        setStore("messageId", undefined)
        setStore("changes", "session")
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => params.dir,
      (dir) => {
        if (!dir) return
        setStore("newSessionWorktree", "main")
      },
      { defer: true },
    ),
  )

  const selectionPreview = (path: string, selection: FileSelection) => {
    const content = file.get(path)?.content?.content
    if (!content) return undefined
    const start = Math.max(1, Math.min(selection.startLine, selection.endLine))
    const end = Math.max(selection.startLine, selection.endLine)
    const lines = content.split("\n").slice(start - 1, end)
    if (lines.length === 0) return undefined
    return lines.slice(0, 2).join("\n")
  }

  const addCommentToContext = (input: {
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
    origin?: "review" | "file"
  }) => {
    const selection = selectionFromLines(input.selection)
    const preview = input.preview ?? selectionPreview(input.file, selection)
    const saved = comments.add({
      file: input.file,
      selection: input.selection,
      comment: input.comment,
    })
    prompt.context.add({
      type: "file",
      path: input.file,
      selection,
      comment: input.comment,
      commentID: saved.id,
      commentOrigin: input.origin,
      preview,
    })
  }

  const updateCommentInContext = (input: {
    id: string
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
  }) => {
    comments.update(input.file, input.id, input.comment)
    prompt.context.updateComment(input.file, input.id, {
      comment: input.comment,
      ...(input.preview ? { preview: input.preview } : {}),
    })
  }

  const removeCommentFromContext = (input: { id: string; file: string }) => {
    comments.remove(input.file, input.id)
    prompt.context.removeComment(input.file, input.id)
  }

  const reviewCommentActions = createMemo(() => ({
    moreLabel: language.t("common.moreOptions"),
    editLabel: language.t("common.edit"),
    deleteLabel: language.t("common.delete"),
    saveLabel: language.t("common.save"),
  }))

  const isEditableTarget = (target: EventTarget | null | undefined) => {
    if (!(target instanceof HTMLElement)) return false
    return /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName) || target.isContentEditable
  }

  const deepActiveElement = () => {
    let current: Element | null = document.activeElement
    while (current instanceof HTMLElement && current.shadowRoot?.activeElement) {
      current = current.shadowRoot.activeElement
    }
    return current instanceof HTMLElement ? current : undefined
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (!active()) return
    const path = event.composedPath()
    const target = path.find((item): item is HTMLElement => item instanceof HTMLElement)
    const activeElement = deepActiveElement()

    const protectedTarget = path.some(
      (item) => item instanceof HTMLElement && item.closest("[data-prevent-autofocus]") !== null,
    )
    if (protectedTarget || isEditableTarget(target)) return

    if (activeElement) {
      const isProtected = activeElement.closest("[data-prevent-autofocus]")
      const isInput = isEditableTarget(activeElement)
      if (isProtected || isInput) return
    }
    if (dialog.active) return

    if (activeElement === inputRef) {
      if (event.key === "Escape") inputRef?.blur()
      return
    }

    // Don't autofocus chat if desktop terminal panel is open
    if (isDesktop() && view().terminal.opened()) return

    // Only treat explicit scroll keys as potential "user scroll" gestures.
    if (event.key === "PageUp" || event.key === "PageDown" || event.key === "Home" || event.key === "End") {
      markScrollGesture()
      return
    }

    if (event.key.length === 1 && event.key !== "Unidentified" && !(event.ctrlKey || event.metaKey)) {
      if (composer.blocked()) return
      inputRef?.focus()
    }
  }

  const contextOpen = createMemo(() => tabs().active() === "context" || tabs().all().includes("context"))
  const openedTabs = createMemo(() =>
    tabs()
      .all()
      .filter((tab) => tab !== "context" && tab !== "review"),
  )

  const mobileChanges = createMemo(() => !isDesktop() && reviewEnabled() && store.mobileTab === "changes")
  const reviewTab = createMemo(() => isDesktop() && reviewEnabled())

  const fileTreeTab = () => layout.fileTree.tab()
  const setFileTreeTab = (value: "changes" | "all") => layout.fileTree.setTab(value)

  const [tree, setTree] = createStore({
    reviewScroll: undefined as HTMLDivElement | undefined,
    pendingDiff: undefined as string | undefined,
    activeDiff: undefined as string | undefined,
  })

  createEffect(
    on(
      sessionKey,
      () => {
        setTree({
          reviewScroll: undefined,
          pendingDiff: undefined,
          activeDiff: undefined,
        })
      },
      { defer: true },
    ),
  )

  const showAllFiles = () => {
    if (fileTreeTab() !== "changes") return
    setFileTreeTab("all")
  }

  const focusInput = () => {
    if (active()) inputRef?.focus()
  }

  useSessionCommands({
    navigateMessageByOffset,
    setActiveMessage,
    focusInput,
  })

  const openReviewFile = createOpenReviewFile({
    showAllFiles,
    tabForPath: file.tab,
    openTab: tabs().open,
    setActive: tabs().setActive,
    loadFile: file.load,
  })

  const changesOptions = ["session", "turn"] as const
  const changesOptionsList = [...changesOptions]

  const changesTitle = () => {
    if (!hasReview()) {
      return null
    }

    return (
      <Select
        options={changesOptionsList}
        current={store.changes}
        label={(option) =>
          option === "session" ? language.t("ui.sessionReview.title") : language.t("ui.sessionReview.title.lastTurn")
        }
        onSelect={(option) => option && setStore("changes", option)}
        variant="ghost"
        size="small"
        valueClass="text-14-medium"
      />
    )
  }

  const emptyTurn = () => (
    <div class="h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6">
      <div class="text-14-regular text-text-weak max-w-56">{language.t("session.review.noChanges")}</div>
    </div>
  )

  const reviewContent = (input: {
    diffStyle: DiffStyle
    onDiffStyleChange?: (style: DiffStyle) => void
    classes?: SessionReviewTabProps["classes"]
    loadingClass: string
    emptyClass: string
  }) => (
    <Show when={sessionKey()} keyed>
      <Switch>
        <Match when={store.changes === "turn" && !!params.id}>
          <SessionReviewTab
            title={changesTitle()}
            empty={emptyTurn()}
            diffs={reviewDiffs}
            view={view}
            diffStyle={input.diffStyle}
            onDiffStyleChange={input.onDiffStyleChange}
            onScrollRef={(el) => setTree("reviewScroll", el)}
            focusedFile={tree.activeDiff}
            onLineComment={(comment) => addCommentToContext({ ...comment, origin: "review" })}
            onLineCommentUpdate={updateCommentInContext}
            onLineCommentDelete={removeCommentFromContext}
            lineCommentActions={reviewCommentActions()}
            comments={comments.all()}
            focusedComment={comments.focus()}
            onFocusedCommentChange={comments.setFocus}
            onViewFile={openReviewFile}
            classes={input.classes}
          />
        </Match>
        <Match when={hasReview()}>
          <Show
            when={diffsReady()}
            fallback={<div class={input.loadingClass}>{language.t("session.review.loadingChanges")}</div>}
          >
            <SessionReviewTab
              title={changesTitle()}
              diffs={reviewDiffs}
              view={view}
              diffStyle={input.diffStyle}
              onDiffStyleChange={input.onDiffStyleChange}
              onScrollRef={(el) => setTree("reviewScroll", el)}
              focusedFile={tree.activeDiff}
              onLineComment={(comment) => addCommentToContext({ ...comment, origin: "review" })}
              onLineCommentUpdate={updateCommentInContext}
              onLineCommentDelete={removeCommentFromContext}
              lineCommentActions={reviewCommentActions()}
              comments={comments.all()}
              focusedComment={comments.focus()}
              onFocusedCommentChange={comments.setFocus}
              onViewFile={openReviewFile}
              classes={input.classes}
            />
          </Show>
        </Match>
        <Match when={true}>
          <SessionReviewTab
            title={changesTitle()}
            empty={
              store.changes === "turn" ? (
                emptyTurn()
              ) : reviewEmptyKey() === "session.review.noVcs" ? (
                <div class={input.emptyClass}>
                  <div class="flex flex-col gap-3">
                    <div class="text-14-medium text-text-strong">Create a Git repository</div>
                    <div
                      class="text-14-regular text-text-base max-w-md"
                      style={{ "line-height": "var(--line-height-normal)" }}
                    >
                      Track, review, and undo changes in this project
                    </div>
                  </div>
                  <Button size="large" disabled={ui.git} onClick={initGit}>
                    {ui.git ? "Creating Git repository..." : "Create Git repository"}
                  </Button>
                </div>
              ) : (
                <div class={input.emptyClass}>
                  <div class="text-14-regular text-text-weak max-w-56">{language.t(reviewEmptyKey())}</div>
                </div>
              )
            }
            diffs={reviewDiffs}
            view={view}
            diffStyle={input.diffStyle}
            onDiffStyleChange={input.onDiffStyleChange}
            onScrollRef={(el) => setTree("reviewScroll", el)}
            focusedFile={tree.activeDiff}
            onLineComment={(comment) => addCommentToContext({ ...comment, origin: "review" })}
            onLineCommentUpdate={updateCommentInContext}
            onLineCommentDelete={removeCommentFromContext}
            lineCommentActions={reviewCommentActions()}
            comments={comments.all()}
            focusedComment={comments.focus()}
            onFocusedCommentChange={comments.setFocus}
            onViewFile={openReviewFile}
            classes={input.classes}
          />
        </Match>
      </Switch>
    </Show>
  )

  const reviewPanel = () => (
    <div class="flex flex-col h-full overflow-hidden bg-background-stronger contain-strict">
      <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
        {reviewContent({
          diffStyle: layout.review.diffStyle(),
          onDiffStyleChange: layout.review.setDiffStyle,
          loadingClass: "px-6 py-4 text-text-weak",
          emptyClass: "h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6",
        })}
      </div>
    </div>
  )

  createEffect(
    on(
      () => tabs().active(),
      (tab) => {
        if (!active() || !tab) return
        if (fileTreeTab() !== "changes") return
        if (!file.pathFromTab(tab)) return
        showAllFiles()
      },
      { defer: true },
    ),
  )

  const reviewDiffId = (path: string) => {
    const sum = checksum(path)
    if (!sum) return
    return `session-review-diff-${sum}`
  }

  const reviewDiffTop = (path: string) => {
    if (!active()) return
    const root = tree.reviewScroll
    if (!root) return

    const id = reviewDiffId(path)
    if (!id) return

    const el = root.querySelector(`#${CSS.escape(id)}`)
    if (!(el instanceof HTMLElement)) return

    const a = el.getBoundingClientRect()
    const b = root.getBoundingClientRect()
    return a.top - b.top + root.scrollTop
  }

  const scrollToReviewDiff = (path: string) => {
    const root = tree.reviewScroll
    if (!root) return false

    const top = reviewDiffTop(path)
    if (top === undefined) return false

    view().setScroll("review", { x: root.scrollLeft, y: top })
    root.scrollTo({ top, behavior: "auto" })
    return true
  }

  const focusReviewDiff = (path: string) => {
    openReviewPanel()
    const current = view().review.open() ?? []
    if (!current.includes(path)) view().review.setOpen([...current, path])
    setTree({ activeDiff: path, pendingDiff: path })
  }

  createEffect(() => {
    if (!active()) return
    const pending = tree.pendingDiff
    if (!pending) return
    if (!tree.reviewScroll) return
    if (!diffsReady()) return

    let cancelled = false
    onCleanup(() => (cancelled = true))
    const attempt = (count: number) => {
      if (cancelled || !active() || tree.pendingDiff !== pending) return
      if (count > 60) {
        setTree("pendingDiff", undefined)
        return
      }

      const root = tree.reviewScroll
      if (!root) {
        requestAnimationFrame(() => attempt(count + 1))
        return
      }

      if (!scrollToReviewDiff(pending)) {
        requestAnimationFrame(() => attempt(count + 1))
        return
      }

      const top = reviewDiffTop(pending)
      if (top === undefined) {
        requestAnimationFrame(() => attempt(count + 1))
        return
      }

      if (Math.abs(root.scrollTop - top) <= 1) {
        setTree("pendingDiff", undefined)
        return
      }

      requestAnimationFrame(() => attempt(count + 1))
    }

    requestAnimationFrame(() => attempt(0))
  })

  const activeTab = createMemo(() => {
    const active = tabs().active()
    if (active === "context") return "context"
    if (active === "review" && reviewTab()) return "review"
    if (active && file.pathFromTab(active)) return normalizeTab(active)

    const first = openedTabs()[0]
    if (first) return first
    if (contextOpen()) return "context"
    if (reviewTab() && hasReview()) return "review"
    return "empty"
  })

  createEffect(() => {
    if (!layout.ready()) return
    if (tabs().active()) return
    if (openedTabs().length === 0 && !contextOpen() && !(reviewTab() && hasReview())) return

    const next = activeTab()
    if (next === "empty") return
    tabs().setActive(next)
  })

  createEffect(() => {
    if (!active()) return
    const id = params.id
    if (!id) return

    const wants = isDesktop()
      ? desktopFileTreeOpen() || (desktopReviewOpen() && activeTab() === "review")
      : reviewEnabled() && store.mobileTab === "changes"
    if (!wants) return
    if (sync.data.session_diff[id] !== undefined) return
    if (sync.status === "loading") return

    void sync.session.diff(id)
  })

  let treeDir: string | undefined
  createEffect(() => {
    if (!active()) return
    const dir = sdk.directory
    if (!isDesktop()) return
    if (!layout.fileTree.opened()) return
    if (sync.status === "loading") return

    fileTreeTab()
    const refresh = treeDir !== dir
    treeDir = dir
    void (refresh ? file.tree.refresh("") : file.tree.list(""))
  })

  createEffect(
    on(
      () => sdk.directory,
      () => {
        if (!active()) return
        void file.tree.list("")

        const tab = tabs().active()
        if (!tab) return
        const path = file.pathFromTab(tab)
        if (!path) return
        void file.load(path, { force: true })
      },
      { defer: true },
    ),
  )

  const autoScroll = createSessionScroll({
    active: () => active() && !ui.timelineStaging && !mobileChanges(),
    key: sessionKey,
  })

  let scrollStateFrame: number | undefined
  let scrollStateTarget: HTMLDivElement | undefined
  let historyFillFrame: number | undefined
  const scrollSpy = createScrollSpy({
    onActive: (id) => {
      if (!autoScroll.ready()) return
      if (id === store.messageId) return
      setStore("messageId", id)
    },
  })

  const updateScrollState = (el: HTMLDivElement) => {
    if (!autoScroll.ready() || el.clientHeight <= 0) return
    const max = el.scrollHeight - el.clientHeight
    const overflow = max > 1
    const bottom = !overflow || Math.abs(el.scrollTop) <= 2 || !autoScroll.userScrolled()

    if (ui.scroll.overflow === overflow && ui.scroll.bottom === bottom) return
    setUi("scroll", { overflow, bottom })
  }

  const scheduleScrollState = (el: HTMLDivElement) => {
    if (!autoScroll.ready()) return
    scrollStateTarget = el
    if (scrollStateFrame !== undefined) return

    scrollStateFrame = requestAnimationFrame(() => {
      scrollStateFrame = undefined

      const target = scrollStateTarget
      scrollStateTarget = undefined
      if (!target) return

      updateScrollState(target)
    })
  }

  const resumeScroll = () => {
    if (!active()) return
    setStore("messageId", undefined)
    autoScroll.smoothScrollToBottom()
    clearMessageHash()

    const el = scroller
    if (el) scheduleScrollState(el)
  }

  // When the user returns to the bottom, treat the active message as "latest".
  createEffect(
    on(
      autoScroll.userScrolled,
      (scrolled) => {
        if (!autoScroll.ready() || scrolled) return
        setStore("messageId", undefined)
        clearMessageHash()
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      sessionKey,
      () => {
        setUi("timelineStaging", true)
        scrollSpy.clear()
      },
      { defer: true },
    ),
  )

  const anchor = (id: string) => `message-${id}`

  const setScrollRef = (el: HTMLDivElement | undefined) => {
    scroller = el
    autoScroll.scrollRef(el)
    scrollSpy.setContainer(autoScroll.ready() ? el : undefined)
    if (!el) return
    scheduleScrollState(el)
    scheduleHistoryFill()
  }

  createResizeObserver(
    () => content,
    () => {
      if (!autoScroll.ready()) return
      const el = scroller
      if (el) scheduleScrollState(el)
      scrollSpy.markDirty()
      scheduleHistoryFill()
    },
  )

  const historyWindow = createSessionHistoryWindow({
    sessionID: () => params.id,
    messagesReady,
    visibleUserMessages,
    historyMore,
    historyLoading,
    loadMore: (sessionID) => (active() ? sync.session.history.loadMore(sessionID) : Promise.resolve()),
    userScrolled: autoScroll.userScrolled,
    scroller: () => (autoScroll.ready() && scroller?.clientHeight ? scroller : undefined),
  })

  let filled = ""
  const scheduleHistoryFill = () => {
    if (!autoScroll.ready() || historyFillFrame !== undefined) return

    historyFillFrame = requestAnimationFrame(() => {
      historyFillFrame = undefined

      if (!autoScroll.ready() || !params.id || !messagesReady()) return
      if (ui.timelineStaging) return
      if (autoScroll.userScrolled() || historyLoading()) return

      const el = scroller
      if (!el || el.clientHeight <= 0) return
      if (el.scrollHeight > el.clientHeight + 1) return
      if (historyWindow.turnStart() <= 0 && !historyMore()) return

      const key = `${sessionKey()}:${visibleUserMessages().length}:${historyWindow.turnStart()}:${el.clientHeight}:${el.scrollHeight}`
      if (filled === key) return
      filled = key

      void historyWindow.loadAndReveal()
    })
  }

  createEffect(
    on(
      () =>
        [
          params.id,
          messagesReady(),
          historyWindow.turnStart(),
          historyMore(),
          historyLoading(),
          autoScroll.userScrolled(),
          visibleUserMessages().length,
        ] as const,
      ([id, ready, start, more, loading, scrolled]) => {
        if (!id || !ready || loading || scrolled) return
        if (start <= 0 && !more) return
        scheduleHistoryFill()
      },
      { defer: true },
    ),
  )

  createResizeObserver(
    () => promptDock,
    ({ height }) => {
      if (!autoScroll.ready() || height <= 0) return
      const next = Math.ceil(height)

      if (next === dockHeight) return

      const el = scroller
      const delta = next - dockHeight
      const stick = el ? Math.abs(el.scrollTop) < 10 + Math.max(0, delta) : false

      dockHeight = next

      if (stick) autoScroll.snapToBottom()

      if (el) scheduleScrollState(el)
      scrollSpy.markDirty()
      scheduleHistoryFill()
    },
  )

  const { clearMessageHash, scrollToMessage } = useSessionHashScroll({
    sessionKey,
    sessionID: () => params.id,
    messagesReady: () => messagesReady() && autoScroll.ready(),
    visibleUserMessages,
    turnStart: historyWindow.turnStart,
    currentMessageId: () => store.messageId,
    pendingMessage: () => ui.pendingMessage,
    setPendingMessage: (value) => setUi("pendingMessage", value),
    setActiveMessage,
    setTurnStart: historyWindow.setTurnStart,
    autoScroll,
    scroller: () => (autoScroll.ready() ? scroller : undefined),
    anchor,
    scheduleScrollState,
    consumePendingMessage: layout.pendingMessage.consume,
  })

  createEffect(() => {
    if (!active()) return
    document.addEventListener("keydown", handleKeyDown)
    onCleanup(() => document.removeEventListener("keydown", handleKeyDown))
  })

  createEffect(() => {
    if (!autoScroll.ready()) {
      scrollSpy.setContainer(undefined)
      if (scrollStateFrame !== undefined) cancelAnimationFrame(scrollStateFrame)
      if (historyFillFrame !== undefined) cancelAnimationFrame(historyFillFrame)
      scrollStateFrame = undefined
      scrollStateTarget = undefined
      historyFillFrame = undefined
      return
    }
    scrollSpy.setContainer(scroller)
    if (scroller) scheduleScrollState(scroller)
    scheduleHistoryFill()
  })

  onCleanup(() => {
    scrollSpy.destroy()
    if (scrollStateFrame !== undefined) cancelAnimationFrame(scrollStateFrame)
    if (historyFillFrame !== undefined) cancelAnimationFrame(historyFillFrame)
  })

  const back = () => {
    if (typeof window === "undefined") return
    window.location.assign(props.backHref ?? "/remote")
  }

  return (
    <div
      data-remote-session={props.remote ? "true" : undefined}
      classList={{
        "relative size-full overflow-hidden flex flex-col": true,
        "bg-background-base": !props.remote,
        "bg-background-stronger": !!props.remote,
      }}
    >
      <Show
        when={props.remote}
        fallback={
          <Show when={active()}>
            <SessionHeader />
          </Show>
        }
      >
        <div class="h-[52px] shrink-0 flex items-center gap-2 px-3 border-b border-border-weak-base bg-background-stronger/95 backdrop-blur">
          <button
            type="button"
            onClick={back}
            class="size-9 shrink-0 flex items-center justify-center rounded-lg border border-border-weak-base bg-background-base text-text-base active:bg-background-weak"
            aria-label="Back"
          >
            <Icon name="chevron-left" />
          </button>
          <div class="min-w-0 flex-1 py-1">
            <div class="text-14-medium text-text-strong truncate leading-5">{title()}</div>
            <div class="text-11-regular text-text-weak truncate leading-4">{sdk.directory}</div>
          </div>
        </div>
      </Show>
      <div class="flex-1 min-h-0 flex flex-col md:flex-row">
        <Show when={!props.remote}>
          <SessionMobileTabs
            open={!isDesktop() && !!params.id && reviewEnabled()}
            mobileTab={store.mobileTab}
            hasReview={hasReview()}
            reviewCount={reviewCount()}
            onSession={() => setStore("mobileTab", "session")}
            onChanges={() => setStore("mobileTab", "changes")}
          />
        </Show>

        {/* Session panel */}
        <div
          classList={{
            "@container relative shrink-0 flex flex-col min-h-0 h-full bg-background-stronger flex-1": true,
            "md:flex-none": !props.remote,
            "transition-[width] duration-[240ms] ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[width] motion-reduce:transition-none":
              !size.active() && !props.remote,
          }}
          style={{
            width: props.remote ? "100%" : sessionPanelWidth(),
          }}
        >
          <div class="flex-1 min-h-0 overflow-hidden">
            <Switch>
              <Match when={params.id}>
                <Show
                  when={visibleUserMessages().length > 0 || historyMore()}
                  fallback={
                    <Show
                      when={researchSessionKind()}
                      keyed
                      fallback={
                        <Show when={!messagesReady()}>
                          <div
                            data-component="session-loading"
                            class="h-full flex items-center justify-center text-13-regular text-text-weak"
                          >
                            {language.t("common.loading")}
                            {language.t("common.loading.ellipsis")}
                          </div>
                        </Show>
                      }
                    >
                      {(kind) => <ResearchSessionView kind={kind} />}
                    </Show>
                  }
                >
                  <MessageTimeline
                    remote={props.remote}
                    mobileChanges={mobileChanges()}
                    mobileFallback={reviewContent({
                      diffStyle: "unified",
                      classes: {
                        root: "pb-8",
                        header: "px-4",
                        container: "px-4",
                      },
                      loadingClass: "px-4 py-4 text-text-weak",
                      emptyClass: "h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6",
                    })}
                    scroll={ui.scroll}
                    onResumeScroll={resumeScroll}
                    setScrollRef={setScrollRef}
                    onScheduleScrollState={scheduleScrollState}
                    onAutoScrollHandleScroll={() => active() && autoScroll.handleScroll()}
                    onMarkScrollGesture={markScrollGesture}
                    hasScrollGesture={hasScrollGesture}
                    isDesktop={isDesktop()}
                    onScrollSpyScroll={() => active() && scrollSpy.onScroll()}
                    onTurnBackfillScroll={() => active() && historyWindow.onScrollerScroll()}
                    onAutoScrollInteraction={() => active() && autoScroll.handleInteraction()}
                    onPreserveScrollAnchor={(target) => active() && autoScroll.preserve(target)}
                    onStagingChange={(value) => {
                      setUi("timelineStaging", value)
                      if (!value) scheduleHistoryFill()
                    }}
                    onStagingReady={() => {
                      if (!active()) return
                      const target = ui.pendingMessage ?? store.messageId ?? layout.pendingMessage.consume(sessionKey())
                      if (target && ui.pendingMessage !== target) setUi("pendingMessage", target)
                    }}
                    centered={centered()}
                    collabActivity={collabActivity}
                    setContentRef={(el) => {
                      content = el
                      autoScroll.contentRef(el)

                      const root = scroller
                      if (root) scheduleScrollState(root)
                    }}
                    turnStart={historyWindow.turnStart()}
                    historyMore={historyMore()}
                    historyLoading={historyLoading()}
                    onLoadEarlier={() => {
                      if (!active()) return
                      void historyWindow.loadAndReveal()
                    }}
                    renderedUserMessages={historyWindow.renderedUserMessages()}
                    anchor={anchor}
                    onRegisterMessage={scrollSpy.register}
                    onUnregisterMessage={scrollSpy.unregister}
                  />
                </Show>
              </Match>
              <Match when={true}>
                <NewSessionView
                  worktree={newSessionWorktree()}
                  onWorktreeChange={(value) => {
                    if (value === "create") {
                      setStore("newSessionWorktree", value)
                      return
                    }

                    setStore("newSessionWorktree", "main")

                    const target = value === "main" ? sync.project?.worktree : value
                    if (!target) return
                    if (target === sdk.directory) return
                    layout.projects.open(target)
                    navigate(`/${base64Encode(target)}/session`)
                  }}
                />
              </Match>
            </Switch>
          </div>

          <SessionComposerRegion
            compact={props.remote}
            state={composer}
            collabActivity={collabActivity}
            research={research}
            kind={sessionKind()}
            ready={messagesReady()}
            centered={centered()}
            inputRef={(el) => {
              inputRef = el
            }}
            newSessionWorktree={newSessionWorktree()}
            onNewSessionWorktreeReset={() => setStore("newSessionWorktree", "main")}
            onSubmit={() => {
              comments.clear()
              resumeScroll()
            }}
            onResponseSubmit={resumeScroll}
            setPromptDockRef={(el) => {
              promptDock = el
            }}
          />

          <Show when={!props.remote && desktopReviewOpen()}>
            <div onPointerDown={() => size.start()}>
              <ResizeHandle
                direction="horizontal"
                size={layout.session.width()}
                min={450}
                max={typeof window === "undefined" ? 1000 : window.innerWidth * 0.45}
                onResize={(width) => {
                  size.touch()
                  layout.session.resize(width)
                }}
              />
            </div>
          </Show>
        </div>

        <Show when={!props.remote}>
          <Suspense>
            <SessionSidePanel
              collabActivity={collabActivity}
              research={research}
              review={reviewEnabled}
              kind={sessionKind()}
              reviewPanel={reviewPanel}
              activeDiff={tree.activeDiff}
              focusReviewDiff={focusReviewDiff}
              size={size}
            />
          </Suspense>
        </Show>
      </div>

      <Show when={active() && !props.remote}>
        <TerminalPanel />
      </Show>
    </div>
  )
}
