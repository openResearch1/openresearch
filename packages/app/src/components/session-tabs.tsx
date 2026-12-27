import { createEffect, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useParams } from "@solidjs/router"

import { Icon } from "@opencode-ai/ui/icon"
import { Spinner } from "@opencode-ai/ui/spinner"

import { useLanguage } from "@/context/language"
import { useSessionTabs } from "@/context/session-tabs"
import { decode64 } from "@/utils/base64"

export function SessionTabs() {
  const tabs = useSessionTabs()
  const language = useLanguage()
  const params = useParams()
  const nodes = new Map<string, HTMLButtonElement>()
  const [state, setState] = createStore({
    drag: undefined as string | undefined,
    over: undefined as string | undefined,
  })
  let list: HTMLDivElement | undefined
  let plus: HTMLButtonElement | undefined

  createEffect(() => {
    const id = tabs?.active()
    const index = tabs?.all().findIndex((tab) => tab.id === id)
    if (!id || index === undefined || index < 0) return

    const frame = requestAnimationFrame(() => {
      const tab = nodes.get(id)?.parentElement
      if (!list || !tab) return
      const viewport = list.getBoundingClientRect()
      const bounds = tab.getBoundingClientRect()
      const delta =
        bounds.left < viewport.left ? bounds.left - viewport.left : Math.max(0, bounds.right - viewport.right)
      if (delta) list.scrollTo({ left: list.scrollLeft + delta, behavior: "instant" })
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })

  const close = (id: string) => {
    if (!tabs) return
    const focused = list?.contains(document.activeElement)
    const index = tabs.all().findIndex((tab) => tab.id === id)
    const next = tabs.all()[index + 1] ?? tabs.all()[index - 1]
    tabs.close(id)
    if (!focused) return

    queueMicrotask(() => {
      const node = nodes.get(tabs.active() ?? next?.id ?? "") ?? plus
      if (node?.isConnected) node.focus({ preventScroll: true })
    })
  }

  return (
    <Show when={tabs}>
      {(tabs) => (
        <div data-component="session-tabs" class="flex h-8 min-w-0 max-w-full flex-1 items-center gap-1">
          <div
            ref={list}
            role="tablist"
            aria-label={language.t("session.tabs.label")}
            aria-orientation="horizontal"
            class="flex h-8 min-w-0 items-center gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <For each={tabs().all()}>
              {(tab, index) => {
                const active = () => tabs().active() === tab.id
                const title = () => tabs().title(tab)
                onCleanup(() => nodes.delete(tab.id))

                return (
                  <div
                    role="presentation"
                    draggable
                    title={`${title()}\n${tab.directory}`}
                    class="flex h-8 min-w-28 max-w-56 basis-44 shrink items-center rounded-md border transition-colors"
                    classList={{
                      "bg-surface-raised-base text-text-strong": active(),
                      "text-text-weak hover:bg-surface-base-hover": !active(),
                      "border-border-base": active() && state.over !== tab.id,
                      "border-transparent": !active() && state.over !== tab.id,
                      "border-border-focus": state.over === tab.id,
                      "opacity-50": state.drag === tab.id,
                    }}
                    onDragStart={(event) => {
                      if (!event.dataTransfer) return
                      event.dataTransfer.effectAllowed = "move"
                      event.dataTransfer.setData("application/x-opencode-session-tab", tab.id)
                      setState({ drag: tab.id, over: undefined })
                    }}
                    onDragOver={(event) => {
                      if (!state.drag || !event.dataTransfer) return
                      event.preventDefault()
                      event.dataTransfer.dropEffect = "move"
                      setState("over", tab.id)
                    }}
                    onDragLeave={(event) => {
                      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
                        return
                      if (state.over === tab.id) setState("over", undefined)
                    }}
                    onDrop={(event) => {
                      if (!state.drag) return
                      event.preventDefault()
                      event.stopPropagation()
                      if (state.drag !== tab.id) tabs().move(state.drag, index())
                      setState({ drag: undefined, over: undefined })
                    }}
                    onDragEnd={() => setState({ drag: undefined, over: undefined })}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return
                      event.preventDefault()
                      close(tab.id)
                    }}
                  >
                    <button
                      ref={(node) => nodes.set(tab.id, node)}
                      type="button"
                      role="tab"
                      id={`session-tab-${tab.id}`}
                      aria-selected={active()}
                      aria-controls={`session-view-${tab.id}`}
                      tabIndex={active() || (!tabs().active() && index() === 0) ? 0 : -1}
                      class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-12-medium outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
                      onClick={() => tabs().select(tab.id)}
                      onKeyDown={(event) => {
                        if (event.defaultPrevented || event.isComposing) return
                        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
                        if (!["ArrowLeft", "ArrowRight", "Home", "End", "Delete"].includes(event.key)) return
                        event.preventDefault()
                        event.stopPropagation()
                        if (event.key === "Delete") {
                          close(tab.id)
                          return
                        }

                        const all = tabs().all()
                        const target =
                          event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? all.length - 1
                              : (index() + (event.key === "ArrowRight" ? 1 : -1) + all.length) % all.length
                        const next = all[target]
                        if (!next) return
                        tabs().select(next.id)
                        nodes.get(next.id)?.focus({ preventScroll: true })
                      }}
                    >
                      <Show when={tabs().busy(tab)}>
                        <span class="shrink-0" aria-hidden="true">
                          <Spinner class="size-3 text-icon-base" />
                        </span>
                        <span class="sr-only">{language.t("session.tabs.busy")} </span>
                      </Show>
                      <span class="truncate">{title()}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={language.t("session.tabs.close", { title: title() })}
                      title={language.t("session.tabs.close", { title: title() })}
                      class="mr-0.5 flex size-6 shrink-0 items-center justify-center rounded text-icon-weak hover:bg-surface-base-hover hover:text-icon-base outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
                      onClick={() => close(tab.id)}
                    >
                      <Icon name="close" size="small" />
                    </button>
                  </div>
                )
              }}
            </For>
          </div>
          <button
            ref={plus}
            type="button"
            aria-label={language.t("session.tabs.new")}
            title={language.t("session.tabs.new")}
            class="flex size-8 shrink-0 items-center justify-center rounded-md text-icon-base hover:bg-surface-base-hover outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
            onClick={() =>
              tabs().new(
                tabs()
                  .all()
                  .find((tab) => tab.id === tabs().active())?.directory ?? decode64(params.dir),
              )
            }
          >
            <Icon name="plus" size="small" />
          </button>
        </div>
      )}
    </Show>
  )
}
