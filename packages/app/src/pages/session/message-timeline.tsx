import { For, Index, Suspense, createEffect, createMemo, createSignal, on, onCleanup, Show, type JSX } from "solid-js"
import { useSessionID } from "@/context/session-id"
import { useSessionView } from "@/context/session-view"
import { Button } from "@opencode-ai/ui/button"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { SessionTurn } from "@opencode-ai/ui/session-turn"
import { ScrollView } from "@opencode-ai/ui/scroll-view"
import type { AssistantMessage, Message as MessageType, Part, TextPart, UserMessage } from "@opencode-ai/sdk/v2"
import { getFilename } from "@opencode-ai/util/path"
import { shouldMarkBoundaryGesture, normalizeWheelDelta } from "@/pages/session/message-gesture"
import { createTimelineStaging } from "@/pages/session/timeline-staging"
import type { CollabActivity } from "@/pages/session/composer/session-collab-activity"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { useSync } from "@/context/sync"
import { parseCommentNote, readCommentMetadata } from "@/utils/comment-note"
import { SessionTimelineHeader } from "@/pages/session/session-timeline-header"
import { createTurns, Delivery } from "./steering"

type MessageComment = {
  path: string
  comment: string
  selection?: {
    startLine: number
    endLine: number
  }
}

const emptyMessages: MessageType[] = []

const isDefaultSessionTitle = (title?: string) =>
  !!title && /^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(title)

const messageComments = (parts: Part[]): MessageComment[] =>
  parts.flatMap((part) => {
    if (part.type !== "text" || !(part as TextPart).synthetic) return []
    const next = readCommentMetadata(part.metadata) ?? parseCommentNote(part.text)
    if (!next) return []
    return [
      {
        path: next.path,
        comment: next.comment,
        selection: next.selection
          ? {
              startLine: next.selection.startLine,
              endLine: next.selection.endLine,
            }
          : undefined,
      },
    ]
  })

const boundaryTarget = (root: HTMLElement, target: EventTarget | null) => {
  const current = target instanceof Element ? target : undefined
  const nested = current?.closest("[data-scrollable]")
  if (!nested || nested === root) return root
  if (!(nested instanceof HTMLElement)) return root
  return nested
}

const markBoundaryGesture = (input: {
  root: HTMLDivElement
  target: EventTarget | null
  delta: number
  onMarkScrollGesture: (target?: EventTarget | null) => void
}) => {
  const target = boundaryTarget(input.root, input.target)
  if (target === input.root) {
    input.onMarkScrollGesture(input.root)
    return
  }
  if (
    shouldMarkBoundaryGesture({
      delta: input.delta,
      scrollTop: target.scrollTop,
      scrollHeight: target.scrollHeight,
      clientHeight: target.clientHeight,
    })
  ) {
    input.onMarkScrollGesture(input.root)
  }
}

export function MessageTimeline(props: {
  remote?: boolean
  mobileChanges: boolean
  mobileFallback: JSX.Element
  scroll: { overflow: boolean; bottom: boolean }
  onResumeScroll: () => void
  setScrollRef: (el: HTMLDivElement | undefined) => void
  onScheduleScrollState: (el: HTMLDivElement) => void
  onAutoScrollHandleScroll: () => void
  onMarkScrollGesture: (target?: EventTarget | null) => void
  hasScrollGesture: () => boolean
  isDesktop: boolean
  onScrollSpyScroll: () => void
  onTurnBackfillScroll: () => void
  onAutoScrollInteraction: (event: MouseEvent) => void
  onPreserveScrollAnchor: (target: HTMLElement) => void
  onStagingChange: (staging: boolean) => void
  onStagingReady: () => void
  centered: boolean
  collabActivity: CollabActivity
  setContentRef: (el: HTMLDivElement) => void
  turnStart: number
  historyMore: boolean
  historyLoading: boolean
  onLoadEarlier: () => void
  renderedUserMessages: UserMessage[]
  anchor: (id: string) => string
  onRegisterMessage: (el: HTMLDivElement, id: string) => void
  onUnregisterMessage: (id: string) => void
}) {
  let touchGesture: number | undefined

  const params = useSessionID()
  const view = useSessionView()
  const sync = useSync()
  const settings = useSettings()
  const language = useLanguage()

  const trigger = (target: EventTarget | null) => {
    const next =
      target instanceof Element
        ? target.closest('[data-slot="collapsible-trigger"], [data-slot="accordion-trigger"], [data-scroll-preserve]')
        : undefined
    if (!(next instanceof HTMLElement)) return
    return next
  }

  const sessionKey = createMemo(() => `${params.dir}${params.id ? "/" + params.id : ""}`)
  const sessionID = createMemo(() => params.id)
  const sessionMessages = createMemo(() => {
    const id = sessionID()
    if (!id) return emptyMessages
    return sync.data.message[id] ?? emptyMessages
  })
  const pending = createMemo(() =>
    (sessionMessages() ?? emptyMessages).findLast(
      (item): item is AssistantMessage => item.role === "assistant" && typeof item.time.completed !== "number",
    ),
  )
  const sessionStatus = createMemo(() => sync.data.session_status[sessionID() ?? ""]?.type ?? "idle")
  const order = createMemo(
    () =>
      new Map(
        sessionMessages()
          .filter((message) => message.role === "user")
          .map((message, index) => [message.id, index]),
      ),
  )
  const activeMessageID = createMemo(() => {
    const messages = sessionMessages()
    const message = pending()
    if (message?.parentID) {
      const parent = messages.find((item) => item.id === message.parentID)
      if (parent?.role === "user") return parent.id
    }

    if (sessionStatus() === "idle") return undefined
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") return messages[i].id
    }
    return undefined
  })
  const info = createMemo(() => {
    const id = sessionID()
    if (!id) return
    return sync.session.get(id)
  })
  const titleValue = createMemo(() => {
    const title = info()?.title
    if (!title) return
    if (isDefaultSessionTitle(title)) return language.t("command.session.new")
    return title
  })
  const defaultTitle = createMemo(() => isDefaultSessionTitle(info()?.title))
  const headerTitle = createMemo(
    () => titleValue() ?? (props.renderedUserMessages.length ? language.t("command.session.new") : undefined),
  )
  const placeholderTitle = createMemo(() => defaultTitle() || (!info()?.title && props.renderedUserMessages.length > 0))
  const parentID = createMemo(() => info()?.parentID)
  const showHeader = createMemo(() => !!(headerTitle() || parentID()))
  const stageCfg = { init: 1, batch: 3 }
  const staging = createTimelineStaging({
    sessionKey,
    turnStart: () => props.turnStart,
    messages: () => props.renderedUserMessages,
    config: stageCfg,
    onReady: props.onStagingReady,
  })
  const turns = createTurns(() => sessionID() ?? "", staging.messages)
  createEffect(() => props.onStagingChange(!staging.ready()))
  onCleanup(() => props.onStagingChange(false))

  return (
    <Show
      when={!props.mobileChanges}
      fallback={
        <div class="relative h-full overflow-hidden">
          <Suspense>{props.mobileFallback}</Suspense>
        </div>
      }
    >
      <div
        data-timeline-staging={staging.ready() ? undefined : ""}
        aria-hidden={staging.ready() ? undefined : "true"}
        class="relative w-full h-full min-w-0"
        style={{ visibility: staging.ready() ? "visible" : "hidden" }}
      >
        <div
          class="absolute left-1/2 -translate-x-1/2 bottom-6 z-[60] pointer-events-none transition-all duration-200 ease-out"
          classList={{
            "opacity-100 translate-y-0 scale-100":
              props.scroll.overflow && !props.scroll.bottom && !staging.isStaging(),
            "opacity-0 translate-y-2 scale-95 pointer-events-none":
              !props.scroll.overflow || props.scroll.bottom || staging.isStaging(),
          }}
        >
          <button
            class="pointer-events-auto size-8 flex items-center justify-center rounded-full bg-background-base border border-border-base shadow-sm text-text-base hover:bg-background-stronger transition-colors"
            onClick={props.onResumeScroll}
          >
            <Icon name="arrow-down-to-line" />
          </button>
        </div>
        <Show when={!props.remote}>
          <SessionTimelineHeader
            collabActivity={props.collabActivity}
            centered={props.centered}
            showHeader={showHeader}
            sessionKey={sessionKey}
            sessionID={sessionID}
            parentID={parentID}
            titleValue={titleValue}
            headerTitle={headerTitle}
            placeholderTitle={placeholderTitle}
          />
        </Show>
        <ScrollView
          data-session-timeline=""
          data-remote-timeline={props.remote ? "true" : undefined}
          reverse
          viewportRef={props.setScrollRef}
          onWheel={(e) => {
            const root = e.currentTarget
            const delta = normalizeWheelDelta({
              deltaY: e.deltaY,
              deltaMode: e.deltaMode,
              rootHeight: root.clientHeight,
            })
            if (!delta) return
            markBoundaryGesture({ root, target: e.target, delta, onMarkScrollGesture: props.onMarkScrollGesture })
          }}
          onTouchStart={(e) => {
            touchGesture = e.touches[0]?.clientY
          }}
          onTouchMove={(e) => {
            const next = e.touches[0]?.clientY
            const prev = touchGesture
            touchGesture = next
            if (next === undefined || prev === undefined) return

            const delta = prev - next
            if (!delta) return

            const root = e.currentTarget
            markBoundaryGesture({ root, target: e.target, delta, onMarkScrollGesture: props.onMarkScrollGesture })
          }}
          onTouchEnd={() => {
            touchGesture = undefined
          }}
          onTouchCancel={() => {
            touchGesture = undefined
          }}
          onPointerDown={(e) => {
            const next = trigger(e.target)
            if (next) props.onPreserveScrollAnchor(next)

            if (e.target !== e.currentTarget) return
            props.onMarkScrollGesture(e.currentTarget)
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== " ") return
            const next = trigger(e.target)
            if (!next) return
            props.onPreserveScrollAnchor(next)
          }}
          onScroll={(e) => {
            props.onScheduleScrollState(e.currentTarget)
            props.onTurnBackfillScroll()
            if (!props.hasScrollGesture()) return
            props.onAutoScrollHandleScroll()
            props.onMarkScrollGesture(e.currentTarget)
            if (props.isDesktop) props.onScrollSpyScroll()
          }}
          onClick={(e) => {
            props.onAutoScrollInteraction(e)
          }}
          class="relative min-w-0 w-full h-full"
          style={{
            "--session-title-height": !props.remote && showHeader() ? "72px" : "0px",
            "--sticky-accordion-top": !props.remote && showHeader() ? "48px" : "0px",
          }}
        >
          <div>
            <div
              ref={props.setContentRef}
              role="log"
              class="flex flex-col items-start justify-start w-full"
              style={{ "padding-top": "var(--session-title-height)" }}
              classList={{
                "gap-2 pb-16": !props.remote,
                "gap-1.5 pt-3 pb-6": !!props.remote,
                "md:max-w-[1000px] md:mx-auto": props.centered,
              }}
            >
              <Show when={props.turnStart > 0 || props.historyMore}>
                <div class="w-full flex justify-center">
                  <Button
                    variant="ghost"
                    size="large"
                    class="text-12-medium opacity-50"
                    disabled={props.historyLoading}
                    onClick={props.onLoadEarlier}
                  >
                    {props.historyLoading
                      ? language.t("session.messages.loadingEarlier")
                      : language.t("session.messages.loadEarlier")}
                  </Button>
                </div>
              </Show>
              <For each={turns.keys()}>
                {(key) => {
                  const id = createMemo(() => turns.id(key))
                  const preview = createMemo(() => turns.preview(key))
                  // Capture at creation time: animate only messages added after the
                  // timeline finishes its initial backfill staging, plus the first
                  // turn while a brand new session is still using its default title.
                  const isNew =
                    staging.ready() ||
                    (defaultTitle() &&
                      sessionStatus() !== "idle" &&
                      props.renderedUserMessages.length === 1 &&
                      id() === props.renderedUserMessages[0]?.id)
                  const active = createMemo(() =>
                    turns.steering(key) ? pending()?.parentID === id() : activeMessageID() === id(),
                  )
                  const queued = createMemo(() => {
                    if (active() || turns.steering(key)) return false
                    const activeID = activeMessageID()
                    if (activeID) return (order().get(id()) ?? -1) > (order().get(activeID) ?? -1)
                    return false
                  })
                  const comments = createMemo(() => messageComments(preview()?.parts ?? sync.data.part[id()] ?? []), [], {
                    equals: (a, b) => {
                      if (a.length !== b.length) return false
                      return a.every((x, i) => x.path === b[i].path && x.comment === b[i].comment)
                    },
                  })
                  const commentCount = createMemo(() => comments().length)
                  return (
                    <div
                      id={view ? `${view.id}-${props.anchor(id())}` : props.anchor(id())}
                      data-message-anchor={props.anchor(id())}
                      data-message-id={id()}
                      ref={(el) => {
                        createEffect(
                          on(id, (messageID) => {
                            props.onRegisterMessage(el, messageID)
                            onCleanup(() => props.onUnregisterMessage(messageID))
                          }),
                        )
                      }}
                      class="min-w-0 w-full max-w-full"
                    >
                      <Show when={commentCount() > 0}>
                        <div class="w-full px-4 md:px-5 pb-2">
                          <div class="ml-auto max-w-[82%] overflow-x-auto no-scrollbar">
                            <div class="flex w-max min-w-full justify-end gap-2">
                              <Index each={comments()}>
                                {(commentAccessor: () => MessageComment) => {
                                  const comment = createMemo(() => commentAccessor())
                                  return (
                                    <div class="shrink-0 max-w-[260px] rounded-[6px] border border-border-weak-base bg-background-stronger px-2.5 py-2">
                                      <div class="flex items-center gap-1.5 min-w-0 text-11-medium text-text-strong">
                                        <FileIcon
                                          node={{ path: comment().path, type: "file" }}
                                          class="size-3.5 shrink-0"
                                        />
                                        <span class="truncate">{getFilename(comment().path)}</span>
                                        <Show when={comment().selection}>
                                          {(selection) => (
                                            <span class="shrink-0 text-text-weak">
                                              {selection().startLine === selection().endLine
                                                ? `:${selection().startLine}`
                                                : `:${selection().startLine}-${selection().endLine}`}
                                            </span>
                                          )}
                                        </Show>
                                      </div>
                                      <div class="pt-1 text-12-regular text-text-strong whitespace-pre-wrap break-words">
                                        {comment().comment}
                                      </div>
                                    </div>
                                  )
                                }}
                              </Index>
                            </div>
                          </div>
                        </div>
                      </Show>
                      <SessionTurn
                        sessionID={sessionID() ?? ""}
                        messageID={id()}
                        preview={preview()}
                        active={active()}
                        queued={queued()}
                        animate={isNew || active()}
                        showReasoningSummaries={settings.general.showReasoningSummaries()}
                        shellToolDefaultOpen={settings.general.shellToolPartsExpanded()}
                        editToolDefaultOpen={settings.general.editToolPartsExpanded()}
                        classes={{
                          root: "min-w-0 w-full relative",
                          content: "flex flex-col justify-between !overflow-visible",
                          container: props.remote ? "w-full px-4" : "w-full px-4 md:px-5",
                        }}
                      />
                      <Show when={preview()}>{(item) => <Delivery item={item()} />}</Show>
                    </div>
                  )
                }}
              </For>
            </div>
          </div>
        </ScrollView>
      </div>
    </Show>
  )
}
