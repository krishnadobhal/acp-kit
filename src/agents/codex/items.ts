import { isRecord } from "../../core/records.ts"
import { SERVER } from "../../core/tools.ts"
import type { ToolKind } from "../../types.ts"
import type { FileUpdateChange, ThreadItem } from "./protocol.ts"

export function fileChangePaths(changes: FileUpdateChange[] | undefined, grantRoot?: string | null): string[] {
  const paths: string[] = []
  for (const change of changes ?? []) {
    paths.push(change.path)
    if (change.kind.type === "update" && change.kind.move_path) paths.push(change.kind.move_path)
  }
  if (grantRoot) paths.push(grantRoot)
  return [...new Set(paths)]
}

export function permissionProfilePaths(fileSystem: unknown): string[] {
  if (!isRecord(fileSystem)) return []
  const paths: string[] = []
  for (const key of ["read", "write"] as const) {
    const list = fileSystem[key]
    if (Array.isArray(list)) {
      for (const entry of list) if (typeof entry === "string") paths.push(entry)
    }
  }
  if (Array.isArray(fileSystem.entries)) {
    for (const entry of fileSystem.entries) {
      if (!isRecord(entry)) continue
      if (typeof entry.path === "string") paths.push(entry.path)
      else if (isRecord(entry.path) && typeof entry.path.path === "string") paths.push(entry.path.path)
    }
  }
  return [...new Set(paths)]
}

export function mcpOutput(item: ThreadItem): string | undefined {
  if (item.error?.message) return item.error.message
  if (!item.result) return undefined
  const texts: string[] = []
  for (const block of item.result.content ?? []) {
    if (isRecord(block) && typeof block.text === "string") texts.push(block.text)
  }
  if (texts.length > 0) return texts.join("\n")
  if (item.result.structuredContent !== null && item.result.structuredContent !== undefined) {
    return JSON.stringify(item.result.structuredContent)
  }
  return undefined
}

export function toolStartFor(
  item: ThreadItem,
): { id: string; name: string; kind: ToolKind; title: string; input?: Record<string, unknown> } | undefined {
  if (item.type === "commandExecution") {
    const command = item.command ?? ""
    return {
      id: item.id,
      name: "shell",
      kind: "command",
      title: command,
      input: { command, ...(item.cwd && { cwd: item.cwd }) },
    }
  }
  if (item.type === "fileChange") {
    const paths = fileChangePaths(item.changes)
    return {
      id: item.id,
      name: "fileChange",
      kind: "edit",
      title: paths.length > 0 ? paths.join(", ") : "Edit files",
      ...(paths.length > 0 && { input: { paths } }),
    }
  }
  if (item.type === "mcpToolCall") {
    const tool = item.tool ?? ""
    const title = item.server === SERVER ? tool : `${item.server ?? ""}: ${tool}`
    return {
      id: item.id,
      name: tool,
      kind: "tool",
      title,
      ...(isRecord(item.arguments) && { input: item.arguments }),
    }
  }
  if (item.type === "webSearch") {
    const query = item.query ?? ""
    return {
      id: item.id,
      name: "webSearch",
      kind: "fetch",
      title: query || "Web search",
      ...(query && { input: { query } }),
    }
  }
  return undefined
}
