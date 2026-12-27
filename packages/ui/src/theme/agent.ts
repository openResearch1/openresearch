import type { CollabAgent } from "@opencode-ai/sdk/v2"

// Atom sessions use the research agent, but have their own visual identity.
export function agentType(agent: Pick<CollabAgent, "subagent_type" | "spec">) {
  return agent.subagent_type === "research" && typeof agent.spec.metadata?.atomId === "string"
    ? "atom"
    : agent.subagent_type
}

const palette = [
  "var(--text-interactive-base)",
  "var(--syntax-property)",
  "var(--syntax-info)",
  "var(--icon-agent-plan-base)",
  "var(--syntax-warning)",
  "var(--syntax-primitive)",
]

const semantic = new Map([
  ["primary", "var(--text-interactive-base)"],
  ["secondary", "var(--icon-agent-plan-base)"],
  ["accent", "var(--syntax-property)"],
  ["success", "var(--syntax-success)"],
  ["warning", "var(--syntax-warning)"],
  ["error", "var(--syntax-critical)"],
  ["info", "var(--syntax-info)"],
])

export function agentColor(type: string, custom?: string) {
  if (custom) return semantic.get(custom) ?? custom
  const name = type.trim().toLowerCase()
  if (!name || name === "agent") return "var(--text-weak)"
  if (name === "ask") return "var(--icon-agent-ask-base)"
  if (name === "docs") return "var(--icon-agent-docs-base)"
  if (name === "controller") return "var(--icon-agent-ask-base)"
  if (name === "reviewer") return "var(--syntax-diff-add)"
  if (name === "atom") return "var(--syntax-info)"
  if (name === "project_runtime_env_setup") return "var(--syntax-primitive)"
  if (name === "experiment_resource_prepare") return "var(--syntax-type)"
  if (name.startsWith("experiment") || name.startsWith("project_runtime")) return "var(--syntax-property)"
  // Match research before the generic search family.
  if (name.startsWith("research") || name.startsWith("deep_research") || name.includes("evidence"))
    return "var(--syntax-string)"
  if (name === "explore" || name.includes("search")) return "var(--syntax-warning)"
  if (name === "general") return "var(--text-interactive-base)"
  if (name === "build" || name.includes("commit") || name.includes("code")) return "var(--syntax-primitive)"
  if (name === "plan" || name.includes("review")) return "var(--icon-agent-plan-base)"
  const hash = [...name].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 0)
  return palette[hash % palette.length]!
}
