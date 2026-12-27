import { createContext, useContext, type Accessor, type Component, type ParentProps } from "solid-js"

import type { LocalProject } from "./layout"

export type ProjectPanelProps = {
  project: LocalProject | undefined
  mobile?: boolean
  merged?: boolean
  page?: boolean
  query?: string
}

export type ProjectNavigation = {
  project: Accessor<LocalProject | undefined>
  select: (directory: string) => void
  open: () => void
  settings: () => void
  help: () => void
  Panel: Component<ProjectPanelProps>
}

const Context = createContext<ProjectNavigation>()

export function ProjectNavigationProvider(props: ParentProps<{ value: ProjectNavigation }>) {
  return <Context.Provider value={props.value}>{props.children}</Context.Provider>
}

export function useProjectNavigation() {
  const value = useContext(Context)
  if (!value) throw new Error("ProjectNavigationProvider is missing")
  return value
}
