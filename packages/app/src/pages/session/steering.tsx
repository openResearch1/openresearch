import { createMemo, Show, type Accessor } from "solid-js"

import type { UserMessage } from "@opencode-ai/sdk/v2"
import { Button } from "@opencode-ai/ui/button"

import * as Outbox from "@/context/global-sync/outbox"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"

// Keep Solid's list key stable while the message ID changes from local to server-assigned.
export function createTurns(session: Accessor<string>, messages: Accessor<UserMessage[]>) {
  const sync = useSync()
  const turns = createMemo(() => Outbox.timeline(messages(), sync.data.outbox[session()]))
  return {
    keys: () => turns().keys,
    id: (key: string) => turns().history.get(key)?.id ?? key,
    preview: (key: string) => turns().previews.get(key),
    steering: (key: string) => turns().previews.has(key) || !!turns().history.get(key)?.clientMessageID,
  }
}

export function Delivery(props: { item: Outbox.Outgoing }) {
  const sync = useSync()
  const sdk = useSDK()
  const language = useLanguage()
  const session = () => props.item.message.sessionID
  const status = () => sync.data.session_status[session()]
  const run = () => {
    const current = status()
    if (current && current.type !== "idle") return current.steering?.runID
  }
  const issue = () => Outbox.issue(props.item, status())
  const resend = () => {
    void Outbox.send(sdk.client, sync.set, { ...props.item, failed: false, runID: run() })
  }
  const dismiss = () => {
    const id = props.item.message.id
    sync.set("outbox", session(), (items) => items.filter((item) => item.message.id !== id))
  }
  return (
    <Show when={issue()}>
      <div role="status" class="flex items-center justify-end gap-2 px-5 text-12-regular text-text-weak">
        {language.t(issue() === "stopped" ? "prompt.delivery.stopped" : "prompt.delivery.failed")}
        <Button
          size="small"
          variant="ghost"
          disabled={!!status() && status().type !== "idle" && !run()}
          onClick={resend}
        >
          {language.t("prompt.delivery.retry")}
        </Button>
        <Button size="small" variant="ghost" onClick={dismiss}>
          {language.t("common.dismiss")}
        </Button>
      </div>
    </Show>
  )
}
