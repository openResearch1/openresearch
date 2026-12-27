import type { SetStoreFunction } from "solid-js/store"

import type {
  OpencodeClient,
  Part,
  SessionPromptAsyncData,
  SessionStatus,
  UserMessage,
} from "@opencode-ai/sdk/v2/client"

import type { State } from "./types"

export type Outgoing = {
  message: UserMessage
  parts: Part[]
  request: NonNullable<SessionPromptAsyncData["body"]>["parts"]
  priority: "normal" | "urgent"
  runID?: string
  after?: string
  failed?: boolean
}

export function timeline(messages: UserMessage[], items: Outgoing[] = []) {
  const history = new Map<string, UserMessage>()
  for (const msg of messages) {
    const key = msg.clientMessageID ?? msg.id
    history.set(history.has(key) ? msg.id : key, msg)
  }
  const keys = [...history.keys()]
  const previews = new Map<string, Outgoing>()
  for (const item of items) {
    const key = item.message.id
    previews.set(key, item)
    if (history.has(key)) continue
    // A failed instruction stays next to the turn it was sent from, even after new prompts.
    const index = item.after ? keys.lastIndexOf(item.after) : -1
    keys.splice(index < 0 ? keys.length : index + 1, 0, key)
  }
  return { keys, history, previews }
}

export function issue(item: Outgoing, status?: SessionStatus) {
  if (item.runID && (!status || status.type === "idle" || status.steering?.runID !== item.runID)) return "stopped"
  if (item.failed) return "failed"
}

// Keep previews separate from session history: reloads can replace the history while a tool runs.
export async function send(client: OpencodeClient, set: SetStoreFunction<State>, item: Outgoing) {
  const { sessionID, id, agent, model, variant, serviceTier } = item.message
  set("outbox", sessionID, (items = []) => {
    if (items.some((x) => x.message.id === id)) return items.map((x) => (x.message.id === id ? item : x))
    return [...items, item]
  })
  await client.session
    .promptAsync(
      {
        sessionID,
        messageID: id,
        parts: item.request,
        ...(item.runID
          ? { steering: { runID: item.runID, priority: item.priority } }
          : { agent, model, variant, serviceTier }),
      },
      { throwOnError: true },
    )
    .catch(() => {
      // A late transport failure must never resurrect an already confirmed message.
      set("outbox", sessionID, (items) => items?.map((x) => (x.message.id === id ? { ...x, failed: true } : x)))
    })
}

export function confirm(store: State, set: SetStoreFunction<State>, sessionID: string, id?: string) {
  const items = store.outbox[sessionID]
  if (!items?.length) return
  const messages = store.message[sessionID]
  if (!messages) return
  const updated = id ? messages.findLast((msg) => msg.id === id) : undefined
  if (id && updated?.role !== "user") return
  const remaining = items.filter((item) => {
    const message =
      updated ?? messages.findLast((msg) => msg.role === "user" && (msg.clientMessageID ?? msg.id) === item.message.id)
    if (message?.role !== "user" || (message.clientMessageID ?? message.id) !== item.message.id) return true
    return (store.part[message.id]?.length ?? 0) < (message.initialPartCount ?? item.parts.length)
  })
  if (remaining.length !== items.length) set("outbox", sessionID, remaining)
}
