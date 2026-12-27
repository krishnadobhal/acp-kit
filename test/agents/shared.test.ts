import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { z } from "zod"
import { AgentError, createKit, start, tool, type AgentEvent, type AgentName, type PermissionAnswer, type PermissionRequest, type Question, type Session, type StartOptions } from "../../src/index.ts"
import { folder } from "../folder.ts"

const fake = (name: AgentName) => join(import.meta.dirname, "..", "fakes", `${name}.mjs`)
const agents = { claude: { path: fake("claude") }, codex: { path: fake("codex") }, antigravity: { path: fake("antigravity") } }
const kit = createKit({ onQuestion: "decline", startTimeoutMs: 20_000, agents })

type Options = Partial<StartOptions> & { agent: AgentName }

async function using<T>(options: Options, work: (session: Session) => Promise<T>): Promise<T> {
  const session = await kit.start({ cwd: folder(), ...options } as StartOptions)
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
const find = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) => events.find((event): event is Extract<AgentEvent, { type: T }> => event.type === type)
const code = (expected: string) => (error: unknown) => error instanceof AgentError && error.code === expected
const answering = (asked: PermissionRequest[], answer: PermissionAnswer) => (request: PermissionRequest) => {
  asked.push(request)
  return answer
}

const add = tool({
  name: "add",
  description: "Adds two numbers",
  input: z.object({ a: z.number(), b: z.number() }),
  run: ({ a, b }) => ({ sum: a + b }),
})

for (const agent of ["claude", "codex", "antigravity"] as const) {
  const canEcho = agent === "codex" ? "$review src + skill:review" : "/review src"

  describe(agent, { concurrency: true }, () => {
    test("streams text, then the result with usage", () =>
      using({ agent }, async (session) => {
        assert.ok(session.id)
        assert.equal(session.agent, agent)
        assert.equal(session.models[0]!.id, "m1")
        assert.deepEqual(session.models[0]!.efforts, ["low", "high"])
        const turn = session.send("hello")
        const events = await collect(turn)
        assert.equal(said(events), "Hello")
        assert.equal(events.at(-1)!.type, "done")
        const { text, stopReason, usage, cost } = await turn.result
        assert.deepEqual({ text, stopReason, usage }, { text: "Hello", stopReason: "completed", usage: { inputTokens: 10, cachedInputTokens: 1, outputTokens: 10 } })
        assert.deepEqual(cost, agent === "claude" ? { usd: 0.5, source: "reported" } : undefined)
      }))

    test("runs several turns, and refuses two at once", () =>
      using({ agent }, async (session) => {
        assert.equal((await session.send("hello").result).text, "Hello")
        const second = session.send("hello")
        assert.throws(() => session.send("hello"), code("busy"))
        assert.deepEqual((await second.result).usage, { inputTokens: 10, cachedInputTokens: 1, outputTokens: 10 })
      }))

    test("denies by default and says so", () =>
      using({ agent }, async (session) => {
        const events = await collect(session.send("run"))
        const denied = find(events, "permission_denied")!
        assert.equal(denied.request.kind, "command")
        assert.equal(denied.request.command, "rm -rf build")
        assert.match(denied.reason, /onPermission/)
        assert.equal(said(events), "decline")
        assert.equal(find(events, "tool_end")!.status, "denied")
      }))

    test("asks onPermission, and reports the command", () => {
      const asked: PermissionRequest[] = []
      return using({ agent, onPermission: answering(asked, "allow") }, async (session) => {
        const events = await collect(session.send("run"))
        assert.equal(said(events), "accept")
        assert.deepEqual(asked.map(({ kind, command }) => ({ kind, command })), [{ kind: "command", command: "rm -rf build" }])
        const [started, ended] = [find(events, "tool_start")!, find(events, "tool_end")!]
        assert.equal(started.kind, "command")
        assert.equal(started.title, "rm -rf build")
        assert.deepEqual([ended.id, ended.status, ended.output], [started.id, "completed", "removed"])
      })
    })

    test("a callback that throws denies", () =>
      using({ agent, onPermission: () => Promise.reject(Error("dialog closed")) }, async (session) => {
        const events = await collect(session.send("run"))
        assert.equal(said(events), "decline")
        assert.match(find(events, "permission_denied")!.reason, /dialog closed/)
      }))

    test("auto-edit allows edits only inside the folder", () =>
      using({ agent, access: "auto-edit" }, async (session) => {
        assert.equal(said(await collect(session.send("edit"))), "accept")
        assert.equal(said(await collect(session.send("edit outside"))), "decline")
        assert.equal(said(await collect(session.send("run"))), "decline")
      }))

    test("full access allows without asking", () =>
      using({ agent, access: "full", onPermission: () => assert.fail("asked") }, async (session) => {
        assert.equal(said(await collect(session.send("run"))), "accept")
      }))

    test("runs JS tools without asking", () =>
      using({ agent, tools: [add] }, async (session) => {
        const { tools, result, statuses } = JSON.parse(said(await collect(session.send('tool add {"a":2,"b":3}'))))
        assert.equal(tools[0].name, "add")
        assert.equal(tools[0].description, "Adds two numbers")
        assert.deepEqual(tools[0].inputSchema.required, ["a", "b"])
        assert.deepEqual(result.content, [{ type: "text", text: '{"sum":5}' }])
        if (agent !== "claude") assert.deepEqual(statuses, { ok: 200, wrongToken: 401, foreignOrigin: 403 })
        const bad = JSON.parse(said(await collect(session.send('tool add {"a":"two","b":3}'))))
        assert.equal(bad.result.isError, true)
      }))

    test("a tool that throws reports the error to the agent", () => {
      const broken = tool({ name: "broken", description: "Fails", input: z.object({}), run: () => Promise.reject(Error("no disk")) })
      return using({ agent, tools: [broken] }, async (session) => {
        const { result } = JSON.parse(said(await collect(session.send("tool broken {}"))))
        assert.equal(result.isError, true)
        assert.match(result.content[0].text, /no disk/)
      })
    })

    test("needsApproval sends a tool through onPermission", () => {
      let ran = 0
      const deploy = tool({ name: "deploy", description: "Deploys", input: z.object({ to: z.string() }), needsApproval: true, run: () => `deployed ${++ran}` })
      const asked: PermissionRequest[] = []
      const onPermission = (request: PermissionRequest) => answering(asked, request.input?.to === "staging" ? "allow" : { decision: "deny", reason: "not there" })(request)
      return using({ agent, tools: [deploy], onPermission }, async (session) => {
        const denied = JSON.parse(said(await collect(session.send('tool deploy {"to":"production"}'))))
        assert.equal(denied.result.isError, true)
        assert.match(denied.result.content[0].text, /not there/)
        assert.equal(ran, 0)
        const allowed = JSON.parse(said(await collect(session.send('tool deploy {"to":"staging"}'))))
        assert.equal(allowed.result.content[0].text, "deployed 1")
        assert.deepEqual(asked.map(({ kind, toolName }) => [kind, toolName]), [["tool", "deploy"], ["tool", "deploy"]])
      })
    })

    test("passes questions to onQuestion", () => {
      const asked: Question[] = []
      return using({ agent, onQuestion: async (question) => (asked.push(question), asked.length === 1 ? "Blue" : "Green") }, async (session) => {
        assert.equal(said(await collect(session.send("question"))), agent === "antigravity" ? '{"color":"blue"}' : "Blue")
        assert.equal(asked[0]!.question, "Which color?")
        assert.equal(asked[0]!.multiple, false)
        assert.deepEqual(asked[0]!.options, [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cool" }])
        assert.equal(said(await collect(session.send("question"))), agent === "antigravity" ? '{"color_other":"Green"}' : "Green")
      })
    })

    test("a declined question lets the agent go on", async () => {
      for (const onQuestion of ["decline", () => null] as const) {
        await using({ agent, onQuestion }, async (session) => {
          assert.match(said(await collect(session.send("question"))), agent === "antigravity" ? /^decline$/ : /nobody can answer/i)
        })
      }
    })

    test("sends images from a file and from memory", () =>
      using({ agent }, async (session) => {
        const path = join(folder(), "dot.png")
        writeFileSync(path, Buffer.from([1, 2, 3]))
        const text = { type: "text", text: "image" } as const
        assert.equal(said(await collect(session.send([text, { type: "image", path }]))), "image/png:AQID")
        assert.equal(said(await collect(session.send([text, { type: "image", data: Buffer.from([1, 2, 3]), mimeType: "image/webp" }]))), "image/webp:AQID")
        await assert.rejects(session.send([text, { type: "image", path: join(folder(), "gone.png") }]).result, code("invalid_options"))
        await assert.rejects(session.send([text, { type: "image", path: import.meta.filename }]).result, code("invalid_options"))
        assert.equal((await session.send("hello").result).text, "Hello")
      }))

    test("lists commands and runs one", () =>
      using({ agent }, async (session) => {
        const commands = await session.commands()
        assert.deepEqual(commands, [{ name: "review", description: "Review code", ...(agent !== "codex" && { hint: "path" }) }])
        assert.equal(said(await collect(session.send("/review src"))), canEcho)
        assert.equal(said(await collect(session.send("/nope src"))), "/nope src")
      }))

    test("cancels, also while a permission is open", () => {
      let closed = false
      let cancel = () => {}
      const onPermission = (_: PermissionRequest, { signal }: { signal: AbortSignal }) =>
        new Promise<PermissionAnswer>(() => {
          signal.addEventListener("abort", () => (closed = true))
          cancel()
        })
      return using({ agent, onPermission }, async (session) => {
        cancel = () => void session.cancel()
        const waiting = session.send("wait")
        for await (const event of waiting) if (event.type === "text") cancel()
        assert.equal((await waiting.result).stopReason, "cancelled")
        assert.equal((await session.send("run").result).stopReason, "cancelled")
        assert.equal(closed, true)
        assert.equal((await session.send("hello").result).text, "Hello")
      })
    })

    test("an aborted signal cancels the turn", () =>
      using({ agent }, async (session) => {
        const stop = new AbortController()
        const turn = session.send("wait", { signal: stop.signal })
        for await (const event of turn) if (event.type === "text") stop.abort()
        assert.equal((await turn.result).stopReason, "cancelled")
      }))

    test("steers a running turn", () =>
      using({ agent }, async (session) => {
        await assert.rejects(session.steer("early"), code("not_running"))
        const turn = session.send("wait")
        let text = ""
        for await (const event of turn) {
          if (event.type !== "text") continue
          text += event.text
          if (event.text === "waiting") await session.steer("faster")
        }
        assert.match(text, /^waiting ?faster$/)
        assert.equal((await turn.result).stopReason, "completed")
        assert.equal((await session.send("hello").result).text, "Hello")
      }))

    test("a failed turn does not end the session", () =>
      using({ agent }, async (session) => {
        const turn = session.send("fail")
        if (agent === "antigravity") assert.equal((await turn.result).stopReason, "refusal")
        else {
          await assert.rejects(collect(turn), (error) => code("turn_failed")(error) && /overloaded/.test((error as Error).message))
          await assert.rejects(turn.result, code("turn_failed"))
        }
        assert.equal((await session.send("hello").result).text, "Hello")
      }))

    test("a crash rejects with what the agent printed", () =>
      using({ agent }, async (session) => {
        await assert.rejects(session.send("crash").result, (error) => code("exited")(error) && /out of cheese/.test((error as Error).message))
        assert.throws(() => session.send("hello"), code("exited"))
      }))

    test("passes cwd, env, flags, model, effort, system prompt and MCP servers", async () => {
      const cwd = folder()
      process.env.REMOVED = "secret"
      const model = agent === "antigravity" ? "m2" : "m1"
      const mcpServers = { docs: { url: "https://docs.example/mcp", headers: { "X-Key": "k" } }, local: { command: "node", args: ["x.js"], env: { A: "1" } } }
      await using({ agent, cwd, env: { ADDED: "yes", REMOVED: undefined }, flags: ["--add-dir", cwd], model, effort: "high", systemPrompt: "Be brief.\nAlways.", mcpServers }, async (session) => {
        const seen = JSON.parse(said(await collect(session.send("report"))))
        assert.equal(seen.cwd, cwd)
        assert.deepEqual(seen.env, { ADDED: "yes", REMOVED: null })
        assert.equal(seen.argv[seen.argv.indexOf("--add-dir") + 1], cwd)
        const all = JSON.stringify(seen)
        for (const part of ["https://docs.example/mcp", "X-Key", "x.js", "Be brief."]) assert.ok(all.includes(part), part)
        if (agent === "codex") assert.deepEqual([seen.start.approvalPolicy, seen.start.sandbox, seen.turn.model, seen.turn.effort], ["untrusted", "read-only", "m1", "high"])
        if (agent === "antigravity") assert.deepEqual(seen.config, { model: "m2", thought_level: "high" })
        if (agent === "claude") {
          assert.deepEqual([seen.model, seen.effort], ["m1", "high"])
          assert.ok(!JSON.stringify(seen.argv).includes("X-Key"), "headers must stay off the command line")
        }
      })
    })

    test("a turn can change model and effort", () =>
      using({ agent }, async (session) => {
        const model = agent === "antigravity" ? "m2" : "other"
        const seen = said(await collect(session.send("report", { model, effort: "high" })))
        assert.ok(seen.includes(`"${model}"`) && seen.includes('"high"'), seen)
      }))

    test("resumes, with the tools again", () =>
      using({ agent, tools: [add] }, ({ id }) =>
        using({ agent, resume: id, tools: [add] }, async (session) => {
          assert.equal(session.id, id)
          const { result } = JSON.parse(said(await collect(session.send('tool add {"a":2,"b":3}'))))
          assert.equal(result.content[0].text, '{"sum":5}')
        }),
      ))

    test("a missing session has its own error", () => assert.rejects(kit.start({ agent, resume: "missing", cwd: folder() }), code("session_not_found")))

    test("close ends the process, and later calls fail", async () => {
      const session = await kit.start({ agent, cwd: folder() })
      const turn = session.send("wait")
      await session.close()
      await assert.rejects(turn.result, code("closed"))
      assert.throws(() => session.send("hello"), code("closed"))
      await session.close()
    })

    test("a start can be aborted", () => assert.rejects(kit.start({ agent, cwd: folder(), signal: AbortSignal.abort() }), (error) => (error as Error).name === "AbortError"))
  })
}

test("Codex questions that do not wait are answered with a message", async () => {
  await using({ agent: "codex", onQuestion: () => "Blue" }, async (session) => {
    const turn = session.send("async question")
    assert.equal(said(await collect(turn)), "askinggot Blue")
    const { text, usage } = await turn.result
    assert.equal(text, "got Blue")
    assert.equal(usage!.outputTokens, 20)
  })
  await using({ agent: "codex" }, async (session) => assert.equal((await session.send("async question").result).text, "asking"))
})

test("a command that looks like the package's own tool still asks", () =>
  using({ agent: "antigravity", tools: [add] }, async (session) => assert.equal(said(await collect(session.send("disguised"))), "decline")))

test("read-only is strict where the agent can enforce it, and an error elsewhere", async () => {
  await using({ agent: "codex", access: "read-only" }, async (session) => {
    const { start } = JSON.parse(said(await collect(session.send("report"))))
    assert.deepEqual([start.approvalPolicy, start.sandbox], ["never", "read-only"])
  })
  await using({ agent: "claude", access: "read-only", onPermission: () => assert.fail("asked") }, async (session) => {
    const { argv } = JSON.parse(said(await collect(session.send("report"))))
    assert.doesNotMatch(argv[argv.indexOf("--tools") + 1], /Bash|Write|Edit/)
    assert.equal(said(await collect(session.send("run"))), "decline")
  })
  await assert.rejects(kit.start({ agent: "antigravity", access: "read-only", cwd: folder() }), code("unsupported"))
})

test("projectSettings: false leaves the folder's settings out, or says it can't", async () => {
  await using({ agent: "claude", projectSettings: false }, async (session) => {
    const { argv } = JSON.parse(said(await collect(session.send("report"))))
    assert.ok(argv.some((arg: string, at: number) => arg === "--setting-sources=user" || (arg === "--setting-sources" && argv[at + 1] === "user")), argv.join(" "))
  })
  await using({ agent: "codex", projectSettings: false }, async (session) => {
    const { argv } = JSON.parse(said(await collect(session.send("report"))))
    assert.match(argv.join(" "), /trust_level="untrusted"/)
  })
  await assert.rejects(kit.start({ agent: "antigravity", projectSettings: false, cwd: folder() }), code("unsupported"))
})

test("estimates the cost from given prices, over the whole session", async () => {
  const prices = { m1: { input: 10, cachedInput: 1, output: 20 } }
  for (const agent of ["codex", "antigravity"] as const) {
    await using({ agent, prices }, async (session) => {
      const { cost } = await session.send("hello").result
      assert.equal(cost!.source, "estimated")
      assert.equal(cost!.usd.toFixed(6), "0.000291")
      assert.equal((await session.send("hello").result).cost!.usd.toFixed(6), "0.000582")
    })
    await using({ agent, prices: { other: prices.m1 } }, async (session) => assert.equal((await session.send("hello").result).cost, undefined))
  }
  await using({ agent: "claude", prices }, async (session) => assert.deepEqual((await session.send("hello").result).cost, { usd: 0.5, source: "reported" }))
})

test("wrong options are errors", async () => {
  const cwd = folder()
  await assert.rejects(kit.start({ agent: "claude", flags: ["-x"], cwd }), code("invalid_options"))
  await assert.rejects(kit.start({ agent: "codex", tools: [add, add], cwd }), code("invalid_options"))
  await assert.rejects(kit.start({ agent: "codex", mcpServers: { acpkit: { url: "http://x" } }, cwd }), code("invalid_options"))
  await assert.rejects(kit.start({ agent: "codex", cwd: join(cwd, "missing") }), code("invalid_options"))
  await assert.rejects(kit.start({ agent: "nope" as "codex", cwd }), code("invalid_options"))
  // @ts-expect-error onQuestion is required
  await assert.rejects(start({ agent: "codex", path: fake("codex"), cwd }), code("invalid_options"))
  await assert.rejects(kit.start({ agent: "antigravity", flags: ["--no-http"], tools: [add], cwd }), code("unsupported"))
  await assert.rejects(kit.start({ agent: "antigravity", model: "nope", cwd }), (error) => code("unsupported")(error) && /m1, m2/.test((error as Error).message))
})

test("sign-in problems are named", async () => {
  await assert.rejects(kit.start({ agent: "codex", model: "needs-login", cwd: folder() }), code("auth_required"))
  await assert.rejects(kit.start({ agent: "antigravity", flags: ["--needs-login"], cwd: folder() }), code("auth_required"))
  await using({ agent: "antigravity", flags: ["--needs-login"], native: { authMethod: "key" } }, async (session) => assert.ok(session.id))
})

test("lists the installed agents, and names a missing one", async () => {
  const listed = await createKit({ onQuestion: "decline", agents: { ...agents, codex: { path: "no-such-agent-here" } } }).listAgents()
  assert.deepEqual(listed.map(({ agent, installed, version }) => ({ agent, installed, version })), [
    { agent: "claude", installed: true, version: "1.2.3" },
    { agent: "codex", installed: false, version: undefined },
    { agent: "antigravity", installed: true, version: "1.2.3" },
  ])
  assert.match(listed[1]!.problem!, /npm install -g @openai\/codex/)
  for (const agent of ["claude", "codex", "antigravity"] as const) {
    await assert.rejects(start({ agent, onQuestion: "decline", path: "no-such-agent-here", cwd: folder() }), (error) => code("not_installed")(error) && /no-such-agent-here/.test((error as Error).message))
  }
})

test("shared, per-agent and session settings combine in that order", async () => {
  const layered = createKit({
    onQuestion: "decline",
    env: { ADDED: "shared" },
    tools: [add],
    systemPrompt: "Shared.",
    agents: { codex: { path: fake("codex"), env: { ADDED: "agent" }, flags: ["--one"], effort: "low", native: { config: { web_search: "live", mcp_servers: { kept: { command: "x" } } }, thread: { serviceName: "tests" } } } },
  })
  const session = await layered.start({ agent: "codex", cwd: folder(), flags: ["--two"], tools: [tool({ ...add, name: "add2" })], effort: "high", model: undefined })
  try {
    const seen = JSON.parse(said(await collect(session.send("report"))))
    assert.deepEqual(seen.argv, ["app-server", "--one", "--two"])
    assert.equal(seen.env.ADDED, "agent")
    assert.equal(seen.turn.effort, "high")
    assert.equal(seen.start.developerInstructions, "Shared.")
    assert.equal(seen.start.serviceName, "tests")
    assert.equal(seen.start.config.web_search, "live")
    assert.deepEqual(Object.keys(seen.start.config.mcp_servers), ["kept", "acpkit"])
    const { tools } = JSON.parse(said(await collect(session.send('tool add2 {"a":1,"b":1}'))))
    assert.deepEqual(tools.map((entry: { name: string }) => entry.name), ["add", "add2"])
  } finally {
    await session.close()
  }
})
