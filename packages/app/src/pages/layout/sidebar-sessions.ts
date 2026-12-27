import type { Event, ResearchProjectSessionTreeResponse, Session } from "@opencode-ai/sdk/v2/client"

import { SESSION_RECENT_LIMIT } from "@/context/global-sync/types"

export async function research<T>(
  request: Promise<{ data?: T; error?: unknown; response?: Response }>,
  optional = false,
) {
  return request
    .then((result) => {
      if (optional && result.response?.status === 404) return { data: undefined, error: undefined }
      if (!result.response?.ok || result.error || !result.data) {
        return { data: undefined, error: result.error ?? new Error(result.response?.statusText || "Request failed") }
      }
      return { data: result.data, error: undefined }
    })
    .catch((error: unknown) => ({ data: undefined, error: error ?? new Error("Request failed") }))
}

export async function expand(input: {
  load: () => Promise<boolean>
  limit: () => number
  set: (limit: number) => void
  step?: number
}) {
  // Finish a sidebar/bootstrap request before raising the shared limit, or its small
  // response can be cached as if it had already fetched the larger overview limit.
  if (!(await input.load())) throw new Error("Failed to load sessions")
  // Overview search starts with 10,000 root metadata records plus global-sync's
  // recent-session buffer. Keep manual pagination beyond this bound; no messages.
  input.set(input.step === undefined ? Math.max(input.limit(), 10000) : input.limit() + input.step)
  if (!(await input.load())) throw new Error("Failed to load sessions")
}

export function more(store: { session: Session[]; sessionTotal: number; sessionMore?: boolean; limit: number }) {
  // A saturated response reports a lower bound, not an exact total. Pinned
  // sessions outside that response must not hide the remaining pages.
  return (
    store.sessionMore ||
    store.sessionTotal > store.limit + SESSION_RECENT_LIMIT ||
    store.sessionTotal > store.session.filter((session) => !session.parentID && !session.time.archived).length
  )
}

export function filter(input: {
  tree: ResearchProjectSessionTreeResponse
  sessions: Session[]
  records: Session[]
  query?: string
}) {
  const query = input.query?.trim().toLocaleLowerCase() ?? ""
  const matches = (value: string) => value.toLocaleLowerCase().includes(query)
  const records = new Map(
    [...input.sessions, ...input.records]
      .filter((session) => !session.time.archived && !session.collabPeer)
      .map((session) => [session.id, session]),
  )
  const controllers = new Set(input.tree.controllerSessionIds)
  const grouped = new Set([
    ...input.tree.controllerSessionIds,
    ...input.tree.atomSessionIds,
    ...input.tree.expSessionIds,
    ...input.tree.atoms.flatMap((atom) => [atom.session_id, ...atom.experiments.map((exp) => exp.exp_session_id)]),
  ])
  return {
    records,
    controllers: [...records.values()].filter((session) => controllers.has(session.id) && matches(session.title)),
    conversations: input.sessions.filter(
      (session) => !session.parentID && records.has(session.id) && !grouped.has(session.id) && matches(session.title),
    ),
    atoms: input.tree.atoms.flatMap((atom) => {
      if (!query || matches(atom.atom_name)) return [atom]
      const session = atom.session_id ? records.get(atom.session_id) : undefined
      const own = session && matches(session.title)
      const experiments = atom.experiments.filter((exp) => {
        const session = exp.exp_session_id ? records.get(exp.exp_session_id) : undefined
        return matches(exp.exp_name) || (session && matches(session.title))
      })
      if (!own && !experiments.length) return []
      return [{ ...atom, session_id: own ? atom.session_id : null, experiments }]
    }),
  }
}

export function windowed(input: ReturnType<typeof filter>, limit: number) {
  const controllers = input.controllers.slice(0, limit)
  const conversations = input.conversations.slice(0, Math.max(0, limit - controllers.length))
  let remaining = Math.max(0, limit - controllers.length - conversations.length)
  const atoms: Array<ResearchProjectSessionTreeResponse["atoms"][number] & { partial?: boolean }> = []
  for (const atom of input.atoms) {
    if (!remaining) break
    remaining--
    const id = remaining > 0 ? atom.session_id : null
    if (id) remaining--
    const experiments = atom.experiments.slice(0, remaining)
    remaining -= experiments.length
    atoms.push(
      id !== atom.session_id || experiments.length < atom.experiments.length
        ? { ...atom, session_id: id, experiments, partial: true }
        : atom,
    )
  }
  return {
    controllers,
    conversations,
    atoms,
    more:
      controllers.length < input.controllers.length ||
      conversations.length < input.conversations.length ||
      atoms.length < input.atoms.length ||
      atoms.some((atom) => atom.partial),
  }
}

export function invalidate(input: {
  directory: string
  event: Event
  revisions: Map<string, number>
  unavailable: Set<string>
}) {
  const event = input.event
  if (event.type !== "session.created" && event.type !== "session.updated" && event.type !== "session.deleted") return
  const id = event.properties.info.id
  const key = `${input.directory}\n${id}`
  input.revisions.set(key, (input.revisions.get(key) ?? 0) + 1)
  if (event.type === "session.deleted" || event.properties.info.time.archived) {
    input.unavailable.add(id)
    return
  }
  input.unavailable.delete(id)
}

export async function hydrate(input: {
  ids: string[]
  records: () => Session[]
  get: (id: string) => Promise<{ data?: Session; error?: unknown; response?: Response }>
  merge: (sessions: Session[]) => void
  revision: (id: string) => number
  active: () => boolean
  unavailable: Set<string>
}) {
  const known = new Set(input.records().map((session) => session.id))
  const missing = [...new Set(input.ids)].filter((id) => !known.has(id) && !input.unavailable.has(id))
  const loaded: Array<{ id: string; data?: Session; error?: unknown; revision: number }> = []
  const errors: unknown[] = []
  // Bound concurrent metadata requests. Never hydrate messages, including for
  // tree-linked children that the roots-only session list cannot return.
  for (let offset = 0; offset < missing.length && input.active(); offset += 8) {
    await Promise.all(
      missing.slice(offset, offset + 8).map(async (id) => {
        const revision = input.revision(id)
        const result = await research(input.get(id), true)
        if (!input.active()) return
        loaded.push({ id, ...result, revision })
      }),
    )
  }
  if (input.active()) {
    const current = new Set(input.records().map((session) => session.id))
    // Do not overwrite newer events or resurrect a session deleted while its
    // metadata request was in flight. Known archived metadata is never fetched.
    const sessions = loaded.flatMap((item) => {
      if (current.has(item.id) || input.unavailable.has(item.id)) return []
      if (input.revision(item.id) !== item.revision) {
        errors.push(new Error(`Session metadata changed while loading: ${item.id}. Try again.`))
        return []
      }
      if (item.error) {
        errors.push(item.error)
        return []
      }
      if (!item.data || item.data.time.archived) {
        input.unavailable.add(item.id)
        return []
      }
      return [item.data]
    })
    if (sessions.length) input.merge(sessions)
  }
  return { error: errors[0], unavailable: input.ids.filter((id) => input.unavailable.has(id)) }
}
