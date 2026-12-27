import { z } from "zod"

import { base64Encode } from "@opencode-ai/util/encode"
import { decode64 } from "./base64"

const selection = z.object({
  agent: z.string().optional(),
  model: z.record(z.string(), z.object({ providerID: z.string(), modelID: z.string() })).default({}),
  variant: z.record(z.string(), z.string().nullable()).default({}),
  initialized: z.boolean().default(false),
})

export type SessionSelection = z.infer<typeof selection>

export type SessionTab = {
  id: string
  directory: string
  session?: string
  root?: string
  draft?: string
  href: string
  title?: string
  selection?: SessionSelection
}

export const SESSION_VIEW_LIMIT = 6

export function sessionTabRoute(href: string) {
  if (!href.startsWith("/") || href.startsWith("//") || href.includes("\\")) return
  const url = new URL(href, "http://opencode.local")
  const match = /^\/([^/]+)\/session(?:\/([^/]+))?\/?$/.exec(url.pathname)
  if (!match) return
  const directory = decode64(match[1])
  if (!directory) return
  const session = match[2]
  const draft = session ? undefined : url.searchParams.get("draft") || undefined
  // The one-shot prompt query should not be copied into tab persistence.
  url.searchParams.delete("prompt")
  return { directory, session, draft, href: url.pathname + url.search + url.hash }
}

export function sessionTabKey(tab: Pick<SessionTab, "directory" | "session" | "root" | "draft">) {
  return JSON.stringify([
    tab.directory,
    tab.session ? (tab.root ?? tab.session) : null,
    tab.session ? null : (tab.draft ?? null),
  ])
}

export function sessionTabHref(directory: string, draft: string) {
  return `/${base64Encode(directory)}/session?draft=${encodeURIComponent(draft)}`
}

export function warmSessionTabs(hot: readonly string[], id: string, limit = SESSION_VIEW_LIMIT) {
  return [id, ...hot.filter((item) => item !== id)].slice(0, limit)
}

export function restoreSessionTabs(value: unknown): { all: SessionTab[] } {
  if (!value || typeof value !== "object" || !("all" in value) || !Array.isArray(value.all)) return { all: [] }
  const keys = new Set<string>()
  const ids = new Set<string>()
  const all = value.all.flatMap((item: unknown) => {
    if (!item || typeof item !== "object" || !("id" in item) || !("href" in item)) return []
    if (typeof item.id !== "string" || !/^[\w-]+$/.test(item.id) || typeof item.href !== "string") return []
    const route = sessionTabRoute(item.href)
    if (!route) return []
    const root =
      route.session && "root" in item && typeof item.root === "string" && /^[\w-]+$/.test(item.root)
        ? item.root
        : undefined
    const tab = { id: item.id, ...route, ...(root ? { root } : {}) }
    const key = sessionTabKey(tab)
    if (keys.has(key) || ids.has(item.id)) return []
    keys.add(key)
    ids.add(item.id)
    const saved = "selection" in item ? selection.safeParse(item.selection) : undefined
    return [
      {
        ...tab,
        title: "title" in item && typeof item.title === "string" ? item.title : undefined,
        ...(saved?.success ? { selection: saved.data } : {}),
      },
    ]
  })
  return { all }
}
