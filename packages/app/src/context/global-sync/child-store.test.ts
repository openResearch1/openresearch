import { describe, expect, test } from "bun:test"
import { createRoot, getOwner } from "solid-js"
import { createStore } from "solid-js/store"
import type { State } from "./types"
import { createChildStoreManager } from "./child-store"
import { createSessionPins } from "./session-cache"

const child = () => createStore({} as State)

describe("createChildStoreManager", () => {
  test("session pins protect their directory until the last view releases it", () => {
    createRoot((dispose) => {
      const owner = getOwner()
      if (!owner) throw new Error("owner required")
      const manager = createChildStoreManager({
        owner,
        isBooting: () => false,
        isLoadingSessions: () => false,
        onBootstrap() {},
        onDispose() {},
      })
      manager.children["/one"] = child()
      const sessions = createSessionPins(manager)
      const first = sessions.pin("/one", "ses_1")
      const second = sessions.pin("/one", "ses_1")
      manager.children["/two"] = child()
      const other = sessions.pin("/two", "ses_1")
      const sibling = sessions.pin("/one", "ses_2")

      expect(sessions.preserve("/one")).toEqual(["ses_1", "ses_2"])
      expect(sessions.preserve("/missing")).toEqual([])
      sessions.preserve("/one").pop()
      expect(sessions.preserve("/one")).toEqual(["ses_1", "ses_2"])
      expect(manager.disposeDirectory("/one")).toBe(false)

      first()
      first()
      expect(sessions.preserve("/one")).toEqual(["ses_1", "ses_2"])
      expect(manager.disposeDirectory("/one")).toBe(false)
      second()
      expect(sessions.preserve("/one")).toEqual(["ses_2"])
      expect(manager.disposeDirectory("/one")).toBe(false)
      sibling()
      expect(sessions.preserve("/one")).toEqual([])
      expect(manager.disposeDirectory("/one")).toBe(true)
      expect(sessions.preserve("/two")).toEqual(["ses_1"])
      expect(manager.disposeDirectory("/two")).toBe(false)
      other()
      expect(manager.disposeDirectory("/two")).toBe(true)
      dispose()
    })
  })

  test("does not evict the active directory during mark", () => {
    const owner = createRoot((dispose) => {
      const current = getOwner()
      dispose()
      return current
    })
    if (!owner) throw new Error("owner required")

    const manager = createChildStoreManager({
      owner,
      isBooting: () => false,
      isLoadingSessions: () => false,
      onBootstrap() {},
      onDispose() {},
    })

    Array.from({ length: 30 }, (_, index) => `/pinned-${index}`).forEach((directory) => {
      manager.children[directory] = child()
      manager.pin(directory)
    })

    const directory = "/active"
    manager.children[directory] = child()
    manager.mark(directory)

    expect(manager.children[directory]).toBeDefined()
  })
})
