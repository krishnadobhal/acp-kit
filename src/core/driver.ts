import type { AgentProcess } from "./process.ts"
import type { RunTool, Tool } from "./tools.ts"
import type { Access, AgentEvent, Command, McpServer, Model, PermissionRequest, Question, StopReason, Usage } from "../types.ts"

/** What an agent hears when its question is declined */
export const NOBODY = "Nobody can answer questions in this session. Decide yourself and go on."

export type TurnOptions = { model?: string; effort?: string }

/** `data` is base64 */
export type Input = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }

/** `reportedUsd` is the agent's own figure for the whole session. `model` is the id to look up a price for */
export type Outcome = { stopReason: StopReason; usage?: Usage; reportedUsd?: number; model?: string }

/** What one agent has to do. Everything the agents share lives in session.ts */
export type Driver = {
  id: string
  models: Model[]
  /** Runs until the turn ends. A failed turn rejects. `model` and `effort` stay for later turns */
  prompt(input: Input[], options: TurnOptions): Promise<Outcome>
  /** Adds a message to the running turn. Rejects with `not_running` when it came too late */
  steer(text: string): Promise<void>
  /** Asks the agent to stop. `prompt` then resolves with `cancelled` */
  cancel(): Promise<void>
  commands(): Promise<Command[]>
}

/** Everything a driver gets from the session */
export type Context<Native> = {
  cwd: string
  access: Access
  /** Complete: the driver passes it on as it is */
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
  /** Finds the program and starts it, or throws `not_installed`. The session stops the process, also when the start fails */
  launch(program: string, args: string[]): AgentProcess
  /** The address of the local MCP server for `tools`, or undefined without tools */
  toolServer(): Promise<{ url: string; headers: Record<string, string> } | undefined>
  runTool: RunTool
  /** Ignored outside a turn */
  emit(event: Exclude<AgentEvent, { type: "done" | "permission_denied" }>): void
  /** Applies `access` and `onPermission`. Never rejects */
  decide(request: PermissionRequest): Promise<{ allow: boolean; reason: string }>
  /** The chosen labels or free text, or null when declined or when the turn ended. Never rejects */
  askQuestion(question: Question): Promise<string[] | null>
}

export type Connect<Native> = (context: Context<Native>) => Promise<Driver>
