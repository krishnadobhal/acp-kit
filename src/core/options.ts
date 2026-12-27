import { AgentError } from "./errors.ts"
import { requireFolder } from "./process.ts"
import { SERVER, type Tool } from "./tools.ts"
import type { Access, AgentName, McpServer, OnPermission, OnQuestion, Price } from "../types.ts"

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/

export type SessionOpenOptions<Native> = {
  agent: AgentName
  cwd: string
  access: Access
  env: Record<string, string>
  path?: string
  flags: string[]
  model?: string
  effort?: string
  systemPrompt?: string
  tools: Tool[]
  mcpServers: Record<string, McpServer>
  projectSettings: boolean
  native: Native
  resume?: string
  onPermission?: OnPermission
  onQuestion: OnQuestion | "decline"
  estimateCost: boolean
  prices?: Record<string, Price>
  startTimeoutMs?: number
  signal?: AbortSignal
  installHint?: string
}

export function validateOptions<Native>(options: SessionOpenOptions<Native>): void {
  requireFolder(options.cwd)
  const seen = new Set<string>()
  for (const entry of options.tools) {
    if (!TOOL_NAME.test(entry.name)) {
      throw new AgentError("invalid_options", `Invalid tool name: ${entry.name}`)
    }
    if (seen.has(entry.name)) {
      throw new AgentError("invalid_options", `Duplicate tool name: ${entry.name}`)
    }
    seen.add(entry.name)
  }
  if (SERVER in options.mcpServers) {
    throw new AgentError("invalid_options", `MCP server name "${SERVER}" is reserved.`)
  }
  if (options.onQuestion !== "decline" && typeof options.onQuestion !== "function") {
    throw new AgentError("invalid_options", 'onQuestion must be a function or "decline".')
  }
}
