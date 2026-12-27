import { createResource, For, Show, createEffect, onCleanup } from "solid-js"
import { useData } from "@opencode-ai/ui/context"
import { agentType } from "@opencode-ai/ui/theme/agent"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLanguage } from "@/context/language"
import { statuses, tone } from "./labels"
import type { CollabAgent } from "@opencode-ai/sdk/v2/client"

type Props = {
  directory: string
  rootAgentId: string
  anchorAgentId?: string
  onSelect?: (agentId: string) => void
  selectedAgentId?: string
}

export function CollabAgentTree(props: Props) {
  const sdk = useGlobalSDK()

  const fetchTree = async () => {
    const res = await sdk.client.collab.tree.get({
      rootAgentId: props.rootAgentId,
      directory: props.directory,
    })
    return res.data ?? null
  }

  const [tree, { refetch }] = createResource(() => props.rootAgentId, fetchTree)

  createEffect(() => {
    const off = sdk.event.on(props.directory, (e) => {
      if (
        e.type === "collab.agent.status" ||
        e.type === "collab.agent.completed" ||
        e.type === "collab.agent.failed" ||
        e.type === "collab.agent.reparented" ||
        e.type === "collab.agent.created"
      ) {
        void refetch()
      }
    })
    onCleanup(() => off())
  })

  const childrenOf = (nodes: CollabAgent[], parentId: string | null) =>
    nodes.filter((n) => n.parent_agent_id === parentId)

  return (
    <div class="collab-agent-tree" style={{ "font-size": "13px", "font-family": "var(--sl-font-mono, monospace)" }}>
      <Show when={tree()} fallback={<div>Loading tree…</div>}>
        {(t) => (
          <TreeNode
            node={t().nodes.find((node) => node.id === props.anchorAgentId) ?? t().root}
            nodes={t().nodes}
            childrenOf={childrenOf}
            depth={0}
            onSelect={props.onSelect}
            selectedAgentId={props.selectedAgentId}
          />
        )}
      </Show>
    </div>
  )
}

type NodeProps = {
  node: CollabAgent
  nodes: CollabAgent[]
  childrenOf: (nodes: CollabAgent[], parentId: string | null) => CollabAgent[]
  depth: number
  onSelect?: (id: string) => void
  selectedAgentId?: string
}

function TreeNode(props: NodeProps) {
  const data = useData()
  const language = useLanguage()
  const children = () => props.childrenOf(props.nodes, props.node.id)
  const color = () => data.agentColor(agentType(props.node))
  const selected = () => props.node.id === props.selectedAgentId
  return (
    <div>
      <div
        style={{
          "margin-left": `${props.depth * 16}px`,
          cursor: "pointer",
          padding: "2px 4px",
          background: selected() ? `color-mix(in oklab, ${color()} 10%, transparent)` : "transparent",
          "border-left": `3px solid ${color()}`,
        }}
        onClick={() => props.onSelect?.(props.node.id)}
      >
        <span style={{ color: tone(props.node.status), "font-weight": 600 }}>{language.t(statuses[props.node.status])}</span>
        {" · "}
        <span>{props.node.name}</span> <span style={{ color: color() }}>[{agentType(props.node)}]</span>
        {props.node.active_children > 0 && (
          <span style={{ opacity: 0.7 }}> · children: {props.node.active_children}</span>
        )}
      </div>
      <For each={children()}>
        {(child) => (
          <TreeNode
            node={child}
            nodes={props.nodes}
            childrenOf={props.childrenOf}
            depth={props.depth + 1}
            onSelect={props.onSelect}
            selectedAgentId={props.selectedAgentId}
          />
        )}
      </For>
    </div>
  )
}
