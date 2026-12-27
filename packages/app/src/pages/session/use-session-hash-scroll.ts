import type { UserMessage } from "@opencode-ai/sdk/v2"
import { createAutoScroll } from "@opencode-ai/ui/hooks"
import { useLocation, useNavigate } from "@solidjs/router"
import { createEffect, createMemo, createRoot, getOwner, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { useSessionActive } from "@/context/session-view"
import { messageIdFromHash } from "./message-id-from-hash"

export { messageIdFromHash } from "./message-id-from-hash"

export function createSessionScroll(input: { active: () => boolean; key: () => string }) {
  const [state, setState] = createStore({
    root: undefined as HTMLDivElement | undefined,
    content: undefined as HTMLElement | undefined,
    ready: false,
    scrolled: false,
  })
  let controller: ReturnType<typeof createAutoScroll> | undefined
  let snapshot: { key: string; y: number; height: number; anchor?: HTMLElement; offset: number } | undefined

  createEffect(
    on([input.active, input.key, () => state.root], ([active, key, root]) => {
      setState("ready", false)
      if (!active || !root) return
      if (snapshot?.key !== key) {
        snapshot = undefined
        setState("scrolled", false)
      }

      const owner = getOwner()
      let dispose: (() => void) | undefined
      let frame: number | undefined
      const capture = () => {
        if (!state.ready || root.clientHeight <= 0) return
        const top = root.getBoundingClientRect().top
        const anchor = state.scrolled
          ? Array.from(root.querySelectorAll<HTMLElement>("[data-message-id]")).find(
              (el) => el.getBoundingClientRect().bottom > top,
            )
          : undefined
        snapshot = {
          key,
          y: root.scrollTop,
          height: root.scrollHeight,
          anchor,
          offset: anchor ? anchor.getBoundingClientRect().top - top : 0,
        }
      }
      const scroll = () => {
        if (input.active()) capture()
      }
      const attach = () => {
        if (controller || !input.active()) return
        if (root.clientHeight <= 0) {
          if (frame !== undefined) return
          frame = requestAnimationFrame(() => {
            frame = undefined
            if (root.clientHeight > 0) attach()
          })
          return
        }
        const top =
          !snapshot || !state.scrolled
            ? 0
            : snapshot.anchor && root.contains(snapshot.anchor)
              ? root.scrollTop +
                snapshot.anchor.getBoundingClientRect().top -
                root.getBoundingClientRect().top -
                snapshot.offset
              : snapshot.y + snapshot.height - root.scrollHeight
        // Restore before the revealed view's first paint, cancelling any native smooth scroll.
        root.scrollTo({
          top: Math.max(-Math.max(0, root.scrollHeight - root.clientHeight), Math.min(0, top)),
          behavior: "instant",
        })

        // The UI hook owns observers, settling timers, and animation loops.
        // Dispose that entire lifetime while hidden, not just its DOM refs.
        createRoot((stop) => {
          dispose = stop
          const next = createAutoScroll({ working: () => true, overflowAnchor: "dynamic" })
          controller = next
          next.scrollRef(root)
          if (state.scrolled) next.pause()
          createEffect(() => next.contentRef(state.content))
          createEffect(() => setState("scrolled", next.userScrolled()))
        }, owner)
        setState("ready", true)
        capture()
      }
      const observer = new ResizeObserver(attach)
      observer.observe(root)
      root.addEventListener("scroll", scroll)
      attach()
      onCleanup(() => {
        // display:none may already have cleared geometry; retain the last visible sample.
        capture()
        if (frame !== undefined) cancelAnimationFrame(frame)
        observer.disconnect()
        root.removeEventListener("scroll", scroll)
        dispose?.()
        controller = undefined
      })
    }),
  )

  const current = () => (input.active() && state.ready ? controller : undefined)
  return {
    ready: () => input.active() && state.ready,
    userScrolled: () => state.scrolled,
    scrollRef: (el: HTMLDivElement | undefined) => setState("root", el),
    contentRef: (el: HTMLElement | undefined) => setState("content", el),
    pause: () => current()?.pause(),
    snapToBottom: () => current()?.snapToBottom(),
    smoothScrollToBottom: () => current()?.smoothScrollToBottom(),
    handleScroll: () => current()?.handleScroll(),
    handleInteraction: () => current()?.handleInteraction(),
    preserve: (el: HTMLElement) => current()?.preserve(el),
  }
}

export const useSessionHashScroll = (input: {
  sessionKey: () => string
  sessionID: () => string | undefined
  messagesReady: () => boolean
  visibleUserMessages: () => UserMessage[]
  turnStart: () => number
  currentMessageId: () => string | undefined
  pendingMessage: () => string | undefined
  setPendingMessage: (value: string | undefined) => void
  setActiveMessage: (message: UserMessage | undefined) => void
  setTurnStart: (value: number) => void
  autoScroll: { pause: () => void; snapToBottom: () => void }
  scroller: () => HTMLDivElement | undefined
  anchor: (id: string) => string
  scheduleScrollState: (el: HTMLDivElement) => void
  consumePendingMessage: (key: string) => string | undefined
}) => {
  const active = useSessionActive()
  const location = useLocation()
  const navigate = useNavigate()
  const visibleUserMessages = createMemo(() => input.visibleUserMessages())
  const messageById = createMemo(() => new Map(visibleUserMessages().map((m) => [m.id, m])))
  const messageIndex = createMemo(() => new Map(visibleUserMessages().map((m, i) => [m.id, i])))
  let pendingKey = ""
  let applied = ""
  const frames = new Set<number>()
  const schedule = (fn: () => void) => {
    const key = input.sessionKey()
    const frame = requestAnimationFrame(() => {
      frames.delete(frame)
      if (!active() || key !== input.sessionKey()) return
      fn()
    })
    frames.add(frame)
  }

  createEffect(() => {
    active()
    input.sessionKey()
    onCleanup(() => {
      frames.forEach(cancelAnimationFrame)
      frames.clear()
    })
  })

  // Retained views namespace DOM IDs so the outer router cannot scroll a message globally.
  // Public message hashes remain stable and are resolved only inside this viewport.
  const element = (id: string) =>
    input.scroller()?.querySelector<HTMLElement>(`[data-message-anchor="${CSS.escape(id)}"], #${CSS.escape(id)}`)

  const clearMessageHash = () => {
    if (!active() || !location.hash) return
    applied = input.sessionKey()
    navigate(location.pathname + location.search, { replace: true, scroll: false })
  }

  const updateHash = (id: string) => {
    if (!active()) return
    const hash = `#${input.anchor(id)}`
    applied = `${input.sessionKey()}${hash}`
    if (location.hash === hash) return
    navigate(`${location.pathname}${location.search}${hash}`, { replace: true, scroll: false })
  }

  const scrollToElement = (el: HTMLElement, behavior: ScrollBehavior) => {
    const root = input.scroller()
    if (!active() || !root || root.clientHeight <= 0) return false

    const a = el.getBoundingClientRect()
    const b = root.getBoundingClientRect()
    const title = parseFloat(getComputedStyle(root).getPropertyValue("--session-title-height"))
    const inset = Number.isNaN(title) ? 0 : title
    // With column-reverse, scrollTop is negative — don't clamp to 0
    const top = a.top - b.top + root.scrollTop - inset
    root.scrollTo({ top, behavior })
    return true
  }

  const scrollToMessage = (message: UserMessage, behavior: ScrollBehavior = "smooth") => {
    if (!active()) return
    if (input.currentMessageId() !== message.id) input.setActiveMessage(message)

    const index = messageIndex().get(message.id) ?? -1
    if (index !== -1 && index < input.turnStart()) {
      input.setTurnStart(index)

      schedule(() => {
        const el = element(input.anchor(message.id))
        if (!el) {
          schedule(() => {
            const next = element(input.anchor(message.id))
            if (!next) return
            scrollToElement(next, behavior)
          })
          return
        }
        scrollToElement(el, behavior)
      })

      updateHash(message.id)
      return
    }

    const el = element(input.anchor(message.id))
    if (!el) {
      updateHash(message.id)
      schedule(() => {
        const next = element(input.anchor(message.id))
        if (!next) return
        if (!scrollToElement(next, behavior)) return
      })
      return
    }
    if (scrollToElement(el, behavior)) {
      updateHash(message.id)
      return
    }

    schedule(() => {
      const next = element(input.anchor(message.id))
      if (!next) return
      if (!scrollToElement(next, behavior)) return
    })
    updateHash(message.id)
  }

  const applyHash = (behavior: ScrollBehavior) => {
    if (!active()) return
    const hash = location.hash.slice(1)
    if (!hash) {
      input.autoScroll.snapToBottom()
      const el = input.scroller()
      if (el) input.scheduleScrollState(el)
      return
    }

    const messageId = messageIdFromHash(hash)
    if (messageId) {
      input.autoScroll.pause()
      const msg = messageById().get(messageId)
      if (msg) {
        scrollToMessage(msg, behavior)
        return
      }
      return
    }

    const target = element(hash)
    if (target) {
      input.autoScroll.pause()
      scrollToElement(target, behavior)
      return
    }

    input.autoScroll.snapToBottom()
    const el = input.scroller()
    if (el) input.scheduleScrollState(el)
  }

  createEffect(() => {
    if (!active() || !input.sessionID() || !input.messagesReady()) return
    const key = `${input.sessionKey()}${location.hash}`
    // Reactivation alone must not replace a kept-alive view's scroll position.
    if (applied === key) return
    schedule(() => {
      if (!input.messagesReady()) return
      if (key !== `${input.sessionKey()}${location.hash}`) return
      applied = key
      applyHash("auto")
    })
  })

  createEffect(() => {
    if (!active() || !input.sessionID() || !input.messagesReady()) return

    visibleUserMessages()
    input.turnStart()

    let targetId = input.pendingMessage()
    if (!targetId) {
      const key = input.sessionKey()
      if (pendingKey !== key) {
        pendingKey = key
        const next = input.consumePendingMessage(key)
        if (next) {
          input.setPendingMessage(next)
          targetId = next
        }
      }
    }

    if (!targetId) return
    if (input.currentMessageId() === targetId) return

    const msg = messageById().get(targetId)
    if (!msg) return

    input.autoScroll.pause()
    schedule(() => {
      if (input.pendingMessage() === targetId) input.setPendingMessage(undefined)
      scrollToMessage(msg, "auto")
    })
  })

  return {
    clearMessageHash,
    scrollToMessage,
    applyHash,
  }
}
