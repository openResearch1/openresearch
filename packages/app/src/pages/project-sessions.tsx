import { createEffect, createMemo, For, on, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"

import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Spinner } from "@opencode-ai/ui/spinner"
import { base64Encode } from "@opencode-ai/util/encode"

import { DialogSelectServer } from "@/components/dialog-select-server"
import { useCommand } from "@/context/command"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useProjectNavigation } from "@/context/project-navigation"
import { useServer } from "@/context/server"
import { useSessionTabs } from "@/context/session-tabs"
import { displayName } from "./layout/helpers"
import { ProjectIcon } from "./layout/sidebar-items"

export default function ProjectSessions() {
  const nav = useProjectNavigation()
  const layout = useLayout()
  const sync = useGlobalSync()
  const language = useLanguage()
  const command = useCommand()
  const dialog = useDialog()
  const server = useServer()
  const tabs = useSessionTabs()
  const [state, setState] = createStore({ query: "" })
  let input: HTMLInputElement | undefined

  const projects = createMemo(() => {
    const open = layout.projects.list()
    const roots = new Set(open.map((project) => project.worktree))
    return [
      ...open,
      ...sync.data.project
        .filter((project) => !roots.has(project.worktree))
        .sort((a, b) => (b.time.updated ?? b.time.created) - (a.time.updated ?? a.time.created))
        .map((project) => ({ ...project, expanded: false })),
    ]
  })

  createEffect(
    on(
      () => nav.project()?.worktree,
      () => setState("query", ""),
    ),
  )

  command.register("project.sessions", () => [
    {
      id: "file.open",
      title: language.t("project.sessions.search"),
      category: language.t("command.category.session"),
      keybind: "mod+p",
      onSelect: () => {
        input?.focus()
        input?.select()
      },
    },
    {
      id: "session.new",
      title: language.t("command.session.new"),
      category: language.t("command.category.session"),
      keybind: "mod+shift+s",
      disabled: !nav.project() || !tabs,
      onSelect: () => {
        const directory = nav.project()?.worktree
        if (directory) tabs?.new(directory)
      },
    },
  ])

  return (
    <section
      data-page="project-sessions"
      aria-label={language.t("project.sessions.title")}
      class="mx-auto grid h-full min-h-0 w-full max-w-[1200px] min-w-0 grid-cols-1 grid-rows-[auto_auto_minmax(0,1fr)] gap-y-4 overflow-hidden px-3 py-4 md:grid-cols-[220px_minmax(0,1fr)] md:grid-rows-[auto_minmax(0,1fr)] md:gap-x-8 md:gap-y-6 md:px-6 md:py-8"
    >
      <h1 class="sr-only">{language.t("project.sessions.title")}</h1>
      <div role="search" class="min-w-0 md:col-start-2 md:row-start-1">
        <div class="flex h-10 min-w-0 items-center gap-2 rounded-lg border border-border-weak-base bg-surface-base px-3 focus-within:border-border-active">
          <Icon name="magnifying-glass" class="text-icon-weak" />
          <input
            ref={input}
            type="search"
            autocomplete="off"
            spellcheck={false}
            aria-label={language.t("project.sessions.search")}
            placeholder={language.t("project.sessions.search")}
            class="h-full min-w-0 flex-1 bg-transparent text-14-regular text-text-strong outline-none placeholder:text-text-weak [&::-webkit-search-cancel-button]:appearance-none"
            value={state.query}
            onInput={(event) => setState("query", event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !state.query) return
              event.preventDefault()
              event.stopPropagation()
              setState("query", "")
            }}
          />
          <Show
            when={state.query}
            fallback={
              <kbd class="hidden shrink-0 text-12-regular text-text-weaker md:block">
                {command.keybind("file.open")}
              </kbd>
            }
          >
            <IconButton
              icon="close-small"
              variant="ghost"
              aria-label={language.t("project.sessions.search.clear")}
              onClick={() => {
                setState("query", "")
                input?.focus()
              }}
            />
          </Show>
        </div>
      </div>

      <nav
        aria-label={language.t("project.sessions.projects")}
        class="flex min-h-0 min-w-0 flex-col gap-2 md:col-start-1 md:row-start-1 md:row-span-2 md:gap-4"
      >
        <div class="flex h-10 shrink-0 items-center justify-between gap-2 px-2">
          <h2 class="text-14-medium text-text-strong">{language.t("project.sessions.projects")}</h2>
          <IconButton
            icon="folder-add-left"
            variant="ghost"
            aria-label={language.t("command.project.open")}
            title={language.t("command.project.open")}
            data-action="project-open"
            onClick={nav.open}
          />
        </div>
        <ul class="flex min-h-0 min-w-0 gap-1 overflow-x-auto overscroll-contain pb-1 md:flex-1 md:flex-col md:overflow-x-hidden md:overflow-y-auto md:pb-0">
          <For
            each={projects()}
            fallback={
              <li class="px-2 py-3 text-12-regular text-text-weak">{language.t("project.sessions.projects.empty")}</li>
            }
          >
            {(project) => (
              <li class="min-w-0 shrink-0">
                <button
                  type="button"
                  data-action="project-select"
                  data-project={base64Encode(project.worktree)}
                  aria-current={nav.project()?.worktree === project.worktree ? "page" : undefined}
                  title={project.worktree}
                  class="flex max-w-[220px] items-center gap-2.5 rounded-lg p-2 text-left transition-colors hover:bg-surface-base-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-active md:w-full md:max-w-none"
                  classList={{ "bg-surface-base-active": nav.project()?.worktree === project.worktree }}
                  onClick={() => nav.select(project.worktree)}
                >
                  <ProjectIcon project={project} />
                  <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span class="truncate text-14-medium text-text-strong">
                      {displayName(project) || project.worktree}
                    </span>
                    <span class="hidden truncate text-12-regular text-text-weak md:block">
                      {sync.data.path.home ? project.worktree.replace(sync.data.path.home, "~") : project.worktree}
                    </span>
                  </span>
                </button>
              </li>
            )}
          </For>
        </ul>
        <div class="flex min-w-0 shrink-0 items-center gap-1 border-t border-border-weaker-base pt-2 md:flex-wrap md:pt-3">
          <Button
            variant="ghost"
            class="min-w-0 flex-1 justify-start px-2 text-text-weak md:basis-full"
            aria-label={`${language.t("dialog.server.title")}: ${server.name}`}
            title={server.name}
            onClick={() => dialog.show(() => <DialogSelectServer />)}
          >
            <span
              aria-hidden="true"
              class="size-1.5 shrink-0 rounded-full"
              classList={{
                "bg-icon-success-base": server.healthy() === true,
                "bg-icon-critical-base": server.healthy() === false,
                "bg-border-weak-base": server.healthy() === undefined,
              }}
            />
            <span class="truncate text-12-regular">{server.name}</span>
            <Icon name="chevron-down" size="small" class="text-icon-weak" />
          </Button>
          <Button
            variant="ghost"
            icon="settings-gear"
            class="shrink-0 px-2 text-text-weak"
            aria-label={language.t("sidebar.settings")}
            title={language.t("sidebar.settings")}
            onClick={nav.settings}
          >
            <span class="hidden text-12-regular md:inline">{language.t("sidebar.settings")}</span>
          </Button>
          <Button
            variant="ghost"
            icon="help"
            class="shrink-0 px-2 text-text-weak"
            aria-label={language.t("sidebar.help")}
            title={language.t("sidebar.help")}
            onClick={nav.help}
          >
            <span class="hidden text-12-regular md:inline">{language.t("sidebar.help")}</span>
          </Button>
        </div>
      </nav>

      <div class="flex min-h-0 min-w-0 flex-col overflow-hidden md:col-start-2 md:row-start-2">
        <Show
          when={nav.project()}
          fallback={
            <div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-8 md:px-8">
              <div class="my-auto flex flex-col items-start gap-4">
                <Icon name="folder" size="large" class="text-icon-weak" />
                <div class="flex max-w-sm flex-col gap-2">
                  <h2 class="text-20-medium text-text-strong">{language.t("project.sessions.select")}</h2>
                  <p class="text-14-regular text-text-weak">{language.t("project.sessions.select.description")}</p>
                </div>
                <Button icon="folder-add-left" onClick={nav.open}>
                  {language.t("command.project.open")}
                </Button>
              </div>
            </div>
          }
        >
          <Suspense
            fallback={
              <div
                role="status"
                class="flex min-h-0 flex-1 items-center justify-center gap-2 text-13-regular text-text-weak"
              >
                <Spinner class="size-4" />
                {language.t("common.loading")}
              </div>
            }
          >
            <nav.Panel project={nav.project()} page query={state.query} />
          </Suspense>
        </Show>
      </div>
    </section>
  )
}
