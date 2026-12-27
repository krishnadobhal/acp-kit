import type { Connect, Input, Outcome, TurnOptions } from "../../core/driver.ts"
import { AgentError } from "../../core/errors.ts"
import { isRecord } from "../../core/records.ts"
import type { CodexNative, Command, Model, StopReason, Usage } from "../../types.ts"
import { createRequestHandler } from "./approvals.ts"
import { buildThreadParams, untrustedProjectFlag } from "./config.ts"
import { mcpOutput, toolStartFor } from "./items.ts"
import { textInput, type AsyncQuestion, type ModelListPage, type ThreadItem, type ThreadResponse, type TokenCounts, type UserInput } from "./protocol.ts"
import { openRpc } from "./rpc.ts"
import { createSkills } from "./skills.ts"

type SubTurnWaiter = {
  resolve: (result: { status: string; errorMessage?: string }) => void
}

type ActiveRun = {
  turnIdPromise: Promise<string>
  resolveTurnId: (id: string) => void
  rejectTurnId: () => void
  turnId?: string
  turnStarted: boolean
  turnDone: boolean
  cancelled: boolean
  cancelBuild: () => void
  waiter?: SubTurnWaiter
  pendingQuestions: Promise<void>[]
  followUps: string[]
}

function deferredTurnId() {
  let resolveTurnId!: (id: string) => void
  let rejectTurnId!: () => void
  const turnIdPromise = new Promise<string>((resolve, reject) => {
    resolveTurnId = resolve
    rejectTurnId = () => reject(new AgentError("not_running", "No turn is running"))
  })
  turnIdPromise.catch(() => {})
  return { turnIdPromise, resolveTurnId, rejectTurnId }
}

const subtractUsage = (later: TokenCounts, earlier: TokenCounts): Usage => ({
  inputTokens: Math.max(0, later.inputTokens - earlier.inputTokens),
  cachedInputTokens: Math.max(0, later.cachedInputTokens - earlier.cachedInputTokens),
  outputTokens: Math.max(0, later.outputTokens - earlier.outputTokens),
})

export const connectCodex: Connect<CodexNative> = async (context) => {
  const args = [
    "app-server",
    ...(context.projectSettings ? [] : ["-c", untrustedProjectFlag(context.cwd)]),
    ...context.flags,
  ]
  const proc = context.launch(context.path ?? "codex", args)

  let threadId = ""
  let activeRun: ActiveRun | undefined
  let lastKnownTotal: TokenCounts | undefined
  let turnBaseline: TokenCounts | undefined
  let turnSawUsage = false

  const itemsById = new Map<string, ThreadItem>()
  const startedTools = new Set<string>()
  const handleRequest = createRequestHandler(context, itemsById)

  const askAsyncQuestions = (run: ActiveRun, questions: AsyncQuestion[]) => {
    const task = (async () => {
      const parts: string[] = []
      for (const q of questions) {
        if (run.cancelled) return
        const answer = await context.askQuestion({
          question: q.title,
          options: (q.options ?? []).map((label) => ({ label })),
          multiple: false,
        })
        if (run.cancelled) return
        if (answer && answer.length > 0) parts.push(`${q.title}\n${answer.join(", ")}`)
      }
      if (run.cancelled || parts.length === 0) return
      const text = parts.join("\n\n")
      if (!run.turnDone && run.turnId) {
        try {
          await rpc.call("turn/steer", {
            threadId,
            expectedTurnId: run.turnId,
            input: [textInput(text)],
          })
          return
        } catch {
          // Turn ended before steer arrived; fall back to a follow-up turn
        }
      }
      if (!run.cancelled) run.followUps.push(text)
    })()
    run.pendingQuestions.push(task)
  }

  const handleNotification = (method: string, rawParams: unknown) => {
    if (!isRecord(rawParams)) return
    if (rawParams.threadId !== threadId) return

    if (method === "item/agentMessage/delta") {
      if (typeof rawParams.delta === "string" && typeof rawParams.itemId === "string") {
        context.emit({ type: "text", text: rawParams.delta, messageId: rawParams.itemId })
      }
      return
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      if (typeof rawParams.delta === "string") {
        context.emit({ type: "thinking", text: rawParams.delta })
      }
      return
    }

    if (method === "item/started" && isRecord(rawParams.item)) {
      const item = rawParams.item as ThreadItem
      itemsById.set(item.id, item)
      const started = toolStartFor(item)
      if (started) {
        startedTools.add(item.id)
        context.emit({ type: "tool_start", ...started })
      }
      return
    }

    if (method === "item/completed" && isRecord(rawParams.item)) {
      const item = rawParams.item as ThreadItem
      if (item.type === "agentMessage" && Array.isArray(item.questions) && item.questions.length > 0 && activeRun) {
        askAsyncQuestions(activeRun, item.questions)
        return
      }
      const started = toolStartFor(item)
      if (started) {
        if (!startedTools.has(item.id)) {
          context.emit({ type: "tool_start", ...started })
        }
        startedTools.delete(item.id)
        itemsById.delete(item.id)
        const status = item.status === "declined" ? "denied" : item.status === "failed" ? "failed" : "completed"
        const output =
          item.type === "commandExecution"
            ? item.aggregatedOutput ?? undefined
            : item.type === "mcpToolCall"
              ? mcpOutput(item)
              : undefined
        context.emit({
          type: "tool_end",
          id: item.id,
          name: started.name,
          status,
          ...(output !== undefined && { output }),
        })
      }
      return
    }

    if (method === "thread/tokenUsage/updated" && isRecord(rawParams.tokenUsage)) {
      const total = rawParams.tokenUsage.total as TokenCounts | undefined
      const last = rawParams.tokenUsage.last as TokenCounts | undefined
      if (!total) return
      if (!turnBaseline && last) {
        turnBaseline = subtractUsage(total, last)
      }
      lastKnownTotal = {
        inputTokens: total.inputTokens,
        cachedInputTokens: total.cachedInputTokens,
        outputTokens: total.outputTokens,
      }
      turnSawUsage = true
      return
    }

    if (method === "turn/completed" && isRecord(rawParams.turn) && activeRun) {
      const turn = rawParams.turn as { id?: string; status?: string; error?: { message?: string } | null }
      if (activeRun.turnId && turn.id && turn.id !== activeRun.turnId) return
      activeRun.turnDone = true
      const waiter = activeRun.waiter
      activeRun.waiter = undefined
      waiter?.resolve({ status: turn.status ?? "completed", errorMessage: turn.error?.message })
    }
  }

  const rpc = openRpc(proc, { request: handleRequest, notification: handleNotification })

  await rpc.call("initialize", {
    clientInfo: { name: "acp-kit", title: "acp-kit", version: "1" },
    capabilities: { experimentalApi: true, requestAttestation: false },
  })
  rpc.notify("initialized")

  const ownServer = await context.toolServer()
  const threadParams = buildThreadParams(context, ownServer)
  const threadResponse = context.resume
    ? await rpc.call<ThreadResponse>("thread/resume", {
        ...threadParams,
        threadId: context.resume,
        excludeTurns: true,
      })
    : await rpc.call<ThreadResponse>("thread/start", threadParams)

  threadId = threadResponse.thread.id
  let currentModel = context.model ?? threadResponse.model
  let currentEffort = context.effort

  const models: Model[] = []
  let cursor: string | null = null
  do {
    const page: ModelListPage = await rpc.call("model/list", cursor ? { cursor } : {})
    for (const entry of page.data ?? []) {
      if (entry.hidden) continue
      models.push({
        id: entry.model,
        name: entry.displayName,
        efforts: (entry.supportedReasoningEfforts ?? []).map((effort) => effort.reasoningEffort),
      })
    }
    cursor = page.nextCursor ?? null
  } while (cursor)

  const { loadSkills, buildInput } = createSkills(rpc, context.cwd)

  const runSubTurn = async (run: ActiveRun, input: UserInput[], isFirst: boolean): Promise<{ status: string; errorMessage?: string }> => {
    if (run.cancelled) {
      run.rejectTurnId()
      return { status: "interrupted" }
    }
    if (!isFirst) Object.assign(run, deferredTurnId())
    run.turnId = undefined
    run.turnDone = false
    run.turnStarted = true
    const completed = new Promise<{ status: string; errorMessage?: string }>((resolve) => {
      run.waiter = { resolve }
    })
    try {
      const response = await rpc.call<{ turn: { id: string } }>("turn/start", {
        threadId,
        input,
        ...(currentModel !== undefined && { model: currentModel }),
        ...(currentEffort !== undefined && { effort: currentEffort }),
      })
      run.turnId = response.turn.id
      run.resolveTurnId(response.turn.id)
    } catch (error) {
      run.rejectTurnId()
      throw error
    }
    return completed
  }

  return {
    id: threadId,
    models,

    async prompt(input: Input[], options: TurnOptions): Promise<Outcome> {
      if (options.model !== undefined) currentModel = options.model
      if (options.effort !== undefined) currentEffort = options.effort

      turnBaseline = lastKnownTotal
      turnSawUsage = false

      let cancelBuild!: () => void
      const cancelledDuringBuild = new Promise<null>((resolve) => {
        cancelBuild = () => resolve(null)
      })
      const run: ActiveRun = {
        ...deferredTurnId(),
        turnStarted: false,
        turnDone: false,
        cancelled: false,
        cancelBuild,
        pendingQuestions: [],
        followUps: [],
      }
      activeRun = run

      try {
        const userInput = await Promise.race([buildInput(input), cancelledDuringBuild])
        if (!userInput || run.cancelled) {
          run.rejectTurnId()
          return { stopReason: "cancelled", ...(currentModel !== undefined && { model: currentModel }) }
        }

        let nextInput: UserInput[] | undefined = userInput
        let isFirst = true
        let stopReason: StopReason = "completed"

        while (nextInput) {
          const result = await runSubTurn(run, nextInput, isFirst)
          isFirst = false
          if (result.status === "failed") {
            throw new AgentError("turn_failed", result.errorMessage || "Turn failed")
          }
          if (result.status === "interrupted" || run.cancelled) {
            run.cancelled = true
            stopReason = "cancelled"
            break
          }

          while (run.pendingQuestions.length > 0) {
            const batch = run.pendingQuestions.splice(0)
            await Promise.all(batch)
          }
          if (run.cancelled) {
            stopReason = "cancelled"
            break
          }

          if (run.followUps.length > 0) {
            nextInput = [textInput(run.followUps.splice(0).join("\n\n"))]
          } else {
            nextInput = undefined
          }
        }

        const usage = turnSawUsage && lastKnownTotal && turnBaseline ? subtractUsage(lastKnownTotal, turnBaseline) : undefined
        return {
          stopReason,
          ...(usage && { usage }),
          ...(currentModel !== undefined && { model: currentModel }),
        }
      } finally {
        run.rejectTurnId()
        if (activeRun === run) activeRun = undefined
        itemsById.clear()
        startedTools.clear()
      }
    },

    async steer(text: string) {
      const run = activeRun
      if (!run || run.cancelled) throw new AgentError("not_running", "No turn is running")
      let turnId: string
      try {
        turnId = await run.turnIdPromise
      } catch {
        throw new AgentError("not_running", "No turn is running")
      }
      if (!turnId || activeRun !== run || run.turnDone || run.cancelled) {
        throw new AgentError("not_running", "No turn is running")
      }
      try {
        await rpc.call("turn/steer", {
          threadId,
          expectedTurnId: turnId,
          input: [textInput(text)],
        })
      } catch (error) {
        throw new AgentError("not_running", error instanceof Error ? error.message : String(error), { cause: error })
      }
    },

    async cancel() {
      const run = activeRun
      if (!run) return
      run.cancelled = true
      run.cancelBuild()
      if (!run.turnStarted) {
        run.rejectTurnId()
        return
      }
      let turnId: string
      try {
        turnId = await run.turnIdPromise
      } catch {
        return
      }
      if (!turnId || run.turnDone) return
      await rpc.call("turn/interrupt", { threadId, turnId }).catch(() => {})
    },

    async commands(): Promise<Command[]> {
      const skills = await loadSkills()
      return skills.map(({ name, description }) => ({ name, description }))
    },
  }
}
