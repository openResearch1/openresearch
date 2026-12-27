import { describe, expect, test } from "bun:test"
import {
  canDisposeDirectory,
  estimateRootSessionTotal,
  loadRootSessionsWithFallback,
  pickDirectoriesToEvict,
} from "./global-sync"

describe("pickDirectoriesToEvict", () => {
  test("keeps pinned stores and evicts idle stores", () => {
    const now = 5_000
    const picks = pickDirectoriesToEvict({
      stores: ["a", "b", "c", "d"],
      state: new Map([
        ["a", { lastAccessAt: 1_000 }],
        ["b", { lastAccessAt: 4_900 }],
        ["c", { lastAccessAt: 4_800 }],
        ["d", { lastAccessAt: 3_000 }],
      ]),
      pins: new Set(["a"]),
      max: 2,
      ttl: 1_500,
      now,
    })

    expect(picks).toEqual(["d", "c"])
  })
})

describe("loadRootSessionsWithFallback", () => {
  test("uses limited roots query when supported", async () => {
    const calls: Array<{ directory: string; roots: true; limit?: number }> = []

    const result = await loadRootSessionsWithFallback({
      directory: "dir",
      limit: 10,
      list: async (query) => {
        calls.push(query)
        return { data: [] }
      },
    })

    expect(result.data).toEqual([])
    expect(result.limited).toBe(true)
    expect(calls).toEqual([{ directory: "dir", roots: true, limit: 10 }])
  })

  test("does not treat a server-default page as a full fetch after a limited-query failure", async () => {
    const calls: Array<{ directory: string; roots: true; limit?: number }> = []
    const state = { failed: true }
    const input = {
      directory: "dir",
      limit: 10000,
      list: async (query: { directory: string; roots: true; limit?: number }) => {
        calls.push(query)
        if (query.limit && state.failed) throw new Error("temporarily unavailable")
        return {
          data: Array.from({ length: 100 }, (_, index) => ({
            id: `session-${index}`,
            slug: `session-${index}`,
            projectID: "project",
            directory: "dir",
            title: "Session",
            version: "1",
            time: { created: 1, updated: 1 },
          })),
        }
      },
    }

    await expect(loadRootSessionsWithFallback(input)).rejects.toThrow("temporarily unavailable")
    expect(calls).toEqual([{ directory: "dir", roots: true, limit: 10000 }])
    state.failed = false
    const result = await loadRootSessionsWithFallback(input)
    expect(result.data).toHaveLength(100)
    expect(result.limit).toBe(10000)
    expect(result.limited).toBe(true)
    expect(calls).toEqual([
      { directory: "dir", roots: true, limit: 10000 },
      { directory: "dir", roots: true, limit: 10000 },
    ])
  })
})

describe("estimateRootSessionTotal", () => {
  test("uses raw saturation when archived sessions occupy a full response", () => {
    expect(estimateRootSessionTotal({ count: 2, rawCount: 10, limit: 10, limited: true })).toBe(3)
    expect(estimateRootSessionTotal({ count: 0, rawCount: 10, limit: 10, limited: true })).toBe(1)
    expect(estimateRootSessionTotal({ count: 2, rawCount: 9, limit: 10, limited: true })).toBe(2)
    expect(estimateRootSessionTotal({ count: 2, rawCount: 10, limit: 10, limited: false })).toBe(2)
  })
  test("keeps exact total for full fetches", () => {
    expect(estimateRootSessionTotal({ count: 42, limit: 10, limited: false })).toBe(42)
  })

  test("marks has-more for full-limit limited fetches", () => {
    expect(estimateRootSessionTotal({ count: 10, limit: 10, limited: true })).toBe(11)
  })

  test("keeps exact total when limited fetch is under limit", () => {
    expect(estimateRootSessionTotal({ count: 9, limit: 10, limited: true })).toBe(9)
  })
})

describe("canDisposeDirectory", () => {
  test("rejects pinned or inflight directories", () => {
    expect(
      canDisposeDirectory({
        directory: "dir",
        hasStore: true,
        pinned: true,
        booting: false,
        loadingSessions: false,
      }),
    ).toBe(false)
    expect(
      canDisposeDirectory({
        directory: "dir",
        hasStore: true,
        pinned: false,
        booting: true,
        loadingSessions: false,
      }),
    ).toBe(false)
    expect(
      canDisposeDirectory({
        directory: "dir",
        hasStore: true,
        pinned: false,
        booting: false,
        loadingSessions: true,
      }),
    ).toBe(false)
  })

  test("accepts idle unpinned directory store", () => {
    expect(
      canDisposeDirectory({
        directory: "dir",
        hasStore: true,
        pinned: false,
        booting: false,
        loadingSessions: false,
      }),
    ).toBe(true)
  })
})
