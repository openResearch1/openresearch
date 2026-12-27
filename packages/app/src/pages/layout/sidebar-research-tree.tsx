import { createEffect, createMemo, createResource, For, on, onCleanup, Show, type Accessor, type JSX } from "solid-js"
import { useParams } from "@solidjs/router"
import { createStore, reconcile } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { Collapsible } from "@opencode-ai/ui/collapsible"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { type Session } from "@opencode-ai/sdk/v2/client"
import type { ResearchProjectSessionTreeResponse } from "@opencode-ai/sdk/v2"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { NewSessionItem, SessionItem, SessionLoadError, SessionSkeleton } from "./sidebar-items"
import type { WorkspaceSidebarContext } from "./sidebar-workspace"
import { showToast } from "@opencode-ai/ui/toast"
import { filter, hydrate, invalidate, research, windowed } from "./sidebar-sessions"

type TreeAtom = ResearchProjectSessionTreeResponse["atoms"][number]

export function ResearchSessionTree(props: {
  slug: Accessor<string>
  mobile?: boolean
  ctx: WorkspaceSidebarContext
  showNew: Accessor<boolean>
  loading: Accessor<boolean>
  failed?: boolean
  sessions: Accessor<Session[]>
  records?: Accessor<Session[]>
  children: Accessor<Map<string, string[]>>
  hasMore: Accessor<boolean>
  loadMore: () => Promise<void>
  researchProjectId: string
  directory: string
}): JSX.Element {
  const language = useLanguage()
  const globalSDK = useGlobalSDK()
  const globalSync = useGlobalSync()
  const params = useParams()

  const client = createMemo(() => globalSDK.createClient({ directory: props.directory, throwOnError: false }))

  const [state, setState] = createStore({
    version: 0,
    atoms: undefined as boolean | undefined,
    exporting: false,
    limit: 100,
  })
  createEffect(
    on(
      () => [props.directory, props.ctx.query?.()],
      () => setState("limit", 100),
    ),
  )

  const [tree, { refetch }] = createResource(
    () => ({ rpId: props.researchProjectId, directory: props.directory, _v: state.version }),
    ({ rpId }) => research(client().research.project.sessionTree({ researchProjectId: rpId })),
  )

  const ids = createMemo(() => {
    const data = tree()?.data
    if (!data) return []
    return [
      ...new Set(
        [
          ...data.controllerSessionIds,
          ...data.atomSessionIds,
          ...data.expSessionIds,
          ...data.atoms.flatMap((atom) => [atom.session_id, ...atom.experiments.map((exp) => exp.exp_session_id)]),
        ].filter((id): id is string => !!id),
      ),
    ]
  })
  createEffect(() => {
    const directory = props.directory
    const release = ids().map((id) => globalSync.session.pin(directory, id))
    onCleanup(() => release.forEach((release) => release()))
  })
  const unavailable = new Set<string>()
  const revisions = new Map<string, number>()
  let version = 0
  onCleanup(() => version++)
  const [metadata, { refetch: reload }] = createResource(
    () => !props.loading() && tree()?.data && { ids: ids(), directory: props.directory },
    (input) => {
      const token = ++version
      const [store, set] = globalSync.child(input.directory, { bootstrap: false })
      const sdk = client()
      return hydrate({
        ids: input.ids,
        records: () => store.session,
        get: (id) => sdk.session.get({ sessionID: id }),
        merge: (sessions) =>
          set(
            "session",
            reconcile(
              [...store.session, ...sessions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
              { key: "id" },
            ),
          ),
        revision: (id) => revisions.get(`${input.directory}\n${id}`) ?? 0,
        active: () => version === token,
        unavailable,
      })
    },
  )

  // Refetch when session count changes (new atom/experiment session created)
  createEffect(
    on(
      () => (props.records?.() ?? props.sessions()).length,
      () => setState("version", (v) => v + 1),
      { defer: true },
    ),
  )

  // Listen for research.atoms.updated events
  createEffect(() => {
    const directory = props.directory
    const unsub = globalSDK.event.on(directory, (event) => {
      invalidate({ directory, event, revisions, unavailable })
      if (event.type === "research.atoms.updated") {
        setState("version", (v) => v + 1)
      }
    })
    onCleanup(unsub)
  })

  const groups = createMemo(() => {
    const data = tree()?.data
    if (!data) return
    return filter({
      tree: data,
      sessions: props.sessions(),
      records: props.records?.() ?? globalSync.peek(props.directory)?.session ?? props.sessions(),
      query: props.ctx.query?.(),
    })
  })
  const controllerSessions = createMemo(() => groups()?.controllers ?? [])
  const normalSessions = createMemo(() => groups()?.conversations ?? [])
  const atoms = createMemo(() => groups()?.atoms ?? [])
  const sessionMap = createMemo(() => groups()?.records ?? new Map<string, Session>())
  const visible = createMemo(() => {
    const data = groups()
    return data ? windowed(data, props.ctx.page?.() ? state.limit : Infinity) : undefined
  })

  // session ID → atom_id mapping for locate
  const sessionToAtomId = createMemo(() => {
    const map = new Map<string, string>()
    for (const atom of tree()?.data?.atoms ?? []) {
      if (atom.session_id) map.set(atom.session_id, atom.atom_id)
      for (const exp of atom.experiments) {
        if (exp.exp_session_id) map.set(exp.exp_session_id, atom.atom_id)
      }
    }
    return map
  })

  // Which atom the current session belongs to
  const activeAtomId = createMemo(() => {
    const id = params.id
    return id ? sessionToAtomId().get(id) : undefined
  })

  // Level 1 atoms collapsible: auto-expand when current session is in tree, user toggle takes priority
  const atomsOpen = createMemo(
    () => !!props.ctx.query?.().trim() || (state.atoms ?? (!!props.ctx.page?.() || !!activeAtomId())),
  )
  // Reset user override when active atom changes
  createEffect(on(activeAtomId, () => setState("atoms", undefined), { defer: true }))

  const handleExport = async () => {
    if (state.exporting) return
    setState("exporting", true)
    try {
      const res = await client().research.project.export({ researchProjectId: props.researchProjectId } as any)
      const data = res.data as { zip_path: string; zip_name: string; size: number } | undefined
      if (data) {
        showToast({
          title: language.t("research.export.success"),
          description: `${data.zip_name} (${(data.size / 1024 / 1024).toFixed(2)} MB)`,
          variant: "success",
        })
      }
    } catch (err) {
      showToast({
        title: language.t("research.export.failed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "error",
      })
    } finally {
      setState("exporting", false)
    }
  }

  return (
    <nav class="flex flex-col gap-1 px-3">
      {/* Export button */}
      <div class="flex items-center justify-between px-2 pt-2 pb-1">
        <div class="text-11-regular text-text-weak uppercase tracking-wider">
          {language.t("sidebar.research.project")}
        </div>
        <Tooltip value={language.t("research.export.tooltip")} placement="top">
          <IconButton
            icon="download"
            variant="ghost"
            size="small"
            class="size-5"
            onClick={handleExport}
            disabled={state.exporting}
            aria-label={language.t("research.export.button")}
          />
        </Tooltip>
      </div>

      <Show when={props.showNew()}>
        <NewSessionItem
          slug={props.slug()}
          mobile={props.mobile}
          sidebarExpanded={props.ctx.sidebarExpanded}
          clearHoverProjectSoon={props.ctx.clearHoverProjectSoon}
          setHoverSession={props.ctx.setHoverSession}
        />
      </Show>
      <Show when={props.loading() || tree.loading || metadata.loading}>
        <SessionSkeleton />
      </Show>
      <Show when={tree()?.error}>
        {(error) => <SessionLoadError error={error()} retry={refetch} loading={tree.loading} />}
      </Show>
      <Show when={metadata()?.error}>
        {(error) => <SessionLoadError error={error()} retry={reload} loading={metadata.loading} />}
      </Show>
      <Show when={metadata()?.unavailable.length}>
        <div role="status" class="px-2 py-2 text-12-regular text-text-weak break-words">
          {language.t("common.requestFailed")}: {metadata()?.unavailable.slice(0, 100).join(", ")}
        </div>
      </Show>

      <Show when={tree()?.data}>
        <div class="flex items-center justify-between px-2 pt-2 pb-1">
          <div class="text-11-regular text-text-weak uppercase tracking-wider">
            {language.t("sidebar.research.controllers")}
            <Show when={props.ctx.page?.()}>{` (${controllerSessions().length}${props.hasMore() ? "+" : ""})`}</Show>
          </div>
        </div>
        <For each={visible()?.controllers}>
          {(session) => (
            <SessionItem
              session={session}
              slug={props.slug()}
              mobile={props.mobile}
              popover={!props.ctx.page?.()}
              children={props.children()}
              sidebarExpanded={props.ctx.sidebarExpanded}
              sidebarHovering={props.ctx.sidebarHovering}
              nav={props.ctx.nav}
              hoverSession={props.ctx.hoverSession}
              setHoverSession={props.ctx.setHoverSession}
              clearHoverProjectSoon={props.ctx.clearHoverProjectSoon}
              prefetchSession={props.ctx.prefetchSession}
              archiveSession={props.ctx.archiveSession}
            />
          )}
        </For>

        {/* Level 1: Normal Conversations - always expanded */}
        <Show when={props.ctx.page?.() || normalSessions().length > 0}>
          <div class="flex items-center justify-between px-2 pt-2 pb-1">
            <div class="text-11-regular text-text-weak uppercase tracking-wider">
              {language.t("sidebar.research.conversations")}
              <Show when={props.ctx.page?.()}>{` (${normalSessions().length}${props.hasMore() ? "+" : ""})`}</Show>
            </div>
            <Tooltip value={language.t("command.session.viewArchived")} placement="top">
              <IconButton
                icon="archive"
                variant="ghost"
                size="small"
                class="size-5"
                onClick={() => props.ctx.showArchivedSessionsDialog(props.directory)}
                aria-label={language.t("command.session.viewArchived")}
              />
            </Tooltip>
          </div>
          <For each={visible()?.conversations}>
            {(session) => (
              <SessionItem
                session={session}
                slug={props.slug()}
                mobile={props.mobile}
                popover={!props.ctx.page?.()}
                children={props.children()}
                sidebarExpanded={props.ctx.sidebarExpanded}
                sidebarHovering={props.ctx.sidebarHovering}
                nav={props.ctx.nav}
                hoverSession={props.ctx.hoverSession}
                setHoverSession={props.ctx.setHoverSession}
                clearHoverProjectSoon={props.ctx.clearHoverProjectSoon}
                prefetchSession={props.ctx.prefetchSession}
                archiveSession={props.ctx.archiveSession}
              />
            )}
          </For>
        </Show>

        {/* Level 1: Atoms list - collapsible */}
        <Show when={atoms().length > 0}>
          <Collapsible
            variant="ghost"
            class="shrink-0"
            open={atomsOpen()}
            onOpenChange={(open) => setState("atoms", open)}
          >
            <div class="px-0 py-1">
              <Collapsible.Trigger class="flex items-center justify-between w-full px-2 py-1 rounded-md hover:bg-surface-raised-base-hover">
                <div class="flex items-center gap-1 min-w-0 flex-1">
                  <span class="text-11-regular text-text-weak uppercase tracking-wider">
                    {language.t("sidebar.research.atoms")} ({atoms().length})
                  </span>
                </div>
              </Collapsible.Trigger>
            </div>
            <Collapsible.Content>
              <div class="flex flex-col gap-0.5">
                <For each={visible()?.atoms}>
                  {(atom) => (
                    <AtomGroup
                      atom={atom}
                      partial={atom.partial}
                      slug={props.slug}
                      mobile={props.mobile}
                      ctx={props.ctx}
                      sessionMap={sessionMap}
                      childrenMap={props.children}
                      activeAtomId={activeAtomId}
                      activeSessionId={() => params.id}
                    />
                  )}
                </For>
              </div>
            </Collapsible.Content>
          </Collapsible>
        </Show>
        <Show
          when={
            props.ctx.page?.() &&
            !props.failed &&
            !props.loading() &&
            !tree.loading &&
            !metadata.loading &&
            !metadata()?.error &&
            !metadata()?.unavailable.length &&
            !controllerSessions().length &&
            !normalSessions().length &&
            !atoms().length
          }
        >
          <div class="px-2 py-3 text-14-regular text-text-weak">
            {language.t(props.ctx.query?.().trim() ? "project.sessions.noResults" : "project.sessions.empty")}
          </div>
        </Show>
      </Show>
      <Show when={visible()?.more || props.hasMore()}>
        <Button
          variant="ghost"
          class="w-full justify-start text-14-regular text-text-weak pl-9 pr-10"
          size="large"
          disabled={!visible()?.more && props.loading()}
          data-action="session-load-more"
          data-source={visible()?.more ? "cache" : "server"}
          onClick={(event: MouseEvent) => {
            ;(event.currentTarget as HTMLButtonElement).blur()
            if (visible()?.more) {
              setState("limit", (limit) => limit + 100)
              return
            }
            void props.loadMore()
          }}
        >
          {language.t("common.loadMore")}
        </Button>
      </Show>
    </nav>
  )
}

function AtomGroup(props: {
  atom: TreeAtom
  partial?: boolean
  slug: Accessor<string>
  mobile?: boolean
  ctx: WorkspaceSidebarContext
  sessionMap: Accessor<Map<string, Session>>
  childrenMap: Accessor<Map<string, string[]>>
  activeAtomId: Accessor<string | undefined>
  activeSessionId: Accessor<string | undefined>
}): JSX.Element {
  const language = useLanguage()
  const atomSession = createMemo(() =>
    props.atom.session_id ? props.sessionMap().get(props.atom.session_id) : undefined,
  )

  const expSessions = createMemo(() =>
    props.atom.experiments
      .map((exp) => ({ exp, session: exp.exp_session_id ? props.sessionMap().get(exp.exp_session_id) : undefined }))
      .filter((item) => item.session || props.ctx.page?.()),
  )

  const hasContent = createMemo(() => !!atomSession() || expSessions().length > 0)

  // Auto-expand this atom group when the current session belongs to it
  const isActiveGroup = createMemo(() => props.activeAtomId() === props.atom.atom_id)
  const [state, setState] = createStore({ open: undefined as boolean | undefined })
  const open = createMemo(() => !!props.ctx.query?.().trim() || (state.open ?? isActiveGroup()))
  createEffect(on(isActiveGroup, () => setState("open", undefined), { defer: true }))

  return (
    <Collapsible variant="ghost" class="shrink-0 pl-2" open={open()} onOpenChange={(open) => setState("open", open)}>
      <div class="py-0.5">
        <Collapsible.Trigger class="flex items-center justify-between w-full px-2 py-1 rounded-md hover:bg-surface-raised-base-hover">
          <div class="flex items-center gap-1.5 min-w-0 flex-1">
            <Icon name="atom" size="small" class="text-icon-base shrink-0" />
            <span class="text-13-medium text-text-base min-w-0 truncate">{props.atom.atom_name}</span>
          </div>
        </Collapsible.Trigger>
      </div>
      <Collapsible.Content>
        <div class="flex flex-col gap-0.5 pl-2">
          <Show when={!hasContent() && !props.partial}>
            <div class="px-2 py-1 text-12-regular text-text-weak">{language.t("project.sessions.empty")}</div>
          </Show>

          {/* Level 3: Atom session */}
          <Show when={atomSession()} keyed>
            {(session) => (
              <AtomSessionItem
                session={session}
                slug={props.slug()}
                mobile={props.mobile}
                icon="atom"
                ctx={props.ctx}
                childrenMap={props.childrenMap}
                active={() => props.activeSessionId() === session.id}
              />
            )}
          </Show>

          {/* Level 3: Experiment sessions */}
          <For each={expSessions()}>
            {(item) => (
              <Show
                when={item.session}
                keyed
                fallback={
                  <div class="flex items-center gap-2 px-2 py-1 text-12-regular text-text-weak">
                    <Icon name="experiment" size="small" />
                    <span class="min-w-0 truncate">{item.exp.exp_name}</span>
                  </div>
                }
              >
                {(session) => (
                  <AtomSessionItem
                    session={session}
                    slug={props.slug()}
                    mobile={props.mobile}
                    icon="experiment"
                    ctx={props.ctx}
                    childrenMap={props.childrenMap}
                    active={() => props.activeSessionId() === session.id}
                  />
                )}
              </Show>
            )}
          </For>
        </div>
      </Collapsible.Content>
    </Collapsible>
  )
}

function AtomSessionItem(props: {
  session: Session
  slug: string
  mobile?: boolean
  icon: "atom" | "experiment"
  ctx: WorkspaceSidebarContext
  childrenMap: Accessor<Map<string, string[]>>
  active: Accessor<boolean>
}): JSX.Element {
  let el: HTMLDivElement | undefined

  // Scroll into view when this item becomes the active session
  createEffect(() => {
    if (props.active() && el) {
      requestAnimationFrame(() => el!.scrollIntoView({ block: "nearest", behavior: "smooth" }))
    }
  })

  return (
    <div ref={el} class="flex items-center gap-0">
      <div class="shrink-0 size-5 flex items-center justify-center">
        <Icon name={props.icon} size="small" class="text-icon-weak" />
      </div>
      <div class="flex-1 min-w-0">
        <SessionItem
          session={props.session}
          slug={props.slug}
          mobile={props.mobile}
          popover={!props.ctx.page?.()}
          dense
          children={props.childrenMap()}
          sidebarExpanded={props.ctx.sidebarExpanded}
          sidebarHovering={props.ctx.sidebarHovering}
          nav={props.ctx.nav}
          hoverSession={props.ctx.hoverSession}
          setHoverSession={props.ctx.setHoverSession}
          clearHoverProjectSoon={props.ctx.clearHoverProjectSoon}
          prefetchSession={props.ctx.prefetchSession}
          archiveSession={props.ctx.archiveSession}
        />
      </div>
    </div>
  )
}
