import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk"
import { NOBODY, type Context } from "../../core/driver.ts"
import { isRecord } from "../../core/records.ts"
import { SERVER } from "../../core/tools.ts"
import type { ClaudeNative, PermissionRequest, ToolKind } from "../../types.ts"

export const OWN_TOOL_PREFIX = `mcp__${SERVER}__`

export function stripOwnPrefix(name: string): string {
  return name.startsWith(OWN_TOOL_PREFIX) ? name.slice(OWN_TOOL_PREFIX.length) : name
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function toolKind(name: string): ToolKind {
  if (name === "Bash" || name === "PowerShell") return "command"
  if (name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit") return "edit"
  if (name === "Read" || name === "Glob" || name === "Grep") return "read"
  if (name === "WebFetch" || name === "WebSearch") return "fetch"
  return "tool"
}

function toolPaths(input: Record<string, unknown> | undefined): string[] | undefined {
  if (!input) return undefined
  const paths: string[] = []
  for (const key of ["file_path", "notebook_path", "path"] as const) {
    const value = stringOf(input[key])
    if (value && !paths.includes(value)) paths.push(value)
  }
  return paths.length > 0 ? paths : undefined
}

export function toolMeta(name: string, input: Record<string, unknown> | undefined): { kind: ToolKind; title: string } {
  const kind = toolKind(name)
  if (kind === "command") {
    const command = stringOf(input?.command)
    if (command) return { kind, title: command }
  }
  const detail =
    stringOf(input?.file_path) ??
    stringOf(input?.notebook_path) ??
    stringOf(input?.path) ??
    stringOf(input?.url) ??
    stringOf(input?.query)
  return { kind, title: detail ? `${name} ${detail}` : name }
}

export function buildCanUseTool(context: Context<ClaudeNative>, deniedTools: Set<string>): CanUseTool {
  return async (toolName, input, options) => {
    if (toolName.startsWith(OWN_TOOL_PREFIX) && (!options.mcpServer || options.mcpServer.source === "sdk")) {
      return { behavior: "allow", updatedInput: input }
    }
    if (toolName === "AskUserQuestion") {
      const questions = Array.isArray(input.questions) ? input.questions : []
      const answers: Record<string, string> = {}
      for (const entry of questions) {
        if (!isRecord(entry) || typeof entry.question !== "string") continue
        const rawOptions = Array.isArray(entry.options) ? entry.options : []
        const questionOptions = rawOptions
          .filter((opt): opt is Record<string, unknown> => isRecord(opt) && typeof opt.label === "string")
          .map((opt) => ({
            label: opt.label as string,
            ...(typeof opt.description === "string" ? { description: opt.description } : {}),
          }))
        const answer = await context.askQuestion({
          question: entry.question,
          options: questionOptions,
          multiple: Boolean(entry.multiSelect),
        })
        if (answer === null) return { behavior: "deny", message: NOBODY }
        answers[entry.question] = answer.join(", ")
      }
      return { behavior: "allow", updatedInput: { ...input, answers } }
    }

    const { kind, title } = toolMeta(toolName, input)
    const command = kind === "command" ? stringOf(input.command) : undefined
    const cwd = kind === "command" ? (stringOf(input.cwd) ?? context.cwd) : undefined
    const paths = toolPaths(input)
    const request: PermissionRequest = {
      kind,
      title,
      toolName,
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(paths ? { paths } : {}),
      input,
      ...(options.decisionReason !== undefined ? { reason: options.decisionReason } : {}),
      toolId: options.toolUseID,
      raw: { toolName, input, ...options },
    }
    const decision = await context.decide(request)
    if (decision.allow) return { behavior: "allow", updatedInput: input }
    deniedTools.add(options.toolUseID)
    return { behavior: "deny", message: decision.reason }
  }
}
