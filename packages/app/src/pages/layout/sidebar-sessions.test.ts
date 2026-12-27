import { describe, expect, test } from "bun:test"

import {
  createOpencodeClient,
  type Event,
  type ResearchProjectSessionTreeResponse,
  type Session,
} from "@opencode-ai/sdk/v2/client"

import { SESSION_RECENT_LIMIT } from "@/context/global-sync/types"
import { sortedRootSessions } from "./helpers"
import { expand, filter, hydrate, invalidate, more, research, windowed } from "./sidebar-sessions"

const session = (id: string, title: string, parentID?: string): Session => ({
  id,
  title,
  parentID,
  directory: "/project",
  slug: id,
  projectID: "project",
  version: "1",
  time: { created: 1, updated: 1 },
})

const tree: ResearchProjectSessionTreeResponse = {
  controllerSessionIds: ["controller"],
  atomSessionIds: ["atom-session"],
  expSessionIds: ["exp-session", "other-exp-session"],
  atoms: [
    {
      atom_id: "atom",
      atom_name: "Diffusion models",
      atom_type: "idea",
      atom_evidence_status: "pending",
      session_id: "atom-session",
      experiments: [
        { exp_id: "exp", exp_name: "Learning rate sweep", exp_session_id: "exp-session", status: "done" },
        { exp_id: "other-exp", exp_name: "Baseline", exp_session_id: "other-exp-session", status: "pending" },
        { exp_id: "pending", exp_name: "Unstarted trial", exp_session_id: null, status: "pending" },
      ],
    },
    {
      atom_id: "empty",
      atom_name: "Empty idea",
      atom_type: "idea",
      atom_evidence_status: "pending",
      session_id: null,
      experiments: [],
    },
  ],
}

const records = [
  session("controller", "Planning controller"),
  ...Array.from({ length: 12 }, (_, index) => session(`normal-${index}`, `Conversation ${index}`)),
  session("atom-session", "Architecture notes", "controller"),
  session("exp-session", "Optimizer diagnostics", "atom-session"),
  session("other-exp-session", "Control run", "atom-session"),
  session("child", "Unrelated subagent", "normal-0"),
]
const sessions = sortedRootSessions({ session: records, path: { directory: "/project" } }, 120_000)

describe("sidebar session hierarchy", () => {
  test("keeps the original groups and sorted roots when no search is active", () => {
    const result = filter({ tree, sessions, records, query: "  " })
    expect(result.controllers.map((session) => session.id)).toEqual(["controller"])
    expect(result.conversations).toEqual(sessions.filter((session) => session.id !== "controller"))
    expect(result.atoms).toEqual(tree.atoms)
  })

  test("matches atom names before filtering session titles and keeps all their experiments", () => {
    const result = filter({ tree, sessions, records, query: "  DIFFUSION  " })
    expect(result.controllers).toEqual([])
    expect(result.conversations).toEqual([])
    expect(result.atoms).toEqual([tree.atoms[0]])
    expect(result.records.get(result.atoms[0].session_id!)?.title).toBe("Architecture notes")
    expect(result.records.get(result.atoms[0].experiments[0].exp_session_id!)?.title).toBe("Optimizer diagnostics")
  })

  test("keeps parent atoms when experiment names match", () => {
    const result = filter({ tree, sessions, records, query: "learning RATE" })
    expect(result.atoms).toEqual([{ ...tree.atoms[0], session_id: null, experiments: [tree.atoms[0].experiments[0]] }])
    expect(result.conversations).toEqual([])
  })

  test("matches child experiment session titles without promoting subagents to conversations", () => {
    const result = filter({ tree, sessions, records, query: "diagnostics" })
    expect(result.atoms[0].atom_id).toBe("atom")
    expect(result.atoms[0].experiments.map((exp) => exp.exp_session_id)).toEqual(["exp-session"])
    expect(result.records.get("exp-session")?.parentID).toBe("atom-session")
    expect(result.conversations).toEqual([])
    expect(filter({ tree, sessions, records, query: "subagent" }).atoms).toEqual([])
    expect(filter({ tree, sessions, records, query: "subagent" }).conversations).toEqual([])
  })

  test("matches atom session titles using all stored metadata, not only roots", () => {
    const result = filter({ tree, sessions, records, query: "architecture" })
    expect(result.atoms).toEqual([{ ...tree.atoms[0], experiments: [] }])
    expect(result.records.get("atom-session")?.parentID).toBe("controller")
  })

  test("finds conversation titles beyond the first five and searches controller titles", () => {
    expect(
      filter({ tree, sessions, records, query: "conversation 11" }).conversations.map((session) => session.id),
    ).toEqual(["normal-11"])
    expect(filter({ tree, sessions, records, query: "planning" }).controllers.map((session) => session.id)).toEqual([
      "controller",
    ])
  })

  test("keeps matching atoms and experiments that do not have sessions yet", () => {
    expect(filter({ tree, sessions, records, query: "empty idea" }).atoms).toEqual([tree.atoms[1]])
    expect(filter({ tree, sessions, records, query: "unstarted" }).atoms).toEqual([
      { ...tree.atoms[0], session_id: null, experiments: [tree.atoms[0].experiments[2]] },
    ])
  })

  test("does not duplicate tree-linked roots in conversations", () => {
    const roots = records.map((session) => ({ ...session, parentID: undefined }))
    const result = filter({ tree, sessions: roots, records: roots })
    expect(
      result.conversations.some((session) => ["controller", "atom-session", "exp-session"].includes(session.id)),
    ).toBe(false)
    expect(result.controllers).toHaveLength(1)
  })

  test("ignores archived sessions and collaboration peers even if tree IDs still reference them", () => {
    const hidden = records.map((session) => ({ ...session, time: { ...session.time, archived: 2 } }))
    const result = filter({ tree, sessions: hidden, records: hidden, query: "diagnostics" })
    expect(result.records.size).toBe(0)
    expect(result.controllers).toEqual([])
    expect(result.conversations).toEqual([])
    expect(result.atoms).toEqual([])
    expect(filter({ tree, sessions: [], records: [{ ...records[0], collabPeer: true }] }).controllers).toEqual([])
  })

  test("returns empty results without mutating the original tree or sessions", () => {
    const before = structuredClone({ tree, records })
    const result = filter({ tree, sessions, records, query: "no such title" })
    expect(result.controllers).toEqual([])
    expect(result.conversations).toEqual([])
    expect(result.atoms).toEqual([])
    expect({ tree, records }).toEqual(before)
  })
})

describe("sidebar research responses", () => {
  test("only a missing project lookup gracefully falls back to ordinary sessions", async () => {
    const result = { error: { data: { message: "Not found" } }, response: new Response(null, { status: 404 }) }
    expect(await research(Promise.resolve(result), true)).toEqual({ data: undefined, error: undefined })
    expect((await research(Promise.resolve(result))).error).toEqual(result.error)
  })

  test("retains server and network failures for visible retry states", async () => {
    const error = new Error("Connection lost")
    expect((await research(Promise.reject(error), true)).error).toBe(error)
    expect((await research(Promise.resolve({ error }), true)).error).toBe(error)
    expect(
      (await research(Promise.resolve({ response: new Response(null, { status: 500 }) }), true)).error,
    ).toBeInstanceOf(Error)
  })

  test("a successful retry returns data rather than empty error groups", async () => {
    expect(await research(Promise.resolve({ data: tree, response: new Response() }))).toEqual({
      data: tree,
      error: undefined,
    })
  })
})

describe("sidebar overview metadata pagination", () => {
  test("keeps pagination reachable when pinned roots exceed the estimated total", () => {
    const records = Array.from({ length: SESSION_RECENT_LIMIT + 10 }, (_, index) => session(`${index}`, "Pinned"))
    expect(more({ session: records, sessionTotal: SESSION_RECENT_LIMIT + 6, limit: 5 })).toBe(true)
  })

  test("bases pagination on unfiltered root metadata, not search matches or visible peers", () => {
    const records = [session("normal", "Conversation"), { ...session("peer", "Peer"), collabPeer: true }]
    expect(more({ session: records, sessionTotal: 2, limit: 10000 })).toBe(false)
    expect(more({ session: [...records, session("child", "Subagent", "normal")], sessionTotal: 3, limit: 10000 })).toBe(
      true,
    )
  })

  test("waits for an in-flight small request before increasing the shared limit", async () => {
    const pending = Promise.withResolvers<void>()
    const state = { limit: 5 }
    const limits: number[] = []
    const loading = expand({
      load: async () => {
        limits.push(state.limit)
        await pending.promise
        return true
      },
      limit: () => state.limit,
      set: (limit) => {
        state.limit = limit
      },
    })
    expect(state.limit).toBe(5)
    expect(limits).toEqual([5])
    pending.resolve()
    await loading
    expect(limits).toEqual([5, 10000])
    expect(state.limit).toBe(10000)
  })

  test("preserves larger caches and keeps page and desktop pagination beyond the initial bound", async () => {
    const state = { limit: 10100 }
    const limits: number[] = []
    const input = {
      load: async () => {
        limits.push(state.limit)
        return true
      },
      limit: () => state.limit,
      set: (limit: number) => {
        state.limit = limit
      },
    }
    await expand(input)
    expect(state.limit).toBe(10100)
    await expand({ ...input, step: 50 })
    expect(state.limit).toBe(10150)
    await expand({ ...input, step: 5 })
    expect(state.limit).toBe(10155)
    expect(limits).toEqual([10100, 10100, 10100, 10150, 10150, 10155])
  })

  test("keeps an archived-heavy saturated response reachable despite pinned roots", () => {
    expect(more({ session: records, sessionTotal: 2, sessionMore: true, limit: 10000 })).toBe(true)
  })

  test("reports initial metadata failures and retries without pretending the empty cache is complete", async () => {
    const state = { limit: 5, success: false }
    const input = {
      load: async () => state.success,
      limit: () => state.limit,
      set: (limit: number) => {
        state.limit = limit
      },
    }
    await expect(expand(input)).rejects.toThrow("Failed to load sessions")
    expect(state.limit).toBe(5)
    state.success = true
    await expand(input)
    expect(state.limit).toBe(10000)
  })

  test("reports failure after increasing the limit and retries that page without incrementing again", async () => {
    const state = { limit: 10000, success: false }
    const input = {
      load: async () => state.limit === 10000 || state.success,
      limit: () => state.limit,
      set: (limit: number) => {
        state.limit = limit
      },
    }
    await expect(expand({ ...input, step: 50 })).rejects.toThrow("Failed to load sessions")
    expect(state.limit).toBe(10050)
    state.success = true
    await expand({ ...input, step: 0 })
    expect(state.limit).toBe(10050)
  })
})

describe("sidebar render windows", () => {
  test("bounds large root lists without truncating searchable metadata or counts", () => {
    const records = Array.from({ length: 10000 }, (_, index) => session(`normal-${index}`, `Conversation ${index}`))
    const groups = filter({ tree, sessions: records, records })
    expect(windowed(groups, 100).conversations).toHaveLength(100)
    expect(windowed(groups, 100).more).toBe(true)
    expect(windowed(groups, 200).conversations).toHaveLength(200)
    expect(groups.conversations).toHaveLength(10000)
    const found = windowed(filter({ tree, sessions: records, records, query: "Conversation 9999" }), 100)
    expect(found.conversations.map((session) => session.id)).toEqual(["normal-9999"])
    expect(found.more).toBe(false)
  })

  test("shares the row budget across controllers, conversations, atom headings, and experiments", () => {
    const groups = filter({ tree, sessions, records })
    const result = windowed(groups, 16)
    expect(result.controllers).toHaveLength(1)
    expect(result.conversations).toHaveLength(12)
    expect(result.atoms).toHaveLength(1)
    expect(result.atoms[0].session_id).toBe("atom-session")
    expect(result.atoms[0].experiments).toHaveLength(1)
    expect(result.atoms[0].partial).toBe(true)
    expect(result.more).toBe(true)
    expect(windowed(groups, 14).atoms[0].partial).toBe(true)
    expect(windowed(groups, 100).more).toBe(false)
    expect(windowed(groups, Infinity).atoms[0]).toBe(tree.atoms[0])
    expect(windowed(groups, Infinity).atoms.map(({ partial, ...atom }) => atom)).toEqual(tree.atoms)
  })

  test("keeps a name-matched atom and bounds even a very large matching experiment subtree", () => {
    const data = {
      ...tree,
      atoms: [
        {
          ...tree.atoms[0],
          experiments: Array.from({ length: 10000 }, (_, index) => ({
            ...tree.atoms[0].experiments[0],
            exp_id: `exp-${index}`,
          })),
        },
      ],
    }
    const groups = filter({ tree: data, sessions, records, query: "Diffusion" })
    expect(groups.atoms[0].experiments).toHaveLength(10000)
    const result = windowed(groups, 100)
    expect(result.atoms[0].experiments).toHaveLength(98)
    expect(result.atoms[0].partial).toBe(true)
  })
})

describe("sidebar linked-session hydration", () => {
  test("uses the directory client for metadata only, without message requests", async () => {
    const requests: Request[] = []
    const sdk = createOpencodeClient({
      baseUrl: "http://server.test",
      directory: "/project",
      fetch: Object.assign(
        async (request: RequestInfo | URL) => {
          const value = request instanceof Request ? request : new Request(request)
          requests.push(value)
          return Response.json(session("child", "Child experiment", "atom-session"))
        },
        { preconnect() {} },
      ),
    })
    const stored: Session[] = []
    await hydrate({
      ids: ["child"],
      records: () => stored,
      get: (id) => sdk.session.get({ sessionID: id }),
      merge: (sessions) => stored.push(...sessions),
      revision: () => 0,
      active: () => true,
      unavailable: new Set(),
    })
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual(["/session/child"])
    expect(requests[0].headers.get("x-opencode-directory")).toBe("/project")
    expect(stored[0].parentID).toBe("atom-session")
  })

  test("loads cold child metadata, skips known records including archived sessions, and makes titles searchable", async () => {
    const archived = { ...session("archived", "Archived"), time: { created: 1, updated: 1, archived: 2 } }
    const stored = [...sessions, archived]
    const calls: string[] = []
    const result = await hydrate({
      ids: ["controller", "atom-session", "exp-session", "exp-session", "archived"],
      records: () => stored,
      get: async (id) => {
        calls.push(id)
        return { data: records.find((session) => session.id === id), response: new Response() }
      },
      merge: (sessions) => stored.push(...sessions),
      revision: () => 0,
      active: () => true,
      unavailable: new Set(),
    })
    expect(calls).toEqual(["atom-session", "exp-session"])
    expect(result.error).toBeUndefined()
    const found = filter({ tree, sessions, records: stored, query: "diagnostics" })
    expect(found.atoms[0].experiments[0].exp_session_id).toBe("exp-session")
    expect(found.records.get("exp-session")?.parentID).toBe("atom-session")
    expect(found.conversations).toEqual([])
  })

  test("keeps successful metadata when another ID fails, marks 404s unavailable, and retries only failures", async () => {
    const stored: Session[] = []
    const unavailable = new Set<string>()
    const state = { success: false }
    const calls: string[] = []
    const input = {
      ids: ["missing", "archived", "atom-session", "exp-session"],
      records: () => stored,
      get: async (id: string) => {
        calls.push(id)
        if (id === "missing") return { response: new Response(null, { status: 404 }) }
        if (id === "exp-session" && !state.success) return { error: new Error("Offline") }
        return {
          data:
            id === "archived"
              ? { ...session(id, "Archived"), time: { created: 1, updated: 1, archived: 2 } }
              : records.find((session) => session.id === id),
          response: new Response(),
        }
      },
      merge: (sessions: Session[]) => stored.push(...sessions),
      revision: () => 0,
      active: () => true,
      unavailable,
    }
    const result = await hydrate(input)
    expect(result.error).toBeInstanceOf(Error)
    expect(result.unavailable).toEqual(["missing", "archived"])
    expect(stored.map((session) => session.id)).toEqual(["atom-session"])
    state.success = true
    calls.length = 0
    expect((await hydrate(input)).error).toBeUndefined()
    expect(calls).toEqual(["exp-session"])
    expect(stored.map((session) => session.id)).toEqual(["atom-session", "exp-session"])
  })

  test("bounds concurrent metadata requests", async () => {
    const state = { pending: 0, peak: 0 }
    const stored: Session[] = []
    await hydrate({
      ids: Array.from({ length: 27 }, (_, index) => `id-${index}`),
      records: () => stored,
      get: async (id) => {
        state.pending++
        state.peak = Math.max(state.peak, state.pending)
        await new Promise((resolve) => setTimeout(resolve, 0))
        state.pending--
        return { data: session(id, id), response: new Response() }
      },
      merge: (sessions) => stored.push(...sessions),
      revision: () => 0,
      active: () => true,
      unavailable: new Set(),
    })
    expect(state.peak).toBe(8)
    expect(stored).toHaveLength(27)
  })

  test("does not overwrite live metadata, resurrect deleted sessions, or write after disposal", async () => {
    for (const kind of ["updated", "archived", "deleted", "disposed"]) {
      const pending = Promise.withResolvers<{ data: Session; response: Response }>()
      const stored: Session[] = []
      const state = { active: true }
      const revisions = new Map<string, number>()
      const unavailable = new Set<string>()
      const loading = hydrate({
        ids: ["child"],
        records: () => stored,
        get: () => pending.promise,
        merge: (sessions) => stored.push(...sessions),
        revision: (id) => revisions.get(`/project\n${id}`) ?? 0,
        active: () => state.active,
        unavailable,
      })
      if (kind === "updated") stored.push(session("child", "Newer title", "root"))
      if (kind === "archived")
        stored.push({ ...session("child", "Archived"), time: { created: 1, updated: 2, archived: 2 } })
      if (kind !== "disposed")
        invalidate({
          directory: "/project",
          event: {
            type: kind === "deleted" ? "session.deleted" : "session.updated",
            properties: { info: stored[0] ?? session("child", "Old title", "root") },
          },
          revisions,
          unavailable,
        })
      if (kind === "disposed") state.active = false
      pending.resolve({ data: session("child", "Old title", "root"), response: new Response() })
      expect((await loading).error).toBeUndefined()
      expect(stored.some((session) => session.title === "Old title")).toBe(false)
    }
  })

  test("accepts good metadata despite message, status, and other-directory events during the request", async () => {
    const pending = Promise.withResolvers<{ data: Session; response: Response }>()
    const stored: Session[] = []
    const revisions = new Map<string, number>()
    const unavailable = new Set<string>()
    const loading = hydrate({
      ids: ["child"],
      records: () => stored,
      get: () => pending.promise,
      merge: (sessions) => stored.push(...sessions),
      revision: (id) => revisions.get(`/project\n${id}`) ?? 0,
      active: () => true,
      unavailable,
    })
    const events: Event[] = [
      { type: "session.status", properties: { sessionID: "child", status: { type: "busy" } } },
      {
        type: "message.part.delta",
        properties: { sessionID: "child", messageID: "message", partID: "part", field: "text", delta: "streaming" },
      },
    ]
    events.forEach((event) => invalidate({ directory: "/project", event, revisions, unavailable }))
    invalidate({
      directory: "/other",
      event: {
        type: "session.updated",
        properties: { info: { ...session("child", "Elsewhere"), directory: "/other" } },
      },
      revisions,
      unavailable,
    })
    expect(revisions.has("/project\nchild")).toBe(false)
    expect(revisions.get("/other\nchild")).toBe(1)
    pending.resolve({ data: session("child", "Fetched title", "root"), response: new Response() })
    expect((await loading).error).toBeUndefined()
    expect(stored.map((session) => session.title)).toEqual(["Fetched title"])
  })

  test("reports a retryable metadata race when creation or update leaves the record uncached", async () => {
    for (const type of ["session.created", "session.updated"] as const) {
      for (const status of [200, 404]) {
        const pending = Promise.withResolvers<{ data?: Session; response: Response }>()
        const stored: Session[] = []
        const revisions = new Map<string, number>()
        const unavailable = new Set<string>()
        const input = {
          ids: ["child"],
          records: () => stored,
          get: () => pending.promise,
          merge: (sessions: Session[]) => stored.push(...sessions),
          revision: (id: string) => revisions.get(`/project\n${id}`) ?? 0,
          active: () => true,
          unavailable,
        }
        const loading = hydrate(input)
        invalidate({
          directory: "/project",
          event: { type, properties: { info: session("child", "Newer metadata") } },
          revisions,
          unavailable,
        })
        pending.resolve({
          data: status === 200 ? session("child", "Old metadata") : undefined,
          response: new Response(null, { status }),
        })
        const result = await loading
        expect(result.error).toBeInstanceOf(Error)
        expect(String(result.error)).toContain("Session metadata changed while loading: child")
        expect(result.unavailable).toEqual([])
        expect(stored).toEqual([])
        expect(
          (
            await hydrate({
              ...input,
              get: async () => ({ data: session("child", "Newer metadata"), response: new Response() }),
            })
          ).error,
        ).toBeUndefined()
        expect(stored.map((session) => session.title)).toEqual(["Newer metadata"])
      }
    }
  })
})
