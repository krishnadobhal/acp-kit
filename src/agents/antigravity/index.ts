import { Readable, Writable } from "node:stream"
import { client, methods, ndJsonStream } from "@agentclientprotocol/sdk"
import type { ContentBlock, PromptResponse, SessionNotification, StopReason as AcpStopReason } from "@agentclientprotocol/sdk"
import type { Connect, Driver, Input, Outcome, TurnOptions } from "../../core/driver.ts"
import { AgentError } from "../../core/errors.ts"
import { isRecord } from "../../core/records.ts"
import type { AntigravityNative, Command, StopReason, Usage } from "../../types.ts"
import { createConfigOptions } from "./config-options.ts"
import { handlePermission } from "./permissions.ts"
import { handleElicitation } from "./questions.ts"
import { mapRpcError, openAntigravitySession } from "./setup.ts"
import { extractOutput, mapToolKind, mergeToolCall, ownToolName, toolName, type ToolState } from "./tools.ts"

type ActiveTurn = {
  cancelled: boolean
  usage?: Usage
  reportedUsd?: number
  pending: Set<Promise<void>>
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)

function parseUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.inputTokens !== "number" && typeof value.outputTokens !== "number") return undefined
  const cachedInputTokens = num(value.cachedReadTokens)
  const inputTokens = num(value.inputTokens) + cachedInputTokens + num(value.cachedWriteTokens)
  return { inputTokens, cachedInputTokens, outputTokens: num(value.outputTokens) }
}

function mapStopReason(reason: AcpStopReason): StopReason {
  if (reason === "end_turn") return "completed"
  if (reason === "max_turn_requests") return "max_turns"
  return reason
}

export const connectAntigravity: Connect<AntigravityNative> = async (context) => {
  if (context.access === "read-only") {
    throw new AgentError("unsupported", "Antigravity cannot enforce read-only access. Use claude or codex instead.")
  }
  if (!context.projectSettings) {
    throw new AgentError("unsupported", "Antigravity does not support projectSettings: false.")
  }

  const ownTools = new Set(context.tools.map((entry) => entry.name))
  const toolCalls = new Map<string, ToolState>()
  const startedTools = new Set<string>()
  let sessionId: string | undefined
  let config: ReturnType<typeof createConfigOptions> | undefined
  let activeTurn: ActiveTurn | undefined
  let messageNumber = 0
  let commands: Command[] | undefined
  let resolveCommands: ((value: Command[]) => void) | undefined
  const firstCommands = new Promise<Command[]>((resolve) => {
    resolveCommands = resolve
  })

  function handleUpdate(notification: SessionNotification) {
    const { update } = notification
    if (sessionId === undefined) {
      if (update.sessionUpdate !== "available_commands_update") return
    } else if (notification.sessionId !== sessionId) {
      return
    }

    if (update.sessionUpdate === "available_commands_update") {
      commands = update.availableCommands.map((cmd) => ({
        name: cmd.name,
        description: cmd.description,
        ...(cmd.input?.hint ? { hint: cmd.input.hint } : {}),
      }))
      resolveCommands?.(commands)
      resolveCommands = undefined
      return
    }

    if (update.sessionUpdate === "config_option_update") {
      config?.replace(update.configOptions)
      return
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      if (update.content.type === "text" && update.content.text) {
        context.emit({ type: "text", text: update.content.text, messageId: `message-${messageNumber}` })
      }
      return
    }

    if (update.sessionUpdate === "agent_thought_chunk") {
      if (update.content.type === "text" && update.content.text) {
        context.emit({ type: "thinking", text: update.content.text })
      }
      return
    }

    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const state = mergeToolCall(toolCalls, update)
      const own = ownToolName(state, ownTools)
      const displayName = own ?? toolName(state) ?? state.title ?? state.toolCallId
      if (!startedTools.has(state.toolCallId)) {
        startedTools.add(state.toolCallId)
        messageNumber += 1
        context.emit({
          type: "tool_start",
          id: state.toolCallId,
          name: displayName,
          kind: mapToolKind(state, Boolean(own ?? state.name)),
          title: state.title ?? displayName,
          ...(isRecord(state.rawInput) ? { input: state.rawInput } : {}),
        })
      }
      if (state.status === "completed" || state.status === "failed") {
        const output = extractOutput(state)
        context.emit({
          type: "tool_end",
          id: state.toolCallId,
          name: displayName,
          status: state.status,
          ...(output !== undefined ? { output } : {}),
        })
        toolCalls.delete(state.toolCallId)
        startedTools.delete(state.toolCallId)
      }
      return
    }

    if (update.sessionUpdate === "usage_update" && activeTurn) {
      const antigravity = isRecord(update._meta) && isRecord(update._meta.antigravity) ? update._meta.antigravity : undefined
      const usage = parseUsage(antigravity?.turnUsage)
      if (usage) activeTurn.usage = usage
      if (update.cost && update.cost.currency === "USD" && typeof update.cost.amount === "number") {
        activeTurn.reportedUsd = update.cost.amount
      }
    }
  }

  const permissionContext = {
    sessionId: () => sessionId,
    cwd: context.cwd,
    ownTools,
    toolCalls,
    decide: context.decide,
  }
  const questionContext = {
    sessionId: () => sessionId,
    hasActiveTurn: () => activeTurn !== undefined,
    askQuestion: context.askQuestion,
  }

  const proc = context.launch(context.path ?? "agy", ["acp", ...context.flags])
  const stream = ndJsonStream(
    Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>,
  )
  const connection = client({ name: "acp-kit" })
    .onRequest(methods.client.session.requestPermission, ({ params }) => handlePermission(params, permissionContext))
    .onRequest(methods.client.elicitation.create, ({ params }) => handleElicitation(params, questionContext))
    .onNotification(methods.client.session.update, ({ params }) => handleUpdate(params))
    .connect(stream)

  async function handleRpcError(error: unknown, fallback: "turn_failed" | "exited"): Promise<never> {
    if (connection.signal.aborted) {
      throw await proc.exited
    }
    throw mapRpcError(error, fallback)
  }

  const opened = await openAntigravitySession(context, connection, handleRpcError)
  sessionId = opened.id
  const options = createConfigOptions(opened.options, sessionId, connection, handleRpcError)
  config = options

  if (context.model !== undefined) await options.choose("model", context.model)
  if (context.effort !== undefined) await options.choose("thought_level", context.effort)
  for (const [id, value] of Object.entries(context.native.configOptions ?? {})) {
    await options.choose(id, value)
  }

  function recordPromptUsage(turn: ActiveTurn, response: PromptResponse) {
    const usage = parseUsage((response as { usage?: unknown }).usage)
    if (usage) turn.usage = usage
  }

  const driver: Driver = {
    id: sessionId,
    get models() {
      return options.models()
    },
    async prompt(input: Input[], turnOptions: TurnOptions): Promise<Outcome> {
      const turn: ActiveTurn = { cancelled: false, pending: new Set() }
      activeTurn = turn
      messageNumber += 1
      try {
        if (turnOptions.model !== undefined) await options.choose("model", turnOptions.model)
        if (turnOptions.effort !== undefined) await options.choose("thought_level", turnOptions.effort)
        if (turn.cancelled) {
          const model = options.currentModel()
          return { stopReason: "cancelled", ...(model ? { model } : {}) }
        }
        const blocks: ContentBlock[] = input.map((part) =>
          part.type === "text"
            ? { type: "text", text: part.text }
            : { type: "image", mimeType: part.mimeType, data: part.data },
        )
        const response = await connection.agent
          .request(methods.agent.session.prompt, { sessionId: sessionId!, prompt: blocks })
          .catch((error) => handleRpcError(error, "turn_failed"))
        recordPromptUsage(turn, response)
        while (turn.pending.size > 0) {
          await Promise.all([...turn.pending])
        }
        const model = options.currentModel()
        return {
          stopReason: mapStopReason(response.stopReason),
          ...(turn.usage ? { usage: turn.usage } : {}),
          ...(turn.reportedUsd !== undefined ? { reportedUsd: turn.reportedUsd } : {}),
          ...(model ? { model } : {}),
        }
      } finally {
        if (activeTurn === turn) activeTurn = undefined
      }
    },
    async steer(text: string): Promise<void> {
      const turn = activeTurn
      if (!turn) throw new AgentError("not_running", "No turn is running.")
      const tracked = connection.agent
        .request(methods.agent.session.prompt, { sessionId: sessionId!, prompt: [{ type: "text", text }] })
        .then(
          (response) => recordPromptUsage(turn, response),
          (error) => handleRpcError(error, "turn_failed"),
        )
        .finally(() => {
          turn.pending.delete(tracked)
        })
      // Avoid unhandled rejection if the main prompt fails before awaiting steered prompts.
      tracked.catch(() => {})
      turn.pending.add(tracked)
    },
    async cancel(): Promise<void> {
      if (activeTurn) activeTurn.cancelled = true
      await connection.agent.notify(methods.agent.session.cancel, { sessionId: sessionId! })
    },
    async commands(): Promise<Command[]> {
      if (commands !== undefined) return commands
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          firstCommands,
          new Promise<Command[]>((resolve) => {
            timer = setTimeout(() => resolve([]), 5_000)
            timer.unref()
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }

  return driver
}
