import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deflateSync } from "node:zlib"
import { z } from "zod"
import {
  AgentError,
  start,
  tool,
  type AgentEvent,
  type AgentName,
  type Cost,
  type OnPermission,
  type OnQuestion,
  type Session,
  type Usage,
} from "../src/index.ts"

const ALL_AGENTS: readonly AgentName[] = ["claude", "codex", "antigravity"]
const CHECK_NAMES = [
  "start",
  "text",
  "tool",
  "deny",
  "edit",
  "image",
  "question",
  "steer",
  "cancel",
  "commands",
  "usage",
  "resume",
  "missing session",
] as const

type CheckName = (typeof CHECK_NAMES)[number]

type CheckResult = {
  agent: AgentName
  check: CheckName
  passed: boolean
  seconds: number
  reason: string
}

const CHECK_TIMEOUT_MS = 180_000
const MODEL_ENV: Record<AgentName, string> = {
  claude: "ACP_KIT_MODEL_CLAUDE",
  codex: "ACP_KIT_MODEL_CODEX",
  antigravity: "ACP_KIT_MODEL_ANTIGRAVITY",
}

function parseAgents(argv: string[]): AgentName[] {
  if (argv.length === 0) return [...ALL_AGENTS]
  const chosen: AgentName[] = []
  for (const arg of argv) {
    if (!ALL_AGENTS.includes(arg as AgentName)) {
      console.error(`Unknown agent "${arg}". Choose from: ${ALL_AGENTS.join(", ")}`)
      process.exit(1)
    }
    if (!chosen.includes(arg as AgentName)) chosen.push(arg as AgentName)
  }
  return chosen
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(data.length, 0)
  header.write(type, 4, 4, "ascii")
  const body = Buffer.concat([header.subarray(4), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([header, data, crc])
}

function solidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const row = y * stride
    raw[row] = 0
    for (let x = 0; x < width; x++) {
      const px = row + 1 + x * 3
      raw[px] = r
      raw[px + 1] = g
      raw[px + 2] = b
    }
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

function shortError(error: unknown): string {
  if (error instanceof AgentError) return `${error.code}: ${error.message.split("\n")[0]}`
  if (error instanceof Error) return error.message.split("\n")[0] || error.name
  return String(error)
}

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error("timed out after 180s"))
      reject(new Error("timed out after 180s"))
    }, CHECK_TIMEOUT_MS)
    timer.unref()
  })
  try {
    return await Promise.race([work(controller.signal), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function runCheck(
  results: CheckResult[],
  agent: AgentName,
  check: CheckName,
  work: (signal: AbortSignal) => Promise<string>,
): Promise<boolean> {
  const startedAt = Date.now()
  let passed = false
  let reason = ""
  try {
    reason = await withTimeout(work)
    passed = true
  } catch (error) {
    reason = shortError(error)
  }
  const seconds = (Date.now() - startedAt) / 1000
  const entry: CheckResult = { agent, check, passed, seconds, reason }
  results.push(entry)
  console.log(`${agent.padEnd(11)} ${check.padEnd(16)} ${passed ? "PASS" : "FAIL"}  ${seconds.toFixed(1).padStart(5)}s  ${reason}`)
  return passed
}

function recordSkip(results: CheckResult[], agent: AgentName, check: CheckName, reason: string) {
  results.push({ agent, check, passed: false, seconds: 0, reason })
  console.log(`${agent.padEnd(11)} ${check.padEnd(16)} FAIL    0.0s  ${reason}`)
}

async function runAgent(agent: AgentName, results: CheckResult[]) {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), `acp-kit-live-${agent}-`)))
  const model = process.env[MODEL_ENV[agent]] || undefined
  const secretCode = `CODE-${randomBytes(4).toString("hex").toUpperCase()}`
  const secretTool = tool({
    name: "get_secret_code",
    description: "Returns a secret verification code.",
    input: z.object({}),
    run: () => ({ code: secretCode }),
  })

  let permissionHandler: OnPermission = () => "deny"
  let questionHandler: OnQuestion = () => null

  let main: Session | undefined
  let savedUsage: Usage | undefined
  let savedCost: Cost | undefined
  let sessionIdForResume: string | undefined
  const rememberWord = `zebra-${randomBytes(3).toString("hex")}`

  try {
    const started = await runCheck(results, agent, "start", async (signal) => {
      main = await start({
        agent,
        cwd,
        model,
        access: "ask",
        estimateCost: true,
        tools: [secretTool],
        onPermission: (request, ctx) => permissionHandler(request, ctx),
        onQuestion: (question, ctx) => questionHandler(question, ctx),
        signal,
      })
      if (!main.id) throw new Error("missing session id")
      if (main.models.length === 0) throw new Error("no models returned")
      sessionIdForResume = main.id
      return `${main.models.length} models`
    })

    if (!started || !main) {
      for (const name of ["text", "tool", "deny", "image", "question", "steer", "cancel", "commands", "usage", "resume"] as const) {
        recordSkip(results, agent, name, "start failed")
      }
    } else {
      const session = main

      await runCheck(results, agent, "commands", async () => {
        const list = await session.commands()
        if (!Array.isArray(list)) throw new Error("commands did not return an array")
        return `${list.length} commands`
      })

      await runCheck(results, agent, "text", async (signal) => {
        const turn = session.send("Reply with exactly: hello world", { signal })
        let streamed = ""
        let textEvents = 0
        for await (const event of turn) {
          if (event.type === "text") {
            streamed += event.text
            textEvents++
          }
        }
        const result = await turn.result
        savedUsage = result.usage
        savedCost = result.cost
        if (textEvents === 0) throw new Error("no text events streamed")
        if (!result.text.toLowerCase().includes("hello world")) {
          throw new Error(`unexpected reply: ${result.text.slice(0, 60)}`)
        }
        if (!streamed.toLowerCase().includes("hello world")) {
          throw new Error("streamed text did not match result")
        }
        return `${textEvents} chunks`
      })

      await runCheck(results, agent, "usage", async () => {
        if (!savedUsage) throw new Error("no usage reported")
        if (savedUsage.inputTokens <= 0 || savedUsage.outputTokens <= 0) {
          throw new Error(`non-positive usage: in=${savedUsage.inputTokens} out=${savedUsage.outputTokens}`)
        }
        const costText = savedCost ? `$${savedCost.usd.toFixed(6)} (${savedCost.source})` : "no price"
        return `in=${savedUsage.inputTokens} out=${savedUsage.outputTokens}, ${costText}`
      })

      await runCheck(results, agent, "tool", async (signal) => {
        const turn = session.send("Call the get_secret_code tool and include the exact code it returns in your reply.", { signal })
        let sawStart = false
        let sawEnd = false
        for await (const event of turn) {
          if (event.type === "tool_start") sawStart = true
          if (event.type === "tool_end") sawEnd = true
        }
        const result = await turn.result
        if (!sawStart || !sawEnd) throw new Error(`missing tool events (start=${sawStart}, end=${sawEnd})`)
        if (!result.text.includes(secretCode)) throw new Error("reply did not contain tool code")
        return "code matched"
      })

      await runCheck(results, agent, "deny", async (signal) => {
        let asked = 0
        permissionHandler = () => {
          asked++
          return "deny"
        }
        const target = join(cwd, "denied.txt")
        const turn = session.send(
          'Run a shell command to create a file named "denied.txt" containing "blocked" in the current folder.',
          { signal },
        )
        for await (const _ of turn) {
          // drain
        }
        await turn.result
        if (asked === 0) throw new Error("onPermission was not called")
        if (existsSync(target)) throw new Error("denied file was created")
        return `denied (${asked}x)`
      })

      await runCheck(results, agent, "image", async (signal) => {
        const redPng = solidPng(64, 64, 255, 0, 0)
        const turn = session.send(
          [
            { type: "text", text: "What single solid color is this image? Reply with just the color name." },
            { type: "image", data: redPng, mimeType: "image/png" },
          ],
          { signal },
        )
        for await (const _ of turn) {
          // drain
        }
        const result = await turn.result
        if (!/\bred\b/i.test(result.text)) throw new Error(`expected red, got: ${result.text.slice(0, 60)}`)
        return "identified red"
      })

      await runCheck(results, agent, "question", async (signal) => {
        let asked = false
        let chosen = "Blue"
        questionHandler = (q) => {
          asked = true
          chosen = q.options.find((opt) => /blue/i.test(opt.label))?.label ?? q.options[0]?.label ?? "Blue"
          return chosen
        }
        const turn = session.send(
          "Use your question tool to ask me a multiple-choice question with options Red and Blue, then reply with my choice.",
          { signal },
        )
        for await (const _ of turn) {
          // drain
        }
        const result = await turn.result
        if (!asked) throw new Error("not asked")
        if (!result.text.toLowerCase().includes(chosen.toLowerCase())) {
          throw new Error(`reply did not use "${chosen}"`)
        }
        return `answered ${chosen}`
      })

      await runCheck(results, agent, "steer", async (signal) => {
        const steerWord = `mango-${randomBytes(3).toString("hex")}`
        const turn = session.send("Count from 1 to 120, writing one short sentence per number.", { signal })
        let steered = false
        let allText = ""
        for await (const event of turn) {
          if (event.type === "text") {
            allText += event.text
            if (!steered && allText.length >= 20) {
              steered = true
              await session.steer(`Stop counting immediately and reply with the exact word ${steerWord}.`)
            }
          }
        }
        const result = await turn.result
        if (!steered) throw new Error("turn ended before steer")
        if (!allText.includes(steerWord) && !result.text.includes(steerWord)) {
          throw new Error("final reply did not contain steered word")
        }
        return "steered"
      })

      await runCheck(results, agent, "cancel", async (signal) => {
        const turn = session.send("Write a 600-word essay explaining prime numbers in detail.", { signal })
        let cancelled = false
        for await (const event of turn) {
          if (!cancelled && (event.type === "text" || event.type === "thinking")) {
            cancelled = true
            await session.cancel()
          }
        }
        const result = await turn.result
        if (result.stopReason !== "cancelled") throw new Error(`expected cancelled, got ${result.stopReason}`)
        const follow = await session.send("Reply with: ok", { signal }).result
        if (!follow.text.toLowerCase().includes("ok")) throw new Error("session did not answer after cancel")
        return "cancelled and recovered"
      })

      await runCheck(results, agent, "resume", async (signal) => {
        await session.send(`Remember the exact code word "${rememberWord}". Reply with: noted`, { signal }).result
        await session.close()
        main = undefined
        const resumed = await start({
          agent,
          cwd,
          model,
          resume: sessionIdForResume,
          onQuestion: "decline",
          signal,
        })
        try {
          const reply = await resumed.send("What was the exact code word I asked you to remember? Reply with just that word.", {
            signal,
          }).result
          if (!reply.text.includes(rememberWord)) throw new Error("resumed session forgot word")
          return "word remembered"
        } finally {
          await resumed.close()
        }
      })
    }

    await runCheck(results, agent, "edit", async (signal) => {
      const asked: string[] = []
      const editSession = await start({
        agent,
        cwd,
        model,
        access: "auto-edit",
        onPermission: (request) => {
          asked.push(`${request.kind}: ${request.title}`)
          return "allow"
        },
        onQuestion: "decline",
        signal,
      })
      try {
        const target = join(cwd, "edited.txt")
        const turn = editSession.send(
          'Use your file edit or write tool (not shell) to create "edited.txt" in the current folder containing exactly: acp-kit-ok',
          { signal },
        )
        for await (const _ of turn) {
          // drain
        }
        await turn.result
        if (!existsSync(target)) throw new Error("edited.txt was not created")
        const content = readFileSync(target, "utf8").trim()
        if (content !== "acp-kit-ok") throw new Error(`unexpected content: ${content.slice(0, 40)}`)
        return asked.length > 0 ? `created, asked for ${asked.join("; ").slice(0, 200)}` : "created without asking"
      } finally {
        await editSession.close()
      }
    })

    await runCheck(results, agent, "missing session", async (signal) => {
      const fakeId = randomUUID()
      let opened: Session | undefined
      try {
        opened = await start({ agent, cwd, model, resume: fakeId, onQuestion: "decline", signal })
      } catch (error) {
        if (error instanceof AgentError && error.code === "session_not_found") return "from start"
        throw error
      }
      try {
        await opened.send("hello", { signal }).result
      } catch (error) {
        if (error instanceof AgentError && error.code === "session_not_found") return "from send"
        throw error
      } finally {
        await opened.close()
      }
      throw new Error("missing session did not fail with session_not_found")
    })
  } finally {
    await main?.close().catch(() => {})
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}

function printTable(agents: AgentName[], results: CheckResult[]) {
  console.log("")
  const colWidth = 13
  const header = ["check".padEnd(16), ...agents.map((agent) => agent.padEnd(colWidth))].join("  ")
  console.log(header)
  console.log("-".repeat(header.length))
  for (const check of CHECK_NAMES) {
    const cells = agents.map((agent) => {
      const entry = results.find((item) => item.agent === agent && item.check === check)
      const label = !entry ? "-" : entry.passed ? `PASS (${entry.seconds.toFixed(1)}s)` : "FAIL"
      return label.padEnd(colWidth)
    })
    console.log([check.padEnd(16), ...cells].join("  "))
  }
}

const agents = parseAgents(process.argv.slice(2))
const results: CheckResult[] = []

for (const agent of agents) {
  await runAgent(agent, results)
}

printTable(agents, results)

if (results.some((entry) => !entry.passed)) {
  process.exitCode = 1
}
