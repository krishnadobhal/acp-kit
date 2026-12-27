import type {
  EffortLevel,
  McpServerConfig,
  Options as ClaudeSdkOptions,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk"
import type { Context } from "../../core/driver.ts"
import { AgentError } from "../../core/errors.ts"
import type { AgentProcess } from "../../core/process.ts"
import { SERVER } from "../../core/tools.ts"
import type { ClaudeNative, McpServer } from "../../types.ts"
import { buildCanUseTool } from "./permissions.ts"

const READ_ONLY_TOOLS = ["Read", "Glob", "Grep", "WebFetch", "WebSearch"]

export type ClaudeSdk = typeof import("@anthropic-ai/claude-agent-sdk")

export function parseFlags(flags: string[]): Record<string, string | null> {
  const extra: Record<string, string | null> = {}
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!
    if (!flag.startsWith("--") || flag.length <= 2) {
      throw new AgentError("invalid_options", `Invalid Claude flag: ${flag}`)
    }
    const eq = flag.indexOf("=")
    let name: string
    let value: string | null
    if (eq !== -1) {
      name = flag.slice(2, eq)
      value = flag.slice(eq + 1)
    } else {
      name = flag.slice(2)
      const next = flags[i + 1]
      if (next !== undefined && !next.startsWith("--")) {
        value = next
        i++
      } else {
        value = null
      }
    }
    if (!name) {
      throw new AgentError("invalid_options", `Invalid Claude flag: ${flag}`)
    }
    if (Object.hasOwn(extra, name)) {
      throw new AgentError("invalid_options", `Duplicate Claude flag: --${name}`)
    }
    extra[name] = value
  }
  return extra
}

function toSdkMcpServer(server: McpServer): McpServerConfig {
  if ("url" in server) {
    return { type: "http", url: server.url, ...(server.headers ? { headers: server.headers } : {}) }
  }
  return {
    type: "stdio",
    command: server.command,
    ...(server.args ? { args: server.args } : {}),
    ...(server.env ? { env: server.env } : {}),
  }
}

export function buildQueryOptions({
  context,
  sdk,
  sessionId,
  parsedFlags,
  deniedTools,
  onSpawn,
}: {
  context: Context<ClaudeNative>
  sdk: ClaudeSdk
  sessionId: string
  parsedFlags: Record<string, string | null>
  deniedTools: Set<string>
  onSpawn: (proc: AgentProcess) => void
}): ClaudeSdkOptions {
  const native = context.native ?? {}

  const mcpServers: Record<string, McpServerConfig> = { ...native.mcpServers }
  for (const [name, server] of Object.entries(context.mcpServers)) {
    mcpServers[name] = toSdkMcpServer(server)
  }
  if (context.tools.length > 0) {
    const sdkTools = context.tools.map((entry) =>
      sdk.tool(entry.name, entry.description, entry.input.shape, (args) =>
        context.runTool(entry, args as Record<string, unknown>),
      ),
    )
    mcpServers[SERVER] = sdk.createSdkMcpServer({ name: SERVER, alwaysLoad: true, tools: sdkTools })
  }

  const extraArgs =
    context.flags.length > 0 || native.extraArgs
      ? { ...native.extraArgs, ...parsedFlags }
      : undefined

  return {
    permissionMode: "default",
    includePartialMessages: true,
    ...native,
    ...(context.access === "read-only" ? { tools: [...READ_ONLY_TOOLS] } : {}),
    ...(!context.projectSettings ? { settingSources: ["user"] } : {}),
    cwd: context.cwd,
    env: { ...context.env, ...native.env },
    ...(context.model !== undefined ? { model: context.model } : {}),
    ...(context.effort !== undefined ? { effort: context.effort as EffortLevel } : {}),
    ...(context.systemPrompt !== undefined
      ? { systemPrompt: { type: "preset", preset: "claude_code", append: context.systemPrompt } }
      : {}),
    ...(extraArgs ? { extraArgs } : {}),
    ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
    ...(context.resume ? { resume: context.resume } : { sessionId }),
    pathToClaudeCodeExecutable: context.path ?? "claude",
    spawnClaudeCodeProcess: ({ command, args }) => {
      const isNodeScript =
        args[0] !== undefined &&
        /\.[cm]?js$/i.test(args[0]) &&
        /(^|[\\/])node(\.exe)?$/i.test(command)
      const proc = isNodeScript ? context.launch(args[0]!, args.slice(1)) : context.launch(command, args)
      onSpawn(proc)
      return proc.child as SpawnedProcess
    },
    canUseTool: buildCanUseTool(context, deniedTools),
  }
}
