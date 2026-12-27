import { createRouter, Route, useLocation } from "@solidjs/router"
import {
  createEffect,
  createMemo,
  ErrorBoundary,
  For,
  onCleanup,
  Show,
  type Component,
  type ParentProps,
} from "solid-js"

import { useSessionTabs } from "@/context/session-tabs"
import { useGlobalSync } from "@/context/global-sync"
import { SessionViewProvider, useSessionView } from "@/context/session-view"
import { useSync } from "@/context/sync"
import { WorkspaceTerminalProvider } from "@/context/terminal"
import DirectoryLayout from "@/pages/directory-layout"
import { ErrorPage } from "@/pages/error"
import { sessionTabRoute } from "@/utils/session-tabs"

export function SessionTabInfo() {
  const tabs = useSessionTabs()
  const view = useSessionView()
  const sync = useSync()
  const global = useGlobalSync()
  const tab = createMemo(() => tabs?.all().find((tab) => tab.id === view?.id))
  createEffect(() => {
    const current = tab()
    const root = current?.root ?? current?.session
    if (!current || !root) return
    onCleanup(global.session.pin(current.directory, root))
  })
  createEffect(() => {
    if (!tabs || !view) return
    const current = tab()
    if (!current?.session) return
    const root = current.root ?? current.session
    tabs.report(
      view.id,
      sync.session.get(root)?.title,
      sync.data.session_status[root]?.type !== undefined && sync.data.session_status[root]?.type !== "idle",
    )
  })
  return null
}

function SessionPanel(props: { id: string; component: Component }) {
  const tabs = useSessionTabs()!
  let mounted = true
  onCleanup(() => (mounted = false))
  const active = () => mounted && tabs.active() === props.id
  // No native event handlers here: only the outer router owns browser history.
  const Router = createRouter({
    get: () => tabs.location(props.id),
    set: () => {},
    init(notify) {
      createEffect(() => notify(tabs.location(props.id)))
      return () => {}
    },
    create(router) {
      onCleanup(
        router.beforeLeave.subscribe({
          location: router.location,
          navigate: router.navigatorFactory(),
          listener(event) {
            event.preventDefault()
            tabs.navigate(props.id, event.to, event.options)
          },
        }),
      )
    },
    utils: { go: (delta) => tabs.navigate(props.id, delta) },
  })

  return (
    <div
      id={`session-view-${props.id}`}
      role="tabpanel"
      aria-labelledby={`session-tab-${props.id}`}
      data-session-view={props.id}
      data-active={active()}
      class="absolute inset-0 size-full"
      style={{ display: active() ? undefined : "none" }}
      inert={!active()}
      aria-hidden={!active()}
    >
      <SessionViewProvider value={{ id: props.id, active, promote: (href) => tabs.promote(props.id, href) }}>
        <ErrorBoundary fallback={(error) => <ErrorPage error={error} />}>
          <Router>
            <Route path="/:dir" component={DirectoryLayout}>
              <Route path="/session/:id?" component={props.component} />
            </Route>
          </Router>
        </ErrorBoundary>
      </SessionViewProvider>
    </div>
  )
}

export function SessionDeck(props: ParentProps<{ component: Component }>) {
  const tabs = useSessionTabs()
  if (!tabs) return props.children
  const location = useLocation()
  const session = createMemo(() => !!sessionTabRoute(location.pathname))
  return (
    <>
      <div class="relative size-full min-h-0" style={{ display: session() ? undefined : "none" }}>
        <WorkspaceTerminalProvider>
          {/* LRU order must not move retained DOM: reparenting resets browser scroll state. */}
          <For each={tabs.hot().toSorted()}>{(id) => <SessionPanel id={id} component={props.component} />}</For>
        </WorkspaceTerminalProvider>
      </div>
      <Show when={!session()}>{props.children}</Show>
    </>
  )
}
