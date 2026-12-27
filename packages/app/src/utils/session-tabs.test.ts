import { describe, expect, test } from "bun:test"

import { base64Encode } from "@opencode-ai/util/encode"

import {
  restoreSessionTabs,
  SESSION_VIEW_LIMIT,
  sessionTabHref,
  sessionTabKey,
  sessionTabRoute,
  warmSessionTabs,
} from "./session-tabs"

const directory = "/work/project"
const prefix = `/${base64Encode(directory)}/session`

describe("session tab routes", () => {
  test("round-trips directory and draft identities without inventing a backend session ID", () => {
    const draft = "draft /?#&+"
    expect(sessionTabRoute(sessionTabHref(directory, draft))).toMatchObject({
      directory,
      draft,
      session: undefined,
      href: `${prefix}?draft=draft+%2F%3F%23%26%2B`,
    })
    expect(sessionTabRoute(`${prefix}?draft=`)?.draft).toBeUndefined()
    expect(sessionTabRoute(prefix)).toMatchObject({ directory, session: undefined, draft: undefined })
  })

  test("retains query and hash but removes every one-shot prompt from persistence", () => {
    expect(sessionTabRoute(`${prefix}/session-a/?prompt=secret&draft=ignored&x=1&prompt=other#message-a`)).toEqual({
      directory,
      session: "session-a",
      draft: undefined,
      href: `${prefix}/session-a/?draft=ignored&x=1#message-a`,
    })
  })

  test.each([
    "",
    "/",
    "https://example.com/session/a",
    "//example.com/session/a",
    "/\\[",
    `/\\example.com/${base64Encode(directory)}/session/a`,
    "relative/session/a",
    "/!!!/session/a",
    `/${base64Encode(directory)}/settings`,
    `${prefix}/a/extra`,
  ])("ignores non-session or invalid routes: %s", (href) => {
    expect(sessionTabRoute(href)).toBeUndefined()
  })

  test("keys distinguish workspaces and drafts, ignore session draft queries, and cannot collide on separators", () => {
    expect(sessionTabKey({ directory, session: "a", draft: "ignored" })).toBe(
      sessionTabKey({ directory, session: "a" }),
    )
    expect(sessionTabKey({ directory, draft: "a" })).not.toBe(sessionTabKey({ directory, session: "a" }))
    expect(sessionTabKey({ directory, draft: "a" })).not.toBe(sessionTabKey({ directory, draft: "b" }))
    expect(sessionTabKey({ directory, session: "a" })).not.toBe(
      sessionTabKey({ directory: `${directory}/other`, session: "a" }),
    )
    expect(sessionTabKey({ directory: "a/b", session: "c" })).not.toBe(
      sessionTabKey({ directory: "a", session: "b/c" }),
    )
  })

  test("ownership keys group descendants without changing their route identity", () => {
    const route = sessionTabRoute(`${prefix}/grand?mode=diff#message`)!
    expect(route.session).toBe("grand")
    expect(sessionTabKey({ ...route, root: "a" })).toBe(sessionTabKey({ directory, session: "a" }))
    expect(sessionTabKey({ directory, session: "child", root: "a" })).toBe(sessionTabKey({ ...route, root: "a" }))
    expect(sessionTabKey({ ...route, root: "a" })).not.toBe(sessionTabKey({ ...route, root: "b" }))
    expect(sessionTabKey({ directory, draft: "a", root: "ignored" })).toBe(sessionTabKey({ directory, draft: "a" }))
  })
})

describe("warm session tabs", () => {
  test("updates LRU order immutably and evicts only the least recently selected view", () => {
    const hot = Object.freeze(["a", "b", "c"])
    expect(warmSessionTabs(hot, "b", 3)).toEqual(["b", "a", "c"])
    expect(warmSessionTabs(hot, "d", 3)).toEqual(["d", "a", "b"])
    expect(hot).toEqual(["a", "b", "c"])
    expect(warmSessionTabs(hot, "a", 0)).toEqual([])
  })

  test("bounds the default resident set while retaining the selected view exactly once", () => {
    const hot = Array.from({ length: SESSION_VIEW_LIMIT }, (_, index) => String(index))
    expect(warmSessionTabs(hot, "new")).toEqual(["new", ...hot.slice(0, -1)])
    expect(warmSessionTabs(["a", "b", "a"], "a")).toEqual(["a", "b"])
  })
})

describe("restoring session tabs", () => {
  test("round-trips agent models, per-model variants, explicit Default and initialization on the top tab", () => {
    const selection = {
      agent: "plan",
      model: {
        build: { providerID: "fixture", modelID: "one" },
        plan: { providerID: "fixture", modelID: "two" },
      },
      variant: { "fixture/one": "high", "fixture/two": null },
      initialized: true,
    }
    const restored = restoreSessionTabs({
      all: [{ id: "owner", root: "a", href: `${prefix}/child`, title: "Root A", selection }],
    })
    expect(restored.all[0]).toMatchObject({ id: "owner", root: "a", session: "child", selection })
    expect(restoreSessionTabs(JSON.parse(JSON.stringify(restored)))).toEqual(restored)
    expect(restored.all[0].selection?.variant).toHaveProperty("fixture/two", null)
  })

  test("fills missing selection fields without initializing a restored fallback or inventing legacy selection", () => {
    const restored = restoreSessionTabs({
      all: [
        { id: "legacy", href: `${prefix}/a` },
        { id: "empty", href: `${prefix}/b`, selection: {} },
        { id: "partial", href: `${prefix}/c`, selection: { variant: { "fixture/one": null } } },
      ],
    })
    expect(restored.all[0]).not.toHaveProperty("selection")
    expect(restored.all[1].selection).toEqual({ model: {}, variant: {}, initialized: false })
    expect(restored.all[2].selection).toEqual({ model: {}, variant: { "fixture/one": null }, initialized: false })
    expect(restoreSessionTabs(JSON.parse(JSON.stringify(restored)))).toEqual(restored)
  })

  test.each(
    [
      null,
      "invalid",
      [],
      { agent: 1 },
      { model: null },
      { model: { build: { providerID: "fixture" } } },
      { model: { build: { providerID: "fixture", modelID: 1 } } },
      { variant: { "fixture/one": false } },
      { variant: { "fixture/one": {} } },
      { initialized: "true" },
    ].map((selection) => ({ selection })),
  )("drops only corrupt selection metadata: %j", ({ selection }) => {
    const tab = { id: "owner", root: "a", href: `${prefix}/child?mode=diff#message`, title: "Root A" }
    const draft = { id: "draft", href: sessionTabHref(directory, "unsent"), title: "Unsent" }
    const input = {
      all: [
        { ...tab, selection },
        { ...draft, selection },
      ],
    }
    const original = structuredClone(input)
    expect(restoreSessionTabs(input)).toEqual(restoreSessionTabs({ all: [tab, draft] }))
    expect(input).toEqual(original)
  })

  test("preserves root ownership and the displayed descendant while coalescing known duplicates", () => {
    const restored = restoreSessionTabs({
      all: [
        { id: "owner", root: "a", session: "forged", href: `${prefix}/grand?prompt=secret#message`, title: "Root A" },
        { id: "child", root: "a", href: `${prefix}/child` },
        { id: "legacy-root", href: `${prefix}/a` },
        { id: "other", root: "a", href: `/${base64Encode("/other")}/session/child` },
        { id: "draft", root: "a", href: sessionTabHref(directory, "a") },
      ],
    })
    expect(restored.all.map((tab) => tab.id)).toEqual(["owner", "other", "draft"])
    expect(restored.all[0]).toMatchObject({
      root: "a",
      session: "grand",
      href: `${prefix}/grand#message`,
      title: "Root A",
    })
    expect(restored.all[2].root).toBeUndefined()
    expect(restoreSessionTabs(JSON.parse(JSON.stringify(restored)))).toEqual(restored)
  })

  test.each([null, 1, "", "bad root", "../a", {}])("discards invalid persisted root metadata: %j", (root) => {
    const restored = restoreSessionTabs({ all: [{ id: "tab", root, href: `${prefix}/child` }] })
    expect(restored.all[0].root).toBeUndefined()
    expect(restored.all[0].session).toBe("child")
  })

  test.each([undefined, null, 1, "tabs", [], {}, { all: null }, { all: {} }].map((value) => ({ value })))(
    "rejects corrupt containers: %j",
    (input) => {
      expect(restoreSessionTabs(input.value)).toEqual({ all: [] })
    },
  )

  test("validates entries, deduplicates IDs and identities, and derives metadata from sanitized routes", () => {
    const input = {
      all: [
        null,
        false,
        {},
        { id: 1, href: prefix },
        { id: "", href: prefix },
        { id: "bad id", href: prefix },
        { id: "bad-url", href: "https://example.com/session/a" },
        { id: "bad-href", href: {} },
        { id: "tab-a", href: `${prefix}/a?prompt=secret#message`, directory: "/forged", session: "forged", title: "A" },
        { id: "duplicate-session", href: `${prefix}/a?x=1` },
        { id: "tab-a", href: `${prefix}/b` },
        { id: "tab-b", href: `${prefix}/b`, title: 42 },
        { id: "draft-a", href: sessionTabHref(directory, "a") },
        { id: "duplicate-draft", href: `${sessionTabHref(directory, "a")}#different` },
        { id: "draft-b", href: sessionTabHref(directory, "b") },
      ],
    }
    const original = structuredClone(input)
    const restored = restoreSessionTabs(input)
    expect(restored.all.map((tab) => tab.id)).toEqual(["tab-a", "tab-b", "draft-a", "draft-b"])
    expect(restored.all[0]).toEqual({
      id: "tab-a",
      directory,
      session: "a",
      draft: undefined,
      href: `${prefix}/a#message`,
      title: "A",
    })
    expect(restored.all[1].title).toBeUndefined()
    expect(input).toEqual(original)
    expect(restoreSessionTabs(restored)).toEqual(restored)
  })

  test("discards malformed URLs without losing valid entries after them", () => {
    expect(
      restoreSessionTabs({
        all: [
          { id: "corrupt", href: "/\\[" },
          { id: "valid", href: `${prefix}/a` },
        ],
      }).all.map((tab) => tab.id),
    ).toEqual(["valid"])
  })

  test("restores a promoted tab identity without retaining stale draft metadata or merging other drafts", () => {
    const other = "/work/other"
    const restored = restoreSessionTabs({
      all: [
        { id: "promoted", href: `/${base64Encode(other)}/session/session-a`, directory, draft: "a" },
        { id: "draft-a", href: sessionTabHref(directory, "a") },
        { id: "draft-b", href: sessionTabHref(directory, "b") },
        { id: "other-draft-a", href: sessionTabHref(other, "a") },
      ],
    })
    expect(restored.all.map((tab) => tab.id)).toEqual(["promoted", "draft-a", "draft-b", "other-draft-a"])
    expect(restored.all[0]).toMatchObject({ id: "promoted", directory: other, session: "session-a", draft: undefined })
    expect(new Set(restored.all.map(sessionTabKey)).size).toBe(4)
    expect(restoreSessionTabs(JSON.parse(JSON.stringify(restored)))).toEqual(restored)
  })
})
