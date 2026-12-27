import type { SessionOpenOptions } from "./options.ts"
import { buildEnv } from "./process.ts"
import type { AgentName, AgentSettings, NativeOptions, OnQuestion, SessionSettings, StartOptions } from "../types.ts"

export type KitStartOptions<A extends AgentName = AgentName> = Omit<StartOptions<A>, "onQuestion"> & {
  onQuestion?: OnQuestion | "decline"
}

function pick<T>(...values: (T | undefined)[]): T | undefined {
  let chosen: T | undefined
  for (const value of values) {
    if (value !== undefined) chosen = value
  }
  return chosen
}

function mergeDefined<T extends Record<string, unknown>>(...layers: (T | undefined)[]): T {
  const result: Record<string, unknown> = {}
  for (const layer of layers) {
    if (!layer) continue
    for (const [key, value] of Object.entries(layer)) {
      if (value !== undefined) result[key] = value
    }
  }
  return result as T
}

export function mergeEnv(
  ...layers: (Record<string, string | undefined> | undefined)[]
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {}
  for (const layer of layers) {
    if (!layer) continue
    Object.assign(merged, layer)
  }
  return merged
}

export function resolveSessionOptions<A extends AgentName>(
  shared: (SessionSettings & { onQuestion?: OnQuestion | "decline" }) | undefined,
  agentLayer: (AgentSettings & { native?: NativeOptions[A] }) | undefined,
  options: KitStartOptions<A>,
  installHint: string,
): SessionOpenOptions<Record<string, unknown>> {
  const onQuestion = pick(shared?.onQuestion, options.onQuestion)
  const prices =
    shared?.prices || agentLayer?.prices || options.prices
      ? mergeDefined(shared?.prices, agentLayer?.prices, options.prices)
      : undefined

  return {
    agent: options.agent,
    cwd: pick(shared?.cwd, agentLayer?.cwd, options.cwd) ?? process.cwd(),
    access: pick(shared?.access, agentLayer?.access, options.access) ?? "ask",
    env: buildEnv(mergeEnv(shared?.env, agentLayer?.env, options.env)),
    path: pick(agentLayer?.path, options.path),
    flags: [...(agentLayer?.flags ?? []), ...(options.flags ?? [])],
    model: pick(shared?.model, agentLayer?.model, options.model),
    effort: pick(shared?.effort, agentLayer?.effort, options.effort),
    systemPrompt: pick(shared?.systemPrompt, agentLayer?.systemPrompt, options.systemPrompt),
    tools: [...(shared?.tools ?? []), ...(agentLayer?.tools ?? []), ...(options.tools ?? [])],
    mcpServers: mergeDefined(shared?.mcpServers, agentLayer?.mcpServers, options.mcpServers),
    projectSettings: pick(shared?.projectSettings, agentLayer?.projectSettings, options.projectSettings) ?? true,
    native: mergeDefined(
      agentLayer?.native as Record<string, unknown> | undefined,
      options.native as Record<string, unknown> | undefined,
    ),
    resume: options.resume,
    onPermission: pick(shared?.onPermission, agentLayer?.onPermission, options.onPermission),
    onQuestion: onQuestion as OnQuestion | "decline",
    estimateCost: pick(shared?.estimateCost, agentLayer?.estimateCost, options.estimateCost) ?? false,
    prices,
    startTimeoutMs: pick(shared?.startTimeoutMs, agentLayer?.startTimeoutMs, options.startTimeoutMs),
    signal: options.signal,
    installHint,
  }
}
