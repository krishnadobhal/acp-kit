import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk"
import type { Context } from "../../core/driver.ts"
import { isRecord } from "../../core/records.ts"
import type { ClaudeNative, StopReason, Usage } from "../../types.ts"
import { stripOwnPrefix, toolMeta } from "./permissions.ts"

export type StreamState = {
  currentMessageId?: string
  streamedMessages: Set<string>
  toolNames: Map<string, string>
  deniedTools: Set<string>
}

export function extractResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text)
  }
  return parts.length > 0 ? parts.join("") : undefined
}

export function extractUsage(message: SDKResultMessage): Usage | undefined {
  const usage = message.usage
  if (!usage) return undefined
  const cached = usage.cache_read_input_tokens ?? 0
  const created = usage.cache_creation_input_tokens ?? 0
  return {
    inputTokens: (usage.input_tokens ?? 0) + cached + created,
    cachedInputTokens: cached,
    outputTokens: usage.output_tokens ?? 0,
  }
}

export function addUsage(base: Usage | undefined, extra: Usage | undefined): Usage | undefined {
  if (!extra) return base
  if (!base) return extra
  return {
    inputTokens: base.inputTokens + extra.inputTokens,
    cachedInputTokens: base.cachedInputTokens + extra.cachedInputTokens,
    outputTokens: base.outputTokens + extra.outputTokens,
  }
}

export function mapStopReason(stopReason: string | null): StopReason {
  if (stopReason === "refusal") return "refusal"
  if (stopReason === "max_tokens") return "max_tokens"
  return "completed"
}

export function resultErrorText(message: SDKResultMessage): string {
  if (message.subtype !== "success" && message.errors.length > 0) return message.errors.join("; ")
  if (message.subtype === "success" && message.result) return message.result
  return message.subtype
}

export function emitStreamEvent(
  message: SDKPartialAssistantMessage,
  state: StreamState,
  emit: Context<ClaudeNative>["emit"],
): void {
  const event = message.event
  if (event.type === "message_start") {
    state.currentMessageId = event.message.id
    return
  }
  if (event.type !== "content_block_delta") return
  if (event.delta.type === "text_delta" && event.delta.text) {
    const messageId = state.currentMessageId ?? message.uuid
    state.streamedMessages.add(messageId)
    emit({ type: "text", text: event.delta.text, messageId })
  } else if (event.delta.type === "thinking_delta" && event.delta.thinking) {
    emit({ type: "thinking", text: event.delta.thinking })
  }
}

export function emitAssistant(
  message: SDKAssistantMessage,
  state: StreamState,
  emit: Context<ClaudeNative>["emit"],
): void {
  const messageId = message.message.id
  const wasStreamed = state.streamedMessages.has(messageId)
  const content = message.message.content
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (block.type === "text" && !wasStreamed && block.text) {
      emit({ type: "text", text: block.text, messageId })
    } else if (block.type === "tool_use") {
      if (block.name === "AskUserQuestion") continue
      const name = stripOwnPrefix(block.name)
      const input = isRecord(block.input) ? block.input : undefined
      const { kind, title } = toolMeta(name, input)
      state.toolNames.set(block.id, name)
      emit({ type: "tool_start", id: block.id, name, kind, title, ...(input ? { input } : {}) })
    }
  }
}

export function emitUser(
  message: SDKUserMessage,
  state: StreamState,
  emit: Context<ClaudeNative>["emit"],
): void {
  const content = message.message.content
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (typeof block !== "object" || block === null || block.type !== "tool_result") continue
    const id = block.tool_use_id
    const name = state.toolNames.get(id)
    if (!name) continue
    state.toolNames.delete(id)
    const denied = state.deniedTools.delete(id)
    const status = denied ? "denied" : block.is_error ? "failed" : "completed"
    const output = extractResultText(block.content)
    emit({ type: "tool_end", id, name, status, ...(output !== undefined ? { output } : {}) })
  }
}
