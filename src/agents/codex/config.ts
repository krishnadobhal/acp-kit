import type { Context } from "../../core/driver.ts"
import { isRecord } from "../../core/records.ts"
import { SERVER } from "../../core/tools.ts"
import type { Access, CodexNative, McpServer } from "../../types.ts"

export function policyFor(access: Access): { approvalPolicy: "never" | "untrusted"; sandbox: "read-only" | "danger-full-access" } {
  if (access === "read-only") return { approvalPolicy: "never", sandbox: "read-only" }
  if (access === "full") return { approvalPolicy: "never", sandbox: "danger-full-access" }
  return { approvalPolicy: "untrusted", sandbox: "read-only" }
}

export function untrustedProjectFlag(cwd: string): string {
  const entries = [`${JSON.stringify(cwd)}={trust_level="untrusted"}`]
  // Codex stores trusted Windows folders in lowercase
  if (process.platform === "win32" && cwd.toLowerCase() !== cwd) {
    entries.push(`${JSON.stringify(cwd.toLowerCase())}={trust_level="untrusted"}`)
  }
  return `projects={${entries.join(",")}}`
}

export function toCodexMcpServer(server: McpServer): Record<string, unknown> {
  if ("url" in server) {
    return { url: server.url, ...(server.headers && { http_headers: server.headers }) }
  }
  return {
    command: server.command,
    ...(server.args && { args: server.args }),
    ...(server.env && { env: server.env }),
  }
}

export function buildThreadParams(
  context: Context<CodexNative>,
  ownServer: { url: string; headers: Record<string, string> } | undefined,
): Record<string, unknown> {
  const nativeConfig = isRecord(context.native.config) ? context.native.config : {}
  const nativeMcp = isRecord(nativeConfig.mcp_servers) ? nativeConfig.mcp_servers : {}
  const mcpServers: Record<string, unknown> = { ...nativeMcp }
  for (const [name, server] of Object.entries(context.mcpServers)) {
    mcpServers[name] = toCodexMcpServer(server)
  }
  if (ownServer) {
    mcpServers[SERVER] = {
      url: ownServer.url,
      http_headers: ownServer.headers,
      default_tools_approval_mode: "approve",
      // A JS tool may wait for a person to approve it
      tool_timeout_sec: 86400,
    }
  }

  const config: Record<string, unknown> = {
    ...nativeConfig,
    ...(Object.keys(mcpServers).length > 0 && { mcp_servers: mcpServers }),
  }
  const { approvalPolicy, sandbox } = policyFor(context.access)
  return {
    ...context.native.thread,
    cwd: context.cwd,
    ...(context.model !== undefined && { model: context.model }),
    ...(context.systemPrompt !== undefined && { developerInstructions: context.systemPrompt }),
    approvalsReviewer: "user",
    approvalPolicy,
    sandbox,
    ...(Object.keys(config).length > 0 && { config }),
  }
}
