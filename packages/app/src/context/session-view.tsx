import { useParams, useSearchParams } from "@solidjs/router"
import { createContext, useContext, type Accessor, type ParentProps } from "solid-js"

export type SessionView = {
  id: string
  active: Accessor<boolean>
  promote: (href: string) => void
}

const Context = createContext<SessionView>()

export function SessionViewProvider(props: ParentProps<{ value: SessionView }>) {
  return <Context.Provider value={props.value}>{props.children}</Context.Provider>
}

export function useSessionView() {
  return useContext(Context)
}

export function useSessionActive() {
  return useSessionView()?.active ?? (() => true)
}

// Draft IDs are storage identities only, never backend session IDs.
export function useSessionScope() {
  const params = useParams()
  const [search] = useSearchParams()
  return () => params.id || (typeof search.draft === "string" ? `draft-${search.draft}` : undefined)
}
