import { methods, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk"
import type { ClientConnection, McpServer as AcpMcpServer, SessionConfigOption } from "@agentclientprotocol/sdk"
import type { Context } from "../../core/driver.ts"
import { AgentError, toAgentError } from "../../core/errors.ts"
import { isRecord } from "../../core/records.ts"
import { SERVER } from "../../core/tools.ts"
import type { AntigravityNative } from "../../types.ts"

export type RpcErrorHandler = (error: unknown, fallback: "turn_failed" | "exited") => Promise<never>

export function rpcCode(error: unknown): number | undefined {
  if (error instanceof RequestError) return error.code
  if (isRecord(error) && typeof error.code === "number") return error.code
  return undefined
}

export function mapRpcError(error: unknown, fallback: "turn_failed" | "exited"): AgentError {
  if (error instanceof AgentError) return error
  const code = rpcCode(error)
  if (code === -32002) {
    return new AgentError("session_not_found", error instanceof Error ? error.message : "Session not found", { cause: error })
  }
  return toAgentError(error, fallback)
}

function buildMeta(context: Context<AntigravityNative>): { _meta?: Record<string, unknown> } {
  const nativeMeta = context.native.meta ?? {}
  const nativeAgy = isRecord(nativeMeta.antigravity) ? nativeMeta.antigravity : undefined
  const antigravityMeta: Record<string, unknown> = {}
  if (context.systemPrompt) antigravityMeta.systemPrompt = { append: context.systemPrompt }
  if (context.tools.length > 0) antigravityMeta.eagerMcpServers = [SERVER]
  if (nativeAgy) {
    Object.assign(antigravityMeta, nativeAgy)
    if (context.tools.length > 0 && Array.isArray(nativeAgy.eagerMcpServers)) {
      antigravityMeta.eagerMcpServers = nativeAgy.eagerMcpServers.includes(SERVER)
        ? nativeAgy.eagerMcpServers
        : [...nativeAgy.eagerMcpServers, SERVER]
    }
  }
  const meta: Record<string, unknown> = {
    ...nativeMeta,
    ...(Object.keys(antigravityMeta).length > 0 ? { antigravity: antigravityMeta } : {}),
  }
  return Object.keys(meta).length > 0 ? { _meta: meta } : {}
}

export async function openAntigravitySession(
  context: Context<AntigravityNative>,
  connection: ClientConnection,
  handleRpcError: RpcErrorHandler,
): Promise<{ id: string; options: SessionConfigOption[] }> {
  const init = await connection.agent
    .request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "acp-kit", version: "1" },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
    })
    .catch((error) => handleRpcError(error, "exited"))

  if (init.protocolVersion !== PROTOCOL_VERSION) {
    throw new AgentError("unsupported", `Unsupported ACP protocol version ${init.protocolVersion} (expected ${PROTOCOL_VERSION}).`)
  }

  const agentMeta = isRecord(init.agentCapabilities?._meta) ? init.agentCapabilities._meta : undefined
  const agyCaps = isRecord(agentMeta?.antigravity) ? agentMeta.antigravity : undefined
  const sysPromptCaps = isRecord(agyCaps?.systemPrompt) ? agyCaps.systemPrompt : undefined
  if (context.systemPrompt && sysPromptCaps?.append !== true) {
    throw new AgentError("unsupported", "Antigravity does not advertise systemPrompt.append support.")
  }

  const mcpServers: AcpMcpServer[] = []
  for (const [name, server] of Object.entries(context.mcpServers)) {
    if ("command" in server) {
      mcpServers.push({
        name,
        command: server.command,
        args: server.args ?? [],
        env: Object.entries(server.env ?? {}).map(([k, v]) => ({ name: k, value: v })),
      })
    } else {
      mcpServers.push({
        type: "http",
        name,
        url: server.url,
        headers: Object.entries(server.headers ?? {}).map(([k, v]) => ({ name: k, value: v })),
      })
    }
  }

  const needsHttp = context.tools.length > 0 || mcpServers.some((server) => "type" in server && server.type === "http")
  if (needsHttp && init.agentCapabilities?.mcpCapabilities?.http !== true) {
    throw new AgentError("unsupported", "Antigravity does not support HTTP MCP servers.")
  }

  const toolServer = await context.toolServer()
  if (toolServer) {
    mcpServers.push({
      type: "http",
      name: SERVER,
      url: toolServer.url,
      headers: Object.entries(toolServer.headers).map(([name, value]) => ({ name, value })),
    })
  }

  const metaField = buildMeta(context)

  async function openSession() {
    if (context.resume) {
      const response = await connection.agent.request(methods.agent.session.resume, {
        sessionId: context.resume,
        cwd: context.cwd,
        mcpServers,
        ...metaField,
      })
      return { id: context.resume, options: response.configOptions ?? [] }
    }
    const response = await connection.agent.request(methods.agent.session.new, {
      cwd: context.cwd,
      mcpServers,
      ...metaField,
    })
    return { id: response.sessionId, options: response.configOptions ?? [] }
  }

  try {
    return await openSession()
  } catch (error) {
    if (rpcCode(error) === -32000 && context.native.authMethod) {
      try {
        await connection.agent.request(methods.agent.authenticate, { methodId: context.native.authMethod })
        return await openSession()
      } catch (retryError) {
        return handleRpcError(retryError, "exited")
      }
    }
    return handleRpcError(error, "exited")
  }
}
