import type { Options as ClaudeSdkOptions } from "@anthropic-ai/claude-agent-sdk"
import type { Tool } from "./core/tools.ts"

export type AgentName = "claude" | "codex" | "antigravity"

/**
 * - `read-only`: no edits and no commands. Claude and Codex only, because Antigravity can't be held to it.
 * - `ask` (default): what the agent asks about goes to `onPermission`, and is denied without one.
 * - `auto-edit`: like `ask`, but file edits inside `cwd` are allowed.
 * - `full`: everything is allowed and nothing is sandboxed.
 */
export type Access = "read-only" | "ask" | "auto-edit" | "full"

export type McpServer = { command: string; args?: string[]; env?: Record<string, string> } | { url: string; headers?: Record<string, string> }

export type ToolKind = "command" | "edit" | "read" | "fetch" | "tool" | "other"

export type PermissionRequest = {
  kind: ToolKind
  /** One line that says what the agent wants to do */
  title: string
  toolName?: string
  command?: string
  cwd?: string
  /** The files the agent wants to change or read */
  paths?: string[]
  input?: Record<string, unknown>
  /** Why the agent asks, when it says so */
  reason?: string
  toolId?: string
  /** The agent's own request, unchanged */
  raw: unknown
}

export type PermissionAnswer = "allow" | "deny" | { decision: "allow" | "deny"; reason?: string }

/** `signal` aborts when the turn ends, so an open dialog can close itself */
export type OnPermission = (request: PermissionRequest, context: { signal: AbortSignal }) => PermissionAnswer | Promise<PermissionAnswer>

export type Question = {
  question: string
  options: { label: string; description?: string }[]
  /** Several options may be chosen */
  multiple: boolean
  /** The answer is a password or the like */
  secret?: boolean
}

/** Returns the label of an option, several labels, or any other text. `null` declines */
export type OnQuestion = (question: Question, context: { signal: AbortSignal }) => string | string[] | null | Promise<string | string[] | null>

/** US dollars per million tokens. Without `cachedInput`, cached tokens cost as much as `input` */
export type Price = { input: number; output: number; cachedInput?: number }

export type SessionSettings = {
  /** Default: the current folder */
  cwd?: string
  model?: string
  /** Reasoning effort, in the agent's own words. See `session.models` */
  effort?: string
  /** Added to the agent's own system prompt */
  systemPrompt?: string
  /** Your own functions. They run in this process */
  tools?: Tool[]
  mcpServers?: Record<string, McpServer>
  /** Added to the current environment. `undefined` removes a variable */
  env?: Record<string, string | undefined>
  access?: Access
  onPermission?: OnPermission
  /** `false` leaves out the settings, hooks and MCP servers of the project folder. Default: true, as when the agent runs there by itself */
  projectSettings?: boolean
  /** Download public prices from models.dev to estimate what Codex and Antigravity cost. Claude reports its own cost */
  estimateCost?: boolean
  /** Prices by model id. They work without `estimateCost`, and win over downloaded ones */
  prices?: Record<string, Price>
  /** Default: 60 seconds */
  startTimeoutMs?: number
}

export type AgentSettings = SessionSettings & {
  /** The agent's executable: a path, or a name on PATH */
  path?: string
  /** Extra command-line flags for the agent */
  flags?: string[]
}

/** Passed to the Claude Agent SDK. `cwd`, `resume` and the permission callback stay with this package */
export type ClaudeNative = Omit<ClaudeSdkOptions, "cwd" | "resume" | "sessionId" | "canUseTool" | "abortController" | "spawnClaudeCodeProcess" | "pathToClaudeCodeExecutable">

export type CodexNative = {
  /** Values as in Codex's config.toml */
  config?: Record<string, unknown>
  /** Extra fields for app-server's `thread/start` and `thread/resume` */
  thread?: Record<string, unknown>
}

export type AntigravityNative = {
  /** `_meta` of the session request */
  meta?: Record<string, unknown>
  /** Values for the session's config options, by id */
  configOptions?: Record<string, string | boolean>
  /** Id of the sign-in method to use when Antigravity asks for one, for example `gemini-api-key` */
  authMethod?: string
}

export type NativeOptions = { claude: ClaudeNative; codex: CodexNative; antigravity: AntigravityNative }

export type KitOptions = SessionSettings & {
  /** `"decline"` tells the agent that nobody can answer */
  onQuestion: OnQuestion | "decline"
  agents?: { [A in AgentName]?: AgentSettings & { native?: NativeOptions[A] } }
}

export type StartOptions<A extends AgentName = AgentName> = AgentSettings & {
  agent: A
  native?: NativeOptions[A]
  onQuestion: OnQuestion | "decline"
  /** Id of an earlier session to go on with */
  resume?: string
  /** Aborts the start. A running session ends with `close()` */
  signal?: AbortSignal
}

export type InstalledAgent = {
  agent: AgentName
  installed: boolean
  path?: string
  version?: string
  /** What to do when it is not installed */
  problem?: string
}

export type Model = { id: string; name: string; efforts: string[] }

export type Command = { name: string; description: string; hint?: string }

export type PromptPart = { type: "text"; text: string } | { type: "image"; path: string } | { type: "image"; data: Uint8Array; mimeType: string }

export type Prompt = string | PromptPart[]

/** `inputTokens` includes `cachedInputTokens` */
export type Usage = { inputTokens: number; cachedInputTokens: number; outputTokens: number }

/** For the whole session so far. `estimated` is tokens times list price, not a bill, and starts at zero after a resume */
export type Cost = { usd: number; source: "reported" | "estimated" }

export type StopReason = "completed" | "cancelled" | "max_tokens" | "max_turns" | "max_budget" | "refusal"

export type TurnResult = {
  /** The agent's last message of the turn */
  text: string
  stopReason: StopReason
  usage?: Usage
  cost?: Cost
}

export type AgentEvent =
  | { type: "text"; text: string; messageId: string }
  | { type: "thinking"; text: string }
  | { type: "tool_start"; id: string; name: string; kind: ToolKind; title: string; input?: Record<string, unknown> }
  | { type: "tool_end"; id: string; name: string; status: "completed" | "failed" | "denied"; output?: string }
  | { type: "permission_denied"; request: PermissionRequest; reason: string }
  | { type: "done"; result: TurnResult }
