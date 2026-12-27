import { NOBODY, type Context } from "../../core/driver.ts"
import { isRecord } from "../../core/records.ts"
import { SERVER } from "../../core/tools.ts"
import type { CodexNative, PermissionRequest, ToolKind } from "../../types.ts"
import { fileChangePaths, permissionProfilePaths } from "./items.ts"
import type { ThreadItem } from "./protocol.ts"
import { RpcError } from "./rpc.ts"

export function createRequestHandler(context: Context<CodexNative>, itemsById: Map<string, ThreadItem>) {
  return async (method: string, rawParams: unknown): Promise<unknown> => {
    const params = isRecord(rawParams) ? rawParams : {}

    if (method === "item/commandExecution/requestApproval") {
      const itemId = typeof params.itemId === "string" ? params.itemId : undefined
      const remembered = itemId ? itemsById.get(itemId) : undefined
      const command = typeof params.command === "string" ? params.command : remembered?.command
      const cwd = typeof params.cwd === "string" ? params.cwd : remembered?.cwd
      const reason = typeof params.reason === "string" ? params.reason : undefined
      const request: PermissionRequest = {
        kind: "command",
        title: command ?? "Run command",
        toolName: "shell",
        ...(command !== undefined && { command }),
        ...(cwd !== undefined && { cwd }),
        ...(reason !== undefined && { reason }),
        ...(itemId !== undefined && { toolId: itemId }),
        raw: rawParams,
      }
      const { allow } = await context.decide(request)
      return { decision: allow ? "accept" : "decline" }
    }

    if (method === "item/fileChange/requestApproval") {
      const itemId = typeof params.itemId === "string" ? params.itemId : undefined
      const remembered = itemId ? itemsById.get(itemId) : undefined
      const changePaths = fileChangePaths(remembered?.changes)
      const grantRoot = typeof params.grantRoot === "string" && params.grantRoot ? params.grantRoot : null
      const paths = changePaths.length > 0 ? (grantRoot ? [...new Set([...changePaths, grantRoot])] : changePaths) : []
      const reason = typeof params.reason === "string" ? params.reason : undefined
      const request: PermissionRequest = {
        // A grantRoot covers future edits too, so auto-edit must still ask
        kind: grantRoot ? "other" : "edit",
        title: paths.length > 0 ? paths.join(", ") : grantRoot ?? "Edit files",
        ...(paths.length > 0 && { paths }),
        ...(reason !== undefined && { reason }),
        ...(itemId !== undefined && { toolId: itemId }),
        raw: rawParams,
      }
      const { allow } = await context.decide(request)
      return { decision: allow ? "accept" : "decline" }
    }

    if (method === "item/permissions/requestApproval") {
      const itemId = typeof params.itemId === "string" ? params.itemId : undefined
      const reason = typeof params.reason === "string" ? params.reason : undefined
      const cwd = typeof params.cwd === "string" ? params.cwd : undefined
      const requested = isRecord(params.permissions) ? params.permissions : {}
      const paths = permissionProfilePaths(requested.fileSystem)
      const hasNetwork = isRecord(requested.network) && requested.network.enabled === true
      const kind: ToolKind = hasNetwork && !requested.fileSystem ? "fetch" : "other"
      const request: PermissionRequest = {
        kind,
        title: reason ?? "Additional permissions",
        ...(cwd !== undefined && { cwd }),
        ...(paths.length > 0 && { paths }),
        ...(reason !== undefined && { reason }),
        ...(itemId !== undefined && { toolId: itemId }),
        raw: rawParams,
      }
      const { allow } = await context.decide(request)
      if (!allow) return { permissions: {}, scope: "turn" }
      const granted: Record<string, unknown> = {}
      if (requested.network) granted.network = requested.network
      if (requested.fileSystem) granted.fileSystem = requested.fileSystem
      return { permissions: granted, scope: "turn" }
    }

    if (method === "mcpServer/elicitation/request") {
      const meta = isRecord(params._meta) ? params._meta : undefined
      if (meta?.codex_approval_kind !== "mcp_tool_call") {
        return { action: "decline", content: null, _meta: null }
      }
      const serverName = typeof params.serverName === "string" ? params.serverName : ""
      if (serverName === SERVER) {
        return { action: "accept", content: {}, _meta: null }
      }
      const toolName =
        typeof meta.tool_name === "string"
          ? meta.tool_name
          : typeof meta.toolName === "string"
            ? meta.toolName
            : undefined
      const itemId =
        typeof meta.item_id === "string"
          ? meta.item_id
          : typeof meta.itemId === "string"
            ? meta.itemId
            : typeof params.itemId === "string"
              ? params.itemId
              : undefined
      const reason = typeof params.message === "string" ? params.message : undefined
      const request: PermissionRequest = {
        kind: "tool",
        title: reason ?? (toolName ? `${serverName}: ${toolName}` : serverName),
        ...(toolName !== undefined && { toolName }),
        ...(reason !== undefined && { reason }),
        ...(itemId !== undefined && { toolId: itemId }),
        raw: rawParams,
      }
      const { allow } = await context.decide(request)
      return { action: allow ? "accept" : "decline", content: allow ? {} : null, _meta: null }
    }

    if (method === "item/tool/requestUserInput") {
      const questions = Array.isArray(params.questions) ? params.questions : []
      const answers: Record<string, { answers: string[] }> = {}
      for (const entry of questions) {
        if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.question !== "string") continue
        const rawOptions = Array.isArray(entry.options) ? entry.options : []
        const options = rawOptions
          .filter(isRecord)
          .filter((opt) => typeof opt.label === "string")
          .map((opt) => ({
            label: opt.label as string,
            ...(typeof opt.description === "string" && opt.description && { description: opt.description }),
          }))
        const answer = await context.askQuestion({
          question: entry.question,
          options,
          multiple: false,
          ...(entry.isSecret === true && { secret: true }),
        })
        answers[entry.id] = { answers: answer ?? [NOBODY] }
      }
      return { answers }
    }

    throw new RpcError(-32601, `Unknown method: ${method}`)
  }
}
