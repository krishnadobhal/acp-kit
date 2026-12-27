import { AGENT_LIST, AGENTS } from "./agents/index.ts"
import { probeAgents } from "./core/detect.ts"
import { AgentError, type AgentErrorCode } from "./core/errors.ts"
import { Session, type SendOptions, type Turn } from "./core/session.ts"
import { resolveSessionOptions, type KitStartOptions } from "./core/settings.ts"
import { tool, type Tool } from "./core/tools.ts"
import type {
  AgentName,
  AgentSettings,
  InstalledAgent,
  KitOptions,
  NativeOptions,
  OnQuestion,
  SessionSettings,
  StartOptions,
} from "./types.ts"

export { AgentError, Session, tool }
export type { AgentErrorCode, KitStartOptions, SendOptions, Tool, Turn }
export type * from "./types.ts"

export type Kit = {
  start<A extends AgentName>(options: KitStartOptions<A>): Promise<Session>
  listAgents(): Promise<InstalledAgent[]>
}

function startWithLayers<A extends AgentName>(
  shared: (SessionSettings & { onQuestion?: OnQuestion | "decline" }) | undefined,
  agentLayer: (AgentSettings & { native?: NativeOptions[A] }) | undefined,
  options: KitStartOptions<A>,
): Promise<Session> {
  const entry = AGENTS[options.agent]
  if (!entry) {
    return Promise.reject(new AgentError("invalid_options", `Unknown agent: ${String(options.agent)}`))
  }
  return Session.open(entry.connect, resolveSessionOptions(shared, agentLayer, options, entry.installHint))
}

export function createKit(options: KitOptions): Kit {
  return {
    start<A extends AgentName>(startOptions: KitStartOptions<A>): Promise<Session> {
      const agentLayer = options.agents?.[startOptions.agent] as
        | (AgentSettings & { native?: NativeOptions[A] })
        | undefined
      return startWithLayers(options, agentLayer, startOptions)
    },
    listAgents(): Promise<InstalledAgent[]> {
      return probeAgents(AGENT_LIST, options)
    },
  }
}

export function start<A extends AgentName>(options: StartOptions<A>): Promise<Session> {
  return startWithLayers(undefined, undefined, options)
}

export function listAgents(): Promise<InstalledAgent[]> {
  return probeAgents(AGENT_LIST)
}
