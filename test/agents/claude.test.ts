import assert from "node:assert/strict"
import { join } from "node:path"
import { describe, test } from "node:test"
import { z } from "zod"
import { createKit, tool, type AgentEvent, type Session } from "../../src/index.ts"
import { folder } from "../folder.ts"

const fakeClaude = join(import.meta.dirname, "..", "fakes", "claude.mjs")
const kit = createKit({ onQuestion: "decline", startTimeoutMs: 20_000, agents: { claude: { path: fakeClaude } } })

async function using<T>(options: Partial<Parameters<typeof kit.start<"claude">>[0]>, work: (session: Session) => Promise<T>): Promise<T> {
  const session = await kit.start({ agent: "claude", cwd: folder(), ...options })
  try {
    return await work(session)
  } finally {
    await session.close()
  }
}

async function collect(turn: AsyncIterable<AgentEvent>) {
  const events: AgentEvent[] = []
  for await (const event of turn) events.push(event)
  return events
}

const said = (events: AgentEvent[]) => events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")

const add = tool({
  name: "add",
  description: "Adds two numbers",
  input: z.object({ a: z.number(), b: z.number() }),
  run: ({ a, b }) => ({ sum: a + b }),
})

describe("claude stream lifecycle", { concurrency: true }, () => {
  test("steer waits for the steered turn, sums usage and keeps cumulative cost", () =>
    using({}, async (session) => {
      const turn = session.send("wait")
      let text = ""
      for await (const event of turn) {
        if (event.type !== "text") continue
        text += event.text
        if (event.text === "waiting") await session.steer("faster")
      }
      assert.equal(text, "waitingfaster")
      const result = await turn.result
      assert.equal(result.stopReason, "completed")
      assert.equal(result.text, "faster")
      assert.deepEqual(result.usage, { inputTokens: 20, cachedInputTokens: 2, outputTokens: 20 })
      assert.deepEqual(result.cost, { usd: 1, source: "reported" })
      assert.equal((await session.send("hello").result).text, "Hello")
    }))

  test("cancel with a queued steer does not leak into the next send", () =>
    using({}, async (session) => {
      const turn = session.send("wait-hold")
      for await (const event of turn) {
        if (event.type === "text" && event.text === "waiting") {
          await session.steer("leaked")
          await session.cancel()
        }
      }
      assert.equal((await turn.result).stopReason, "cancelled")
      const next = session.send("hello")
      const events = await collect(next)
      assert.equal(said(events), "Hello")
      assert.equal((await next.result).text, "Hello")
    }))

  test("resolves when a folded steer only finishes via command_lifecycle", () =>
    using({}, async (session) => {
      const turn = session.send("wait-fold")
      let text = ""
      for await (const event of turn) {
        if (event.type !== "text") continue
        text += event.text
        if (event.text === "waiting") await session.steer("folded")
      }
      assert.equal(text, "waitingfolded")
      const result = await turn.result
      assert.equal(result.stopReason, "completed")
      assert.equal(result.text, "folded")
      assert.equal((await session.send("hello").result).text, "Hello")
    }))

  test("works with an older CLI that sends no command_lifecycle", () =>
    using({ flags: ["--no-lifecycle"] }, async (session) => {
      assert.equal((await session.send("hello").result).text, "Hello")
      const turn = session.send("wait")
      let text = ""
      for await (const event of turn) {
        if (event.type !== "text") continue
        text += event.text
        if (event.text === "waiting") await session.steer("faster")
      }
      assert.equal(text, "waitingfaster")
      assert.equal((await turn.result).stopReason, "completed")
      assert.equal((await session.send("hello").result).text, "Hello")
    }))

  test("own tools run in read-only and default sessions without asking onPermission", () =>
    using({ access: "read-only", tools: [add], onPermission: () => assert.fail("asked") }, async (session) => {
      const { result } = JSON.parse(said(await collect(session.send('tool add {"a":2,"b":3}'))))
      assert.deepEqual(result.content, [{ type: "text", text: '{"sum":5}' }])
    }))
})
