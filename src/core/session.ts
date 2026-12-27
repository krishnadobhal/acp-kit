import { createCostTracker } from "./cost.ts"
import type { Connect, Context, Driver, Outcome } from "./driver.ts"
import { AgentError, toAgentError } from "./errors.ts"
import { prepareInput } from "./input.ts"
import { validateOptions, type SessionOpenOptions } from "./options.ts"
import { askPermission, askUserQuestion, decidePermission, type PermissionContext } from "./permissions.ts"
import { listPrices } from "./prices.ts"
import { findProgram, launch as launchProcess, type AgentProcess } from "./process.ts"
import { Queue } from "./queue.ts"
import { serveTools, type Tool, type ToolResult } from "./tools.ts"
import type {
  AgentEvent,
  AgentName,
  Command,
  Cost,
  Model,
  OnQuestion,
  PermissionRequest,
  Price,
  Prompt,
  Question,
  TurnResult,
} from "../types.ts"

export type { SessionOpenOptions }

const DEFAULT_START_TIMEOUT_MS = 60_000
const CANCEL_TIMEOUT_MS = 10_000

export type SendOptions = {
  model?: string
  effort?: string
  signal?: AbortSignal
}

export type Turn = AsyncIterable<AgentEvent> & {
  result: Promise<TurnResult>
}

type ActiveTurn = {
  queue: Queue<AgentEvent>
  abortController: AbortController
  deniedTools: Set<string>
  lastMessageId?: string
  lastText: string
  promptStarted: boolean
  finished: boolean
  cancelTimer?: NodeJS.Timeout
  resolveResult: (result: TurnResult) => void
  rejectResult: (error: unknown) => void
}

type ToolServerHandle = {
  url: string
  headers: Record<string, string>
  close(): Promise<void>
}

export class Session {
  readonly id: string
  readonly agent: AgentName
  readonly models: Model[]

  private readonly driver: Driver
  private readonly permissions: PermissionContext
  private readonly onQuestion: OnQuestion | "decline"
  private readonly computeCost: (outcome: Outcome) => Promise<Cost | undefined>
  private process?: AgentProcess
  private toolServer?: ToolServerHandle
  private activeTurn?: ActiveTurn
  private endError?: AgentError
  private closing?: Promise<void>

  private constructor(
    driver: Driver,
    options: SessionOpenOptions<unknown>,
    downloadedPrices: Promise<Record<string, Price>> | undefined,
    proc: AgentProcess | undefined,
    toolServer: ToolServerHandle | undefined,
  ) {
    this.id = driver.id
    this.agent = options.agent
    this.models = driver.models
    this.driver = driver
    this.onQuestion = options.onQuestion
    this.computeCost = createCostTracker({ prices: options.prices, downloadedPrices })
    this.permissions = {
      cwd: options.cwd,
      access: options.access,
      onPermission: options.onPermission,
      signal: () => this.activeTurnSignal(),
      deny: (request, reason) => this.deny(request, reason),
    }
    this.process = proc
    this.toolServer = toolServer
  }

  static async open<Native>(connect: Connect<Native>, options: SessionOpenOptions<Native>): Promise<Session> {
    options.signal?.throwIfAborted()
    validateOptions(options)

    const downloadedPrices = options.estimateCost ? listPrices() : undefined
    let sessionRef: Session | undefined
    let openFailed = false
    let proc: AgentProcess | undefined
    let toolServerHandle: ToolServerHandle | undefined
    let toolServerPromise: Promise<ToolServerHandle> | undefined

    let rejectOnExit!: (error: AgentError) => void
    const exitDuringOpen = new Promise<never>((_, reject) => {
      rejectOnExit = reject
    })
    exitDuringOpen.catch(() => {})

    const runTool = (entry: Tool, input: Record<string, unknown>): Promise<ToolResult> => {
      if (!sessionRef) {
        return Promise.resolve({ content: [{ type: "text", text: "Session is not ready." }], isError: true })
      }
      return sessionRef.runTool(entry, input)
    }

    const context: Context<Native> = {
      cwd: options.cwd,
      access: options.access,
      env: options.env,
      path: options.path,
      flags: options.flags,
      model: options.model,
      effort: options.effort,
      systemPrompt: options.systemPrompt,
      tools: options.tools,
      mcpServers: options.mcpServers,
      projectSettings: options.projectSettings,
      native: options.native,
      resume: options.resume,
      launch(program, args) {
        if (openFailed) throw new AgentError("closed", "Session start was cancelled.")
        const executable = findProgram(program, options.env)
        if (!executable) {
          const hint = options.installHint ? ` Install it: ${options.installHint}` : ""
          throw new AgentError("not_installed", `Could not find "${program}".${hint}`)
        }
        const started = launchProcess({ file: executable, args, cwd: options.cwd, env: options.env })
        proc = started
        void started.exited.then((error) => rejectOnExit(error))
        return started
      },
      async toolServer() {
        if (openFailed) throw new AgentError("closed", "Session start was cancelled.")
        if (options.tools.length === 0) return undefined
        if (!toolServerPromise) {
          toolServerPromise = serveTools(options.tools, runTool).then((handle) => {
            toolServerHandle = handle
            return handle
          })
        }
        const handle = await toolServerPromise
        if (openFailed) {
          await handle.close().catch(() => {})
          throw new AgentError("closed", "Session start was cancelled.")
        }
        return { url: handle.url, headers: handle.headers }
      },
      runTool,
      emit(event) {
        sessionRef?.handleEmit(event)
      },
      decide(request) {
        if (!sessionRef) return Promise.resolve({ allow: false, reason: "Session is not ready." })
        return decidePermission(sessionRef.permissions, request)
      },
      askQuestion(question) {
        if (!sessionRef) return Promise.resolve(null)
        return sessionRef.askQuestion(question)
      },
    }

    const timeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
    let timeoutTimer: NodeJS.Timeout | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        reject(new AgentError("timeout", `Starting ${options.agent} timed out after ${timeoutMs} ms.`))
      }, timeoutMs)
      timeoutTimer.unref()
    })

    let abortListener: (() => void) | undefined
    const abortPromise = options.signal
      ? new Promise<never>((_, reject) => {
          abortListener = () => reject(options.signal!.reason)
          options.signal!.addEventListener("abort", abortListener, { once: true })
        })
      : undefined

    const races: Promise<Driver>[] = [connect(context), exitDuringOpen, timeoutPromise]
    if (abortPromise) races.push(abortPromise)

    try {
      const driver = await Promise.race(races)
      const session = new Session(driver, options, downloadedPrices, proc, toolServerHandle)
      sessionRef = session
      if (proc) void proc.exited.then((error) => session.handleProcessExit(error))
      return session
    } catch (error) {
      openFailed = true
      await proc?.stop().catch(() => {})
      if (toolServerHandle) {
        await toolServerHandle.close().catch(() => {})
      } else if (toolServerPromise) {
        await toolServerPromise.then((handle) => handle.close()).catch(() => {})
      }
      if (options.signal?.aborted) throw options.signal.reason
      throw toAgentError(error, "exited")
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (abortListener && options.signal) options.signal.removeEventListener("abort", abortListener)
    }
  }

  commands(): Promise<Command[]> {
    if (this.endError) return Promise.reject(this.endError)
    return this.driver.commands()
  }

  send(prompt: Prompt, options?: SendOptions): Turn {
    if (this.endError) throw this.endError
    if (this.activeTurn) throw new AgentError("busy", "A turn is already running.")

    const queue = new Queue<AgentEvent>()
    let resolveResult!: (result: TurnResult) => void
    let rejectResult!: (error: unknown) => void
    const result = new Promise<TurnResult>((resolve, reject) => {
      resolveResult = resolve
      rejectResult = reject
    })
    // Prevent unhandled rejections when the caller only iterates the turn or ignores result.
    result.catch(() => {})

    const turn: ActiveTurn = {
      queue,
      abortController: new AbortController(),
      deniedTools: new Set(),
      lastText: "",
      promptStarted: false,
      finished: false,
      resolveResult,
      rejectResult,
    }
    this.activeTurn = turn

    const signal = options?.signal
    const onAbort = () => {
      if (this.activeTurn === turn && !turn.finished) void this.cancel()
    }
    if (signal) {
      if (signal.aborted) turn.abortController.abort()
      else signal.addEventListener("abort", onAbort, { once: true })
    }

    const cleanupSignal = () => {
      if (signal) signal.removeEventListener("abort", onAbort)
    }

    void (async () => {
      try {
        if (turn.abortController.signal.aborted) {
          this.finishTurn(turn, { stopReason: "cancelled" }, undefined)
          return
        }
        const input = await prepareInput(prompt)
        if (turn.finished) return
        if (turn.abortController.signal.aborted) {
          this.finishTurn(turn, { stopReason: "cancelled" }, undefined)
          return
        }
        turn.promptStarted = true
        const outcome = await this.driver.prompt(input, { model: options?.model, effort: options?.effort })
        if (turn.finished) return
        const cost = await this.computeCost(outcome)
        if (turn.finished) return
        this.finishTurn(turn, outcome, cost)
      } catch (error) {
        if (turn.finished) return
        const fallback = error instanceof AgentError ? error.code : "turn_failed"
        this.failTurn(turn, toAgentError(error, fallback))
      } finally {
        cleanupSignal()
      }
    })()

    return {
      [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
      result,
    }
  }

  async steer(prompt: string): Promise<void> {
    if (this.endError) throw this.endError
    if (!this.activeTurn || this.activeTurn.finished) {
      throw new AgentError("not_running", "No turn is running.")
    }
    await this.driver.steer(prompt)
  }

  async cancel(): Promise<void> {
    const turn = this.activeTurn
    if (!turn || turn.finished) return
    turn.abortController.abort()
    if (!turn.promptStarted) return
    if (!turn.cancelTimer) {
      turn.cancelTimer = setTimeout(() => {
        if (turn.finished) return
        const error = new AgentError("exited", "The agent did not stop after cancel.")
        if (!this.endError) this.endError = error
        this.failTurn(turn, error)
        void this.process?.stop()
      }, CANCEL_TIMEOUT_MS)
      turn.cancelTimer.unref()
    }
    try {
      await this.driver.cancel()
    } catch {}
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closing = (async () => {
      const error = new AgentError("closed", "The session is closed.")
      if (!this.endError) this.endError = error
      if (this.activeTurn && !this.activeTurn.finished) {
        this.failTurn(this.activeTurn, error)
      }
      await this.process?.stop().catch(() => {})
      await this.toolServer?.close().catch(() => {})
    })()
    return this.closing
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  private activeTurnSignal(): AbortSignal | undefined {
    const turn = this.activeTurn
    return turn && !turn.finished ? turn.abortController.signal : undefined
  }

  private handleProcessExit(rawError: AgentError): void {
    const error = toAgentError(rawError, "exited")
    if (!this.endError) this.endError = error
    if (this.activeTurn && !this.activeTurn.finished) {
      this.failTurn(this.activeTurn, error)
    }
    void this.toolServer?.close().catch(() => {})
  }

  private finishTurn(turn: ActiveTurn, outcome: Outcome, cost: Cost | undefined): void {
    if (turn.finished) return
    turn.finished = true
    if (turn.cancelTimer) clearTimeout(turn.cancelTimer)
    turn.abortController.abort()
    if (this.activeTurn === turn) this.activeTurn = undefined
    const result: TurnResult = {
      text: turn.lastText,
      stopReason: outcome.stopReason,
      ...(outcome.usage ? { usage: outcome.usage } : {}),
      ...(cost ? { cost } : {}),
    }
    turn.queue.push({ type: "done", result })
    turn.queue.end()
    turn.resolveResult(result)
  }

  private failTurn(turn: ActiveTurn, error: AgentError): void {
    if (turn.finished) return
    turn.finished = true
    if (turn.cancelTimer) clearTimeout(turn.cancelTimer)
    turn.abortController.abort()
    if (this.activeTurn === turn) this.activeTurn = undefined
    turn.queue.end(error)
    turn.rejectResult(error)
  }

  private handleEmit(event: Exclude<AgentEvent, { type: "done" | "permission_denied" }>): void {
    const turn = this.activeTurn
    if (!turn || turn.finished) return
    if (event.type === "text") {
      if (event.messageId !== turn.lastMessageId) {
        turn.lastMessageId = event.messageId
        turn.lastText = event.text
      } else {
        turn.lastText += event.text
      }
    }
    if (event.type === "tool_end" && turn.deniedTools.has(event.id)) {
      turn.queue.push({ ...event, status: "denied" })
      return
    }
    turn.queue.push(event)
  }

  private deny(request: PermissionRequest, reason: string): { allow: false; reason: string } {
    const turn = this.activeTurn
    if (turn && !turn.finished) {
      if (request.toolId) turn.deniedTools.add(request.toolId)
      turn.queue.push({ type: "permission_denied", request, reason })
    }
    return { allow: false, reason }
  }

  private async runTool(entry: Tool, input: Record<string, unknown>): Promise<ToolResult> {
    if (entry.needsApproval) {
      const request: PermissionRequest = {
        kind: "tool",
        title: entry.name,
        toolName: entry.name,
        input,
        raw: { name: entry.name, input },
      }
      if (this.permissions.onPermission) {
        const decision = await askPermission(this.permissions, request, this.permissions.onPermission)
        if (!decision.allow) {
          return { content: [{ type: "text", text: `Not allowed: ${decision.reason}` }], isError: true }
        }
      } else if (this.permissions.access !== "full") {
        const decision = this.deny(request, "Denied because no onPermission callback was provided.")
        return { content: [{ type: "text", text: `Not allowed: ${decision.reason}` }], isError: true }
      }
    }
    try {
      const output = await entry.run(input)
      const text = typeof output === "string" ? output : JSON.stringify(output) ?? "null"
      return { content: [{ type: "text", text }] }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { content: [{ type: "text", text: message }], isError: true }
    }
  }

  private askQuestion(question: Question): Promise<string[] | null> {
    return askUserQuestion(this.onQuestion, this.activeTurnSignal(), question)
  }
}
