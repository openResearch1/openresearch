import { createStore, type SetStoreFunction } from "solid-js/store"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { batch, createMemo, createRoot, getOwner, onCleanup, runWithOwner } from "solid-js"
import { useParams } from "@solidjs/router"
import type { FileSelection } from "@/context/file"
import { useSessionScope } from "@/context/session-view"
import { Persist, persisted } from "@/utils/persist"
import { checksum } from "@opencode-ai/util/encode"

interface PartBase {
  content: string
  start: number
  end: number
}

export interface TextPart extends PartBase {
  type: "text"
}

export interface FileAttachmentPart extends PartBase {
  type: "file"
  path: string
  selection?: FileSelection
}

export interface AgentPart extends PartBase {
  type: "agent"
  name: string
}

export type AtomKind = "fact" | "method" | "theorem" | "verification"

export interface AtomPart extends PartBase {
  type: "atom"
  atomId: string
  name: string
  atomType: AtomKind
}

export interface TerminalPart extends PartBase {
  type: "terminal"
  ptyID: string
  title: string
  terminalType?: "local" | "remote"
  remoteLabel?: string
}

export interface ImageAttachmentPart {
  type: "image"
  id: string
  filename: string
  mime: string
  dataUrl: string
}

export type ContentPart = TextPart | FileAttachmentPart | AgentPart | AtomPart | TerminalPart | ImageAttachmentPart
export type Prompt = ContentPart[]
export type InlinePart = Exclude<ContentPart, ImageAttachmentPart>

export type FileContextItem = {
  type: "file"
  path: string
  selection?: FileSelection
  comment?: string
  commentID?: string
  commentOrigin?: "review" | "file"
  preview?: string
}

export type ContextItem = FileContextItem

export const DEFAULT_PROMPT: Prompt = [{ type: "text", content: "", start: 0, end: 0 }]

function isSelectionEqual(a?: FileSelection, b?: FileSelection) {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.startLine === b.startLine && a.startChar === b.startChar && a.endLine === b.endLine && a.endChar === b.endChar
  )
}

function isPartEqual(partA: ContentPart, partB: ContentPart) {
  switch (partA.type) {
    case "text":
      return partB.type === "text" && partA.content === partB.content
    case "file":
      return partB.type === "file" && partA.path === partB.path && isSelectionEqual(partA.selection, partB.selection)
    case "agent":
      return partB.type === "agent" && partA.name === partB.name
    case "atom":
      return (
        partB.type === "atom" &&
        partA.atomId === partB.atomId &&
        partA.name === partB.name &&
        partA.atomType === partB.atomType
      )
    case "terminal":
      return (
        partB.type === "terminal" &&
        partA.ptyID === partB.ptyID &&
        partA.title === partB.title &&
        partA.terminalType === partB.terminalType &&
        partA.remoteLabel === partB.remoteLabel
      )
    case "image":
      return partB.type === "image" && partA.id === partB.id
  }
}

export function isPromptEqual(promptA: Prompt, promptB: Prompt): boolean {
  if (promptA.length !== promptB.length) return false
  for (let i = 0; i < promptA.length; i++) {
    if (!isPartEqual(promptA[i], promptB[i])) return false
  }
  return true
}

function cloneSelection(selection?: FileSelection) {
  if (!selection) return undefined
  return { ...selection }
}

function clonePart(part: ContentPart): ContentPart {
  if (part.type === "text") return { ...part }
  if (part.type === "image") return { ...part }
  if (part.type === "agent") return { ...part }
  if (part.type === "atom") return { ...part }
  if (part.type === "terminal") return { ...part }
  return {
    ...part,
    selection: cloneSelection(part.selection),
  }
}

function length(prompt: Prompt) {
  return prompt.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0)
}

function range(part: InlinePart, start: number): InlinePart {
  return { ...part, start, end: start + part.content.length }
}

function text(content: string, start: number): TextPart {
  return { type: "text", content, start, end: start + content.length }
}

function insertPart(prompt: Prompt, part: InlinePart, cursor: number | undefined) {
  const images = prompt.filter((item): item is ImageAttachmentPart => item.type === "image")
  const inline = prompt.filter((item): item is InlinePart => item.type !== "image")
  const pos = Math.max(0, Math.min(cursor ?? length(inline), length(inline)))
  const next: InlinePart[] = []
  let offset = 0
  let nextCursor = 0
  let inserted = false

  const push = (item: InlinePart) => {
    if (item.type === "text" && item.content.length === 0) return
    const value = range(item, offset)
    next.push(value)
    offset = value.end
  }

  const insert = () => {
    if (inserted) return
    push(part)
    push(text(" ", offset))
    nextCursor = offset
    inserted = true
  }

  for (const item of inline) {
    if (!inserted && pos <= item.start) insert()

    if (!inserted && item.type === "text" && pos > item.start && pos < item.end) {
      const index = pos - item.start
      push(text(item.content.slice(0, index), offset))
      insert()
      push(text(item.content.slice(index), offset))
      continue
    }

    push(item)
    if (!inserted && pos === item.end) insert()
  }

  insert()
  return { prompt: [...next, ...images], cursor: nextCursor }
}

function clonePrompt(prompt: Prompt): Prompt {
  return prompt.map(clonePart)
}

function contextItemKey(item: ContextItem) {
  if (item.type !== "file") return item.type
  const start = item.selection?.startLine
  const end = item.selection?.endLine
  const key = `${item.type}:${item.path}:${start}:${end}`

  if (item.commentID) {
    return `${key}:c=${item.commentID}`
  }

  const comment = item.comment?.trim()
  if (!comment) return key
  const digest = checksum(comment) ?? comment
  return `${key}:c=${digest.slice(0, 8)}`
}

function isCommentItem(item: ContextItem | (ContextItem & { key: string })) {
  return item.type === "file" && !!item.comment?.trim()
}

function createPromptActions(
  setStore: SetStoreFunction<{
    prompt: Prompt
    cursor?: number
    context: {
      items: (ContextItem & { key: string })[]
    }
  }>,
) {
  return {
    set(prompt: Prompt, cursorPosition?: number) {
      const next = clonePrompt(prompt)
      batch(() => {
        setStore("prompt", next)
        if (cursorPosition !== undefined) setStore("cursor", cursorPosition)
      })
    },
    reset() {
      batch(() => {
        setStore("prompt", clonePrompt(DEFAULT_PROMPT))
        setStore("cursor", 0)
      })
    },
  }
}

const WORKSPACE_KEY = "__workspace__"
const MAX_PROMPT_SESSIONS = 20

type PromptSession = ReturnType<typeof createPromptSession>
const providers = new Set<(dir: string, id: string | undefined) => PromptSession | undefined>()

type PromptCacheEntry = {
  value: PromptSession
  dispose: VoidFunction
}

function createPromptSession(dir: string, id: string | undefined) {
  const legacy = `${dir}/prompt${id ? "/" + id : ""}.v2`

  const [store, setStore, _, ready] = persisted(
    Persist.scoped(dir, id, "prompt", [legacy]),
    createStore<{
      prompt: Prompt
      cursor?: number
      context: {
        items: (ContextItem & { key: string })[]
      }
    }>({
      prompt: clonePrompt(DEFAULT_PROMPT),
      cursor: undefined,
      context: {
        items: [],
      },
    }),
  )

  const actions = createPromptActions(setStore)

  return {
    ready,
    current: () => store.prompt,
    cursor: () => store.cursor,
    dirty: () => !isPromptEqual(store.prompt, DEFAULT_PROMPT),
    context: {
      items: () => store.context.items,
      add(item: ContextItem) {
        const key = contextItemKey(item)
        if (store.context.items.find((x) => x.key === key)) return
        setStore("context", "items", (items) => [...items, { key, ...item }])
      },
      remove(key: string) {
        setStore("context", "items", (items) => items.filter((x) => x.key !== key))
      },
      removeComment(path: string, commentID: string) {
        setStore("context", "items", (items) =>
          items.filter((item) => !(item.type === "file" && item.path === path && item.commentID === commentID)),
        )
      },
      updateComment(path: string, commentID: string, next: Partial<FileContextItem> & { comment?: string }) {
        setStore("context", "items", (items) =>
          items.map((item) => {
            if (item.type !== "file" || item.path !== path || item.commentID !== commentID) return item
            const value = { ...item, ...next }
            return { ...value, key: contextItemKey(value) }
          }),
        )
      },
      replaceComments(items: FileContextItem[]) {
        setStore("context", "items", (current) => [
          ...current.filter((item) => !isCommentItem(item)),
          ...items.map((item) => ({ ...item, key: contextItemKey(item) })),
        ])
      },
    },
    set: actions.set,
    insert(part: InlinePart) {
      const next = insertPart(store.prompt, part, store.cursor)
      actions.set(next.prompt, next.cursor)
    },
    reset: actions.reset,
  }
}

export const { use: usePrompt, provider: PromptProvider } = createSimpleContext({
  name: "Prompt",
  gate: false,
  init: () => {
    const owner = getOwner()
    const params = useParams()
    const scope = useSessionScope()
    const cache = new Map<string, PromptCacheEntry>()

    const disposeAll = () => {
      for (const entry of cache.values()) {
        entry.dispose()
      }
      cache.clear()
    }

    onCleanup(disposeAll)

    const prune = () => {
      while (cache.size > MAX_PROMPT_SESSIONS) {
        const first = cache.keys().next().value
        if (!first) return
        const entry = cache.get(first)
        entry?.dispose()
        cache.delete(first)
      }
    }

    const load = (dir: string, id: string | undefined) => {
      const key = `${dir}:${id ?? WORKSPACE_KEY}`
      const existing = cache.get(key)
      if (existing) {
        cache.delete(key)
        cache.set(key, existing)
        return existing.value
      }

      const entry = createRoot((dispose) => ({
        value: createPromptSession(dir, id),
        dispose,
      }))

      cache.set(key, entry)
      prune()
      return entry.value
    }

    const session = createMemo(() => load(params.dir!, scope()))
    const current = (dir: string, id: string | undefined) =>
      params.dir === dir && scope() === id ? session() : undefined
    providers.add(current)
    onCleanup(() => providers.delete(current))

    return {
      // Explicit targets use the mounted provider after a route/provider replacement.
      // Directories use the same encoded identity as router params and persistence.
      capture(id?: string, dir?: string) {
        if (id === undefined && dir === undefined) return session()
        for (const find of providers) {
          const value = find(dir ?? params.dir!, id ?? scope())
          if (value) return value
        }
        return runWithOwner(owner, () => load(dir ?? params.dir!, id ?? scope()))!
      },
      ready: () => session().ready(),
      current: () => session().current(),
      cursor: () => session().cursor(),
      dirty: () => session().dirty(),
      context: {
        items: () => session().context.items(),
        add: (item: ContextItem) => session().context.add(item),
        remove: (key: string) => session().context.remove(key),
        removeComment: (path: string, commentID: string) => session().context.removeComment(path, commentID),
        updateComment: (path: string, commentID: string, next: Partial<FileContextItem> & { comment?: string }) =>
          session().context.updateComment(path, commentID, next),
        replaceComments: (items: FileContextItem[]) => session().context.replaceComments(items),
      },
      set: (prompt: Prompt, cursorPosition?: number) => session().set(prompt, cursorPosition),
      insert: (part: InlinePart) => session().insert(part),
      reset: () => session().reset(),
    }
  },
})
