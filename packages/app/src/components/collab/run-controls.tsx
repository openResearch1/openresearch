import { createEffect, createResource, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"

import type { CollabMessage } from "@opencode-ai/sdk/v2/client"
import { Button } from "@opencode-ai/ui/button"

import { useGlobalSDK } from "@/context/global-sdk"
import { useLanguage } from "@/context/language"
import { statuses } from "./labels"

function text(message: CollabMessage | null | undefined) {
  const data = message?.payload
  if (!data || typeof data !== "object") return ""
  if ("assistant_text" in data && typeof data.assistant_text === "string") return data.assistant_text
  if ("text" in data && typeof data.text === "string") return data.text
  return ""
}

export function RunControls(props: { directory: string; agentId: string }) {
  const sdk = useGlobalSDK()
  const language = useLanguage()
  const [form, set] = createStore({ message: "", urgent: false, busy: false, error: "", key: "", pinned: "" })
  const api = sdk.client.collab.agent
  const [data, { refetch }] = createResource(
    () => ({ agentId: props.agentId, directory: props.directory }),
    async (target) => {
      const [node, history, mailbox] = await Promise.all([
        api.get(target),
        api.runs(target),
        api.messages({ ...target, kind: "parent_instruction", limit: 10 }),
      ])
      if (!node.data || !history.data || !mailbox.data) return
      return { node: node.data, ...history.data, messages: mailbox.data.messages.slice().reverse() }
    },
  )
  createEffect(() => {
    const id = props.agentId
    set({ message: "", urgent: false, key: "", error: "", pinned: "" })
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = sdk.event.on(props.directory, (e) => {
      if (timer) return
      if (
        ((e.type === "collab.run.control" ||
          e.type === "collab.message.injected" ||
          e.type === "collab.agent.status") &&
          e.properties.agentId === id) ||
        (e.type === "collab.message.posted" &&
          (e.properties.recipientAgentId === id || e.properties.senderAgentId === id)) ||
        (e.type === "collab.message.consumed" && e.properties.recipientAgentId === id) ||
        (e.type === "collab.agent.reparented" && e.properties.info.id === id)
      )
        timer = setTimeout(() => {
          timer = undefined
          void refetch()
        }, 120)
    })
    onCleanup(() => {
      off()
      if (timer) clearTimeout(timer)
    })
  })
  const run = () => data()?.runs.find((r) => r.id === data()?.node.run_id)
  const active = () => {
    const node = data()?.node
    return node &&
      node.id === props.agentId &&
      node.run_id &&
      node.parent_agent_id &&
      node.initiator === "agent" &&
      !node.error &&
      ["pending", "running", "blocked_on_children"].includes(node.status)
      ? node
      : undefined
  }
  const changed = () => !!form.pinned && form.pinned !== active()?.run_id
  const submit = async (action: "send" | "pause") => {
    const node = active()
    if (!node?.run_id || !node.parent_agent_id || form.busy || changed()) return
    const target = {
      directory: props.directory,
      agentId: node.id,
      runId: node.run_id,
      parentId: node.parent_agent_id,
      generation: Number(node.spec.metadata?.collabGeneration ?? 0),
    }
    set({ busy: true, error: "", key: form.key || crypto.randomUUID() })
    try {
      const res =
        action === "pause"
          ? await api.pause({ ...target, paused: !run()?.paused })
          : await api.steer({
              ...target,
              requestId: form.key,
              message: form.message.trim(),
              priority: form.urgent ? "urgent" : "normal",
            })
      if (res.error) throw res.error
      if (action === "send" && props.agentId === target.agentId)
        set({ message: "", urgent: false, key: "", pinned: "" })
      await refetch()
    } catch (err) {
      set(
        "error",
        err && typeof err === "object" && "message" in err
          ? String(err.message)
          : language.t("session.collab.rejected"),
      )
    } finally {
      set("busy", false)
    }
  }
  return (
    <section data-component="collab-run-controls" class="min-w-0 flex flex-col gap-3 text-12-regular text-text-base">
      <Show when={data()} fallback={<span>{data.loading ? "…" : language.t("session.collab.rejected")}</span>}>
        <Show when={text(data()?.progress)}>
          <div class="max-h-24 overflow-auto whitespace-pre-wrap break-words text-text-weak">
            {text(data()?.progress)}
          </div>
        </Show>
        <Show when={active() && !changed()}>
          <Show when={run()}>
            {(r) => (
              <div class="text-12-medium text-text-strong">
                {language.t(r().paused ? "session.collab.paused" : statuses[r().status])} · {r().steps} steps ·{" "}
                {r().tokens.toLocaleString()} tokens
              </div>
            )}
          </Show>
          <textarea
            class="w-full resize-y bg-surface-base border border-border-base rounded-md p-2 text-13-regular"
            rows={3}
            disabled={form.busy}
            maxLength={16384}
            value={form.message}
            placeholder={language.t("session.collab.instruction")}
            onInput={(e) => set({ message: e.currentTarget.value, key: "", pinned: active()?.run_id ?? "" })}
          />
          <div class="flex items-center justify-between gap-2">
            <label class="flex items-center gap-1">
              <input
                type="checkbox"
                checked={form.urgent}
                disabled={form.busy}
                onChange={(e) => set({ urgent: e.currentTarget.checked, key: "" })}
              />
              {language.t("session.collab.urgent")}
            </label>
            <div class="flex gap-2">
              <Button size="small" disabled={form.busy} onClick={() => void submit("pause")}>
                {language.t(run()?.paused ? "session.collab.unpause" : "session.collab.pause")}
              </Button>
              <Button
                size="small"
                variant="primary"
                disabled={form.busy || !form.message.trim()}
                onClick={() => void submit("send")}
              >
                {language.t("session.collab.send")}
              </Button>
            </div>
          </div>
          <span class="text-text-weak">{language.t("session.collab.hint")}</span>
        </Show>
        <Show when={changed() || form.error}>
          <p role="alert" class="text-text-critical-base">
            {form.error || language.t("session.collab.rejected")}
          </p>
        </Show>
        <div class="flex flex-col gap-2 max-h-52 overflow-y-auto">
          <For each={data()?.messages}>
            {(msg) => (
              <div class="border-l border-border-base pl-2 whitespace-pre-wrap break-words">
                <div class="text-text-weak" title={msg.id}>
                  {new Date(msg.time_created).toLocaleTimeString()} ·{" "}
                  {language.t(
                    msg.step_id
                      ? "session.collab.included"
                      : msg.status === "dropped"
                        ? "session.collab.dropped"
                        : msg.time_injected
                          ? "session.collab.injected"
                          : "session.collab.queued",
                  )}{" "}
                  · {msg.sender_agent_id ?? language.t("session.collab.human")}
                </div>
                {text(msg)}
              </div>
            )}
          </For>
        </div>
        <details>
          <summary class="cursor-pointer">
            {language.t("session.collab.runs")} ({data()?.runs.length})
          </summary>
          <div class="max-h-40 overflow-y-auto">
            <For each={data()?.runs}>
              {(row) => (
                <div class="py-2 border-b border-border-base" title={row.id}>
                  {new Date(row.time_started).toLocaleString()} · {row.binding} ·{" "}
                  {language.t(row.paused ? "session.collab.paused" : statuses[row.status])}
                  <div class="text-text-weak">
                    {row.steps} steps · {row.tokens.toLocaleString()} tokens · ${row.cost.toFixed(4)}
                  </div>
                  <Show when={row.summary}>
                    <p class="whitespace-pre-wrap break-words">{row.summary}</p>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </details>
      </Show>
    </section>
  )
}
