import { randomUUID } from "node:crypto"
import type {
  EffortLevel,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk"
import type { Connect, Driver, Input, Outcome, TurnOptions } from "../../core/driver.ts"
import { AgentError } from "../../core/errors.ts"
import type { AgentProcess } from "../../core/process.ts"
import { Queue } from "../../core/queue.ts"
import type { ClaudeNative, Command, Model, StopReason, Usage } from "../../types.ts"
import {
  addUsage,
  emitAssistant,
  emitStreamEvent,
  emitUser,
  extractUsage,
  mapStopReason,
  resultErrorText,
  type StreamState,
} from "./messages.ts"
import { buildQueryOptions, parseFlags, type ClaudeSdk } from "./options.ts"

type ActiveTurn = {
  sentUuids: Set<string>
  stillQueued: Set<string>
  cancelled: boolean
  resultSeen: boolean
  lastStopReason?: StopReason
  interrupting?: Promise<void>
  usage?: Usage
  reportedUsd?: number
  resolve: (outcome: Outcome) => void
  reject: (error: unknown) => void
}

async function loadSdk(): Promise<ClaudeSdk> {
  try {
    return await import("@anthropic-ai/claude-agent-sdk")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
      throw new AgentError(
        "not_installed",
        'Claude requires @anthropic-ai/claude-agent-sdk. Run "npm install @anthropic-ai/claude-agent-sdk".',
        { cause: error },
      )
    }
    throw error
  }
}

export const connectClaude: Connect<ClaudeNative> = async (context) => {
  const parsedFlags = parseFlags(context.flags)
  const sdk = await loadSdk()
  const sessionId = context.resume ?? randomUUID()
  const stream: StreamState = {
    streamedMessages: new Set(),
    toolNames: new Map(),
    deniedTools: new Set(),
  }

  let proc: AgentProcess | undefined
  const options = buildQueryOptions({
    context,
    sdk,
    sessionId,
    parsedFlags,
    deniedTools: stream.deniedTools,
    onSpawn: (started) => {
      proc = started
    },
  })

  const queue = new Queue<SDKUserMessage>()
  const q = sdk.query({ prompt: queue, options })

  let init
  try {
    init = await q.initializationResult()
  } catch (error) {
    if (proc && (proc.child.exitCode !== null || proc.child.signalCode !== null)) {
      const exited = await proc.exited
      if (exited.message.includes("--await-initialize")) {
        throw new AgentError(
          "unsupported",
          'Claude Code 2.1.326 or newer is required to send mcpServers over stdin. Update Claude Code, or set native.mcpServersDelivery: "argv".',
          { cause: exited },
        )
      }
      throw exited
    }
    throw error
  }

  const models: Model[] = init.models.map((model) => ({
    id: model.value,
    name: model.displayName,
    efforts: model.supportedEffortLevels ?? [],
  }))

  const commands: Command[] = init.commands.map((command) => ({
    name: command.name,
    description: command.description,
    ...(command.argumentHint ? { hint: command.argumentHint } : {}),
  }))

  let activeTurn: ActiveTurn | undefined
  let sawLifecycle = false

  const finishCancelled = (turn: ActiveTurn) => {
    if (activeTurn !== turn || turn.interrupting) return
    if (turn.resultSeen && turn.stillQueued.size === 0) {
      activeTurn = undefined
      turn.resolve({ stopReason: "cancelled", usage: turn.usage, reportedUsd: turn.reportedUsd })
    }
  }

  const triggerInterrupt = (turn: ActiveTurn): Promise<void> => {
    const run = q
      .interrupt()
      .then((res) => {
        if (res?.still_queued) {
          for (const id of res.still_queued) turn.stillQueued.add(id)
        }
      })
      .catch(() => {})
    const chained = (turn.interrupting ?? Promise.resolve()).then(() => run)
    turn.interrupting = chained
    void chained.finally(() => {
      if (turn.interrupting === chained) turn.interrupting = undefined
      if (activeTurn === turn && turn.cancelled) finishCancelled(turn)
    })
    return chained
  }

  const handleLifecycle = (message: Record<string, unknown>) => {
    sawLifecycle = true
    const turn = activeTurn
    if (!turn) return
    const id = typeof message.command_uuid === "string" && message.command_uuid.length > 0 ? message.command_uuid : undefined
    const state = typeof message.state === "string" && message.state.length > 0 ? message.state : undefined
    if (!id || !state) return
    if (state === "started" && turn.cancelled && turn.stillQueued.has(id)) {
      void triggerInterrupt(turn)
    } else if (state === "completed" || state === "cancelled") {
      turn.sentUuids.delete(id)
      turn.stillQueued.delete(id)
      if (turn.cancelled) {
        finishCancelled(turn)
      } else if (turn.sentUuids.size === 0 && turn.lastStopReason !== undefined) {
        activeTurn = undefined
        turn.resolve({ stopReason: turn.lastStopReason, usage: turn.usage, reportedUsd: turn.reportedUsd })
      }
    }
  }

  const handleResult = (message: SDKResultMessage) => {
    const turn = activeTurn
    if (!turn) return

    turn.usage = addUsage(turn.usage, extractUsage(message))
    if (typeof message.total_cost_usd === "number") turn.reportedUsd = message.total_cost_usd
    turn.resultSeen = true

    const answered: string[] = []
    if (message.user_message_uuids) answered.push(...message.user_message_uuids)
    if (message.user_message_uuid) answered.push(message.user_message_uuid)
    for (const id of answered) {
      turn.sentUuids.delete(id)
      turn.stillQueued.delete(id)
    }

    if (turn.cancelled) {
      finishCancelled(turn)
      return
    }

    if (message.subtype === "error_max_turns") {
      activeTurn = undefined
      turn.resolve({ stopReason: "max_turns", usage: turn.usage, reportedUsd: turn.reportedUsd })
      return
    }

    if (message.subtype === "error_max_budget_usd") {
      activeTurn = undefined
      turn.resolve({ stopReason: "max_budget", usage: turn.usage, reportedUsd: turn.reportedUsd })
      return
    }

    if (message.subtype !== "success" || message.is_error) {
      activeTurn = undefined
      turn.reject(new AgentError("turn_failed", resultErrorText(message)))
      return
    }

    const stopReason = mapStopReason(message.stop_reason)
    turn.lastStopReason = stopReason
    const keepOpen = sawLifecycle
      ? turn.sentUuids.size > 0
      : answered.length > 0 && turn.sentUuids.size > 0 && message.queued_turn_count !== 0
    if (keepOpen) return

    activeTurn = undefined
    turn.resolve({
      stopReason,
      usage: turn.usage,
      reportedUsd: turn.reportedUsd,
    })
  }

  const handleMessage = (message: SDKMessage) => {
    const raw = message as unknown as Record<string, unknown>
    if (raw.type === "command_lifecycle") {
      handleLifecycle(raw)
      return
    }
    if ("parent_tool_use_id" in message && message.parent_tool_use_id !== null) return
    if (message.type === "stream_event") {
      if (!activeTurn?.cancelled) emitStreamEvent(message, stream, context.emit)
    } else if (message.type === "assistant") {
      if (!activeTurn?.cancelled) emitAssistant(message, stream, context.emit)
    } else if (message.type === "user") {
      if (!activeTurn?.cancelled) emitUser(message, stream, context.emit)
    } else if (message.type === "result") {
      handleResult(message)
    }
  }

  void (async () => {
    try {
      for await (const message of q) handleMessage(message)
    } catch (error) {
      // Let session's process-exit watcher report crashes with stderr when the child died.
      if (proc && (proc.child.exitCode !== null || proc.child.signalCode !== null)) return
      if (activeTurn) {
        const turn = activeTurn
        activeTurn = undefined
        turn.reject(error)
      }
    }
  })()

  const driver: Driver = {
    id: sessionId,
    models,
    async prompt(input: Input[], turnOptions: TurnOptions): Promise<Outcome> {
      let resolve!: (outcome: Outcome) => void
      let reject!: (error: unknown) => void
      const done = new Promise<Outcome>((res, rej) => {
        resolve = res
        reject = rej
      })

      const turn: ActiveTurn = {
        sentUuids: new Set(),
        stillQueued: new Set(),
        cancelled: false,
        resultSeen: false,
        resolve,
        reject,
      }
      activeTurn = turn
      stream.currentMessageId = undefined
      stream.streamedMessages.clear()
      stream.toolNames.clear()
      stream.deniedTools.clear()

      try {
        if (turnOptions.model !== undefined) await q.setModel(turnOptions.model)
        if (turnOptions.effort !== undefined) {
          await q.applyFlagSettings({ effortLevel: turnOptions.effort as EffortLevel })
        }
      } catch (error) {
        if (activeTurn === turn) activeTurn = undefined
        throw error
      }

      if (turn.cancelled) {
        if (activeTurn === turn) activeTurn = undefined
        return { stopReason: "cancelled" }
      }

      const content = input.map((part) =>
        part.type === "text"
          ? { type: "text" as const, text: part.text }
          : { type: "image" as const, source: { type: "base64" as const, media_type: part.mimeType, data: part.data } },
      )
      const uuid = randomUUID()
      turn.sentUuids.add(uuid)
      queue.push({
        type: "user",
        session_id: sessionId,
        parent_tool_use_id: null,
        uuid,
        message: { role: "user", content },
      } as SDKUserMessage)

      return done
    },

    async steer(text: string): Promise<void> {
      if (!activeTurn || activeTurn.cancelled) {
        throw new AgentError("not_running", "No turn is running.")
      }
      const uuid = randomUUID()
      activeTurn.sentUuids.add(uuid)
      queue.push({
        type: "user",
        session_id: sessionId,
        parent_tool_use_id: null,
        uuid,
        message: { role: "user", content: [{ type: "text", text }] },
      } as SDKUserMessage)
    },

    async cancel(): Promise<void> {
      if (!activeTurn) return
      activeTurn.cancelled = true
      await triggerInterrupt(activeTurn)
    },

    commands: async () => commands,
  }

  return driver
}
