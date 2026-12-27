import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk"
import type { Context } from "../../core/driver.ts"
import { isRecord } from "../../core/records.ts"
import type { AntigravityNative, PermissionRequest } from "../../types.ts"
import { extractPaths, mapToolKind, mergeToolCall, ownToolName, toolName, type ToolState } from "./tools.ts"

export type PermissionContext = {
  sessionId(): string | undefined
  cwd: string
  ownTools: Set<string>
  toolCalls: Map<string, ToolState>
  decide: Context<AntigravityNative>["decide"]
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined)

export async function handlePermission(params: RequestPermissionRequest, ctx: PermissionContext): Promise<RequestPermissionResponse> {
  const allowOnce = params.options.find((option) => option.kind === "allow_once")
  const rejectOnce = params.options.find((option) => option.kind === "reject_once")
  const refuse = (): RequestPermissionResponse => ({
    outcome: rejectOnce ? { outcome: "selected", optionId: rejectOnce.optionId } : { outcome: "cancelled" },
  })
  const allow = (): RequestPermissionResponse =>
    allowOnce ? { outcome: { outcome: "selected", optionId: allowOnce.optionId } } : refuse()

  const sessionId = ctx.sessionId()
  if (sessionId === undefined || params.sessionId !== sessionId) return refuse()
  // Antigravity sends question choices with an interaction_ prefix; they do not approve tool use.
  if (params.toolCall.toolCallId.startsWith("interaction_")) return refuse()

  const state = mergeToolCall(ctx.toolCalls, params.toolCall)
  if (ownToolName(state, ctx.ownTools)) return allow()
  if (!allowOnce) return refuse()

  const rawInput = isRecord(state.rawInput) ? state.rawInput : undefined
  const kind = mapToolKind(state, Boolean(state.name))
  const name = toolName(state)
  const title = state.title ?? state.name ?? state.toolCallId
  const command = kind === "command" ? (str(rawInput?.CommandLine) ?? str(rawInput?.command) ?? title) : undefined
  const cwd = str(rawInput?.Cwd) ?? ctx.cwd
  const paths = extractPaths(state)

  const request: PermissionRequest = {
    kind,
    title,
    ...(name ? { toolName: name } : {}),
    ...(command ? { command } : {}),
    cwd,
    ...(paths ? { paths } : {}),
    ...(rawInput ? { input: rawInput } : {}),
    toolId: state.toolCallId,
    raw: state,
  }

  const decision = await ctx.decide(request)
  return decision.allow ? allow() : refuse()
}
