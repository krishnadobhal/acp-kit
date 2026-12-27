import type { ToolCall, ToolCallContent, ToolCallLocation, ToolCallStatus, ToolCallUpdate, ToolKind as AcpToolKind } from "@agentclientprotocol/sdk"
import { isRecord } from "../../core/records.ts"
import { SERVER } from "../../core/tools.ts"
import type { ToolKind } from "../../types.ts"

export type ToolState = {
  toolCallId: string
  title?: string
  name?: string
  kind?: AcpToolKind
  status?: ToolCallStatus
  content?: ToolCallContent[]
  locations?: ToolCallLocation[]
  rawInput?: unknown
  rawOutput?: unknown
  _meta?: Record<string, unknown>
}

export function mergeToolCall(toolCalls: Map<string, ToolState>, patch: ToolCall | ToolCallUpdate): ToolState {
  const existing = toolCalls.get(patch.toolCallId)
  const state: ToolState = existing ? { ...existing } : { toolCallId: patch.toolCallId }
  if (patch.title != null) state.title = patch.title
  if (patch.name != null) state.name = patch.name
  if (patch.kind != null) state.kind = patch.kind
  if (patch.status != null) state.status = patch.status
  if (patch.content != null) state.content = patch.content
  if (patch.locations != null) state.locations = patch.locations
  if (patch.rawInput != null) state.rawInput = patch.rawInput
  if (patch.rawOutput != null) state.rawOutput = patch.rawOutput
  if (patch._meta != null) state._meta = patch._meta
  toolCalls.set(patch.toolCallId, state)
  return state
}

function mcpCall(state: ToolState): { server: string; tool: string } | undefined {
  if (state.name !== "call_mcp_tool" || !isRecord(state.rawInput)) return undefined
  const { ServerName: server, ToolName: tool } = state.rawInput
  return typeof server === "string" && typeof tool === "string" ? { server, tool } : undefined
}

export function toolName(state: ToolState): string | undefined {
  return mcpCall(state)?.tool ?? state.name
}

export function mapToolKind(state: ToolState, hasName: boolean): ToolKind {
  if (mcpCall(state)) return "tool"
  switch (state.kind) {
    case "execute":
      return "command"
    case "edit":
    case "delete":
    case "move":
      return "edit"
    case "read":
    case "search":
      return "read"
    case "fetch":
      return "fetch"
    default:
      return hasName ? "tool" : "other"
  }
}

function normalizePath(path: string): string {
  return path.replace(/^\/([A-Za-z]:[\\/])/, "$1")
}

export function extractPaths(state: ToolState): string[] | undefined {
  const seen = new Set<string>()
  const add = (value: unknown) => {
    if (typeof value === "string" && value.length > 0) seen.add(normalizePath(value))
  }
  for (const location of state.locations ?? []) add(location.path)
  for (const item of state.content ?? []) {
    if (item.type === "diff") add(item.path)
  }
  if (isRecord(state.rawInput)) add(state.rawInput.Path)
  return seen.size > 0 ? [...seen] : undefined
}

export function extractOutput(state: ToolState): string | undefined {
  if (typeof state.rawOutput === "string") return state.rawOutput
  if (isRecord(state.rawOutput) && typeof state.rawOutput.output === "string") return state.rawOutput.output
  const texts: string[] = []
  for (const item of state.content ?? []) {
    if (item.type === "content" && item.content.type === "text") texts.push(item.content.text)
  }
  return texts.length > 0 ? texts.join("\n") : undefined
}

const OWN_TOOL_PATTERN = new RegExp(`^(?:Run )?mcp_(?:_${SERVER}__|${SERVER}_)(.+?)\\??$`)

function matchOwnTool(value: string | undefined, ownTools: Set<string>): string | undefined {
  if (!value) return undefined
  const match = OWN_TOOL_PATTERN.exec(value)
  return match?.[1] && ownTools.has(match[1]) ? match[1] : undefined
}

export function ownToolName(state: ToolState, ownTools: Set<string>): string | undefined {
  const call = mcpCall(state)
  if (call) return call.server === SERVER && ownTools.has(call.tool) ? call.tool : undefined
  if (state.kind === "execute") return undefined
  return matchOwnTool(state.name, ownTools) ?? matchOwnTool(state.title, ownTools)
}
