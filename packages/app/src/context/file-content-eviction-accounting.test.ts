import { afterEach, describe, expect, test } from "bun:test"
import {
  createFileContentCache,
  evictContentLru,
  getFileContentBytesTotal,
  getFileContentEntryCount,
  removeFileContentBytes,
  resetFileContentLru,
  setFileContentBytes,
  touchFileContent,
} from "./file/content-cache"

describe("file content eviction accounting", () => {
  afterEach(() => {
    resetFileContentLru()
  })

  test("updates byte totals incrementally for set, overwrite, remove, and reset", () => {
    setFileContentBytes("a", 10)
    setFileContentBytes("b", 15)
    expect(getFileContentBytesTotal()).toBe(25)
    expect(getFileContentEntryCount()).toBe(2)

    setFileContentBytes("a", 5)
    expect(getFileContentBytesTotal()).toBe(20)
    expect(getFileContentEntryCount()).toBe(2)

    touchFileContent("a")
    expect(getFileContentBytesTotal()).toBe(20)

    removeFileContentBytes("b")
    expect(getFileContentBytesTotal()).toBe(5)
    expect(getFileContentEntryCount()).toBe(1)

    resetFileContentLru()
    expect(getFileContentBytesTotal()).toBe(0)
    expect(getFileContentEntryCount()).toBe(0)
  })

  test("evicts by entry cap using LRU order", () => {
    for (const i of Array.from({ length: 41 }, (_, n) => n)) {
      setFileContentBytes(`f-${i}`, 1)
    }

    const evicted: string[] = []
    evictContentLru(undefined, (path) => evicted.push(path))

    expect(evicted).toEqual(["f-0"])
    expect(getFileContentEntryCount()).toBe(40)
    expect(getFileContentBytesTotal()).toBe(40)
  })

  test("evicts by byte cap while preserving protected entries", () => {
    const chunk = 8 * 1024 * 1024
    setFileContentBytes("a", chunk)
    setFileContentBytes("b", chunk)
    setFileContentBytes("c", chunk)

    const evicted: string[] = []
    evictContentLru(new Set(["a"]), (path) => evicted.push(path))

    expect(evicted).toEqual(["b"])
    expect(getFileContentEntryCount()).toBe(2)
    expect(getFileContentBytesTotal()).toBe(chunk * 2)
  })

  test("isolates accounting, reset, and eviction between provider caches with the same paths", () => {
    const first = createFileContentCache()
    const second = createFileContentCache()
    first.set("shared.ts", 10)
    second.set("shared.ts", 20)
    first.reset()
    expect(first.bytes()).toBe(0)
    expect(second.bytes()).toBe(20)
    expect(second.has("shared.ts")).toBe(true)

    Array.from({ length: 40 }, (_, index) => first.set(`file-${index}`, 1))
    first.set("shared.ts", 10)
    const evicted: string[] = []
    first.evict(undefined, (path) => evicted.push(path))
    expect(evicted).toEqual(["file-0"])
    expect(first.size()).toBe(40)
    expect(first.bytes()).toBe(49)
    expect(second.size()).toBe(1)
    expect(second.bytes()).toBe(20)
  })

  test("touch promotes only that cache's entry in LRU order", () => {
    const cache = createFileContentCache()
    Array.from({ length: 41 }, (_, index) => cache.set(`file-${index}`, 1))
    cache.touch("file-0")
    const evicted: string[] = []
    cache.evict(undefined, (path) => evicted.push(path))
    expect(evicted).toEqual(["file-1"])
    expect(cache.bytes()).toBe(40)
    expect(cache.has("file-0")).toBe(true)
  })

  test("ignores missing protected paths and terminates when only oversized protected content remains", () => {
    const cache = createFileContentCache()
    cache.set("keep", 21 * 1024 * 1024)
    cache.set("drop", 1)
    const evicted: string[] = []
    cache.evict(new Set(["keep", "missing"]), (path) => evicted.push(path))
    expect(evicted).toEqual(["drop"])
    expect(cache.size()).toBe(1)
    expect(cache.bytes()).toBe(21 * 1024 * 1024)
  })
})
