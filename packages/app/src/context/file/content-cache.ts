import type { FileContent } from "@opencode-ai/sdk/v2"

const MAX_FILE_CONTENT_ENTRIES = 40
const MAX_FILE_CONTENT_BYTES = 20 * 1024 * 1024

export function approxBytes(content: FileContent) {
  const patchBytes =
    content.patch?.hunks.reduce((sum, hunk) => {
      return sum + hunk.lines.reduce((lineSum, line) => lineSum + line.length, 0)
    }, 0) ?? 0

  return (content.content.length + (content.diff?.length ?? 0) + patchBytes) * 2
}

export function createFileContentCache() {
  const lru = new Map<string, number>()
  let total = 0

  function set(path: string, bytes: number) {
    const prev = lru.get(path)
    if (prev !== undefined) total -= prev
    lru.delete(path)
    lru.set(path, bytes)
    total += bytes
  }

  function touch(path: string, bytes?: number) {
    const prev = lru.get(path)
    if (prev === undefined && bytes === undefined) return
    set(path, bytes ?? prev ?? 0)
  }

  function remove(path: string) {
    const prev = lru.get(path)
    if (prev === undefined) return
    lru.delete(path)
    total -= prev
  }

  return {
    set,
    touch,
    remove,
    reset() {
      lru.clear()
      total = 0
    },
    evict(keep: Set<string> | undefined, evict: (path: string) => void) {
      for (const path of lru.keys()) {
        if (lru.size <= MAX_FILE_CONTENT_ENTRIES && total <= MAX_FILE_CONTENT_BYTES) return
        if (keep?.has(path)) continue
        remove(path)
        evict(path)
      }
    },
    bytes: () => total,
    size: () => lru.size,
    has: (path: string) => lru.has(path),
  }
}

// Retain the standalone accounting API used by existing tests, not by providers.
export const {
  evict: evictContentLru,
  bytes: getFileContentBytesTotal,
  size: getFileContentEntryCount,
  remove: removeFileContentBytes,
  reset: resetFileContentLru,
  set: setFileContentBytes,
  touch: touchFileContent,
} = createFileContentCache()
