import type { Agent, Message, Session, Part, FileDiff, SessionStatus, ProviderListResponse } from "@opencode-ai/sdk/v2"
import { agentColor } from "../theme/agent"
import { createSimpleContext } from "./helper"
import { PreloadMultiFileDiffResult } from "@pierre/diffs/ssr"

type Data = {
  agent?: Pick<Agent, "name" | "color">[]
  provider?: ProviderListResponse
  session: Session[]
  session_status: {
    [sessionID: string]: SessionStatus | undefined
  }
  session_diff: {
    [sessionID: string]: FileDiff[]
  }
  session_diff_preload?: {
    [sessionID: string]: PreloadMultiFileDiffResult<any>[]
  }
  message: {
    [sessionID: string]: Message[]
  }
  part: {
    [messageID: string]: Part[]
  }
}

export type NavigateToSessionFn = (sessionID: string) => void

export type SessionHrefFn = (sessionID: string) => string

export type AgentTarget = {
  agentId?: string
  sessionId?: string
  atomId?: string
  experimentId?: string
}

export type AgentInfo = AgentTarget & {
  type: string
  name?: string
}

export type ResolveAgentInfoFn = (target: AgentTarget) => AgentInfo | Promise<AgentInfo | undefined> | undefined

export const { use: useData, provider: DataProvider } = createSimpleContext({
  name: "Data",
  init: (props: {
    data: Data
    directory: string
    onNavigateToSession?: NavigateToSessionFn
    onSessionHref?: SessionHrefFn
    onResolveAgentInfo?: ResolveAgentInfoFn
  }) => {
    return {
      get store() {
        return props.data
      },
      get directory() {
        return props.directory
      },
      agentColor(type: string) {
        return agentColor(type, props.data.agent?.find((item) => item.name === type)?.color)
      },
      navigateToSession: props.onNavigateToSession,
      sessionHref: props.onSessionHref,
      resolveAgentInfo: props.onResolveAgentInfo,
    }
  },
})
