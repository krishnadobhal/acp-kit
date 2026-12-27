import assert from "node:assert/strict"
import { symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { z } from "zod"
import { AgentError, createKit, Session, start, tool } from "../../src/index.ts"
import { buildEnv, launch } from "../../src/core/process.ts"
import type { Driver } from "../../src/core/driver.ts"
import { folder } from "../folder.ts"

const fake = (name: "claude" | "codex" | "antigravity") => join(import.meta.dirname, "..", "fakes", `${name}.mjs`)

test("1. send with already-aborted signal or cancel during prepareInput cancels cleanly without breaking session", async () => {
  const cwd = folder()
  const kit = createKit({ onQuestion: "decline", agents: { codex: { path: fake("codex") } } })
  const session = await kit.start({ agent: "codex", cwd })
  try {
    const aborted = session.send("hello", { signal: AbortSignal.abort() })
    const r1 = await aborted.result
    assert.equal(r1.stopReason, "cancelled")
    assert.equal((await session.send("hello").result).text, "Hello")

    const img = join(cwd, "dot.png")
    writeFileSync(img, Buffer.from([1, 2, 3]))
    const duringPrep = session.send([{ type: "text", text: "image" }, { type: "image", path: img }])
    await session.cancel()
    const r2 = await duringPrep.result
    assert.equal(r2.stopReason, "cancelled")
    assert.equal((await session.send("hello").result).text, "Hello")
  } finally {
    await session.close()
  }
})

test("2. launch and toolServer throw after Session.open times out or aborts", async () => {
  const cwd = folder()
  const add = tool({ name: "add", description: "Adds", input: z.object({ a: z.number() }), run: ({ a }) => a })
  let resumeConnect!: () => void
  const gate = new Promise<void>((resolve) => {
    resumeConnect = resolve
  })
  let launchThrew = false
  let toolServerThrew = false
  let doneConnect!: () => void
  const connectFinished = new Promise<void>((resolve) => {
    doneConnect = resolve
  })

  await assert.rejects(
    Session.open(
      async (context) => {
        await gate
        try {
          context.launch(fake("codex"), ["app-server"])
        } catch {
          launchThrew = true
        }
        try {
          await context.toolServer()
        } catch {
          toolServerThrew = true
        }
        doneConnect()
        return new Promise<Driver>(() => {})
      },
      {
        agent: "codex",
        cwd,
        access: "ask",
        env: buildEnv(),
        flags: [],
        tools: [add],
        mcpServers: {},
        projectSettings: true,
        native: {},
        onQuestion: "decline",
        estimateCost: false,
        startTimeoutMs: 50,
      },
    ),
    (error) => error instanceof AgentError && error.code === "timeout",
  )

  resumeConnect()
  await connectFinished
  assert.equal(launchThrew, true)
  assert.equal(toolServerThrew, true)
})

test("3. process exit racing with connect resolving still ends the session", async () => {
  const cwd = folder()
  const script = join(cwd, "quick-exit.mjs")
  writeFileSync(script, "process.stderr.write('boom\\n'); process.exit(1)\n")

  const session = await Session.open(
    async (context) => {
      const proc = context.launch(script, [])
      await new Promise<void>((resolve) => proc.child.prependOnceListener("close", () => resolve()))
      return {
        id: "s1",
        models: [],
        prompt: () => new Promise(() => {}),
        steer: async () => {},
        cancel: async () => {},
        commands: async () => [],
      }
    },
    {
      agent: "codex",
      cwd,
      access: "ask",
      env: buildEnv(),
      flags: [],
      tools: [],
      mcpServers: {},
      projectSettings: true,
      native: {},
      onQuestion: "decline",
      estimateCost: false,
      startTimeoutMs: 5_000,
    },
  )

  try {
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.throws(() => session.send("hello"), (error) => error instanceof AgentError && error.code === "exited")
  } finally {
    await session.close()
  }
})

test("4. auto-edit rejects edits through a junction pointing outside cwd", async () => {
  const cwd = folder()
  const outside = folder()
  const link = join(cwd, "link")
  symlinkSync(outside, link, "junction")
  writeFileSync(join(outside, "existing.txt"), "secret")

  let decide!: (paths: string[]) => Promise<{ allow: boolean; reason: string }>
  const session = await Session.open(
    async (context) => {
      decide = (paths) => context.decide({ kind: "edit", title: "edit", paths, raw: {} })
      return {
        id: "s1",
        models: [],
        prompt: async () => ({ stopReason: "completed" }),
        steer: async () => {},
        cancel: async () => {},
        commands: async () => [],
      }
    },
    {
      agent: "codex",
      cwd,
      access: "auto-edit",
      env: buildEnv(),
      flags: [],
      tools: [],
      mcpServers: {},
      projectSettings: true,
      native: {},
      onQuestion: "decline",
      estimateCost: false,
    },
  )

  try {
    assert.equal((await decide([join(link, "existing.txt")])).allow, false)
    assert.equal((await decide([join(link, "nested", "new.txt")])).allow, false)
    assert.equal((await decide([join(cwd, "newdir", "ok.txt")])).allow, true)
  } finally {
    await session.close()
  }
})

test("5. process exited and stop do not hang when a grandchild keeps stdio open", async () => {
  const cwd = folder()
  const script = join(cwd, "grandchild.mjs")
  writeFileSync(
    script,
    `import { spawn } from "node:child_process"
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit", detached: true, windowsHide: true })
process.stdout.write(String(child.pid) + "\\n")
child.unref()
process.exit(0)
`,
  )

  const proc = launch({ file: script, args: [], cwd, env: buildEnv() })
  let grandchildPid: number | undefined
  proc.stdout.setEncoding("utf8")
  proc.stdout.on("data", (chunk: string) => {
    const pid = Number(chunk.trim())
    if (Number.isInteger(pid) && pid > 0) grandchildPid = pid
  })

  try {
    const started = Date.now()
    const err = await Promise.race([
      proc.exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(Error("exited hung")), 3000)),
    ])
    await Promise.race([
      proc.stop(),
      new Promise<never>((_, reject) => setTimeout(() => reject(Error("stop hung")), 3000)),
    ])
    assert.equal(err.code, "exited")
    assert.ok(Date.now() - started < 3000)
  } finally {
    if (grandchildPid) {
      try {
        process.kill(grandchildPid, "SIGKILL")
      } catch {}
    }
  }
})

test("6. unwrapCmdShim only unwraps .js/.mjs/.cjs/.exe and runs other .cmd wrappers as .cmd", { skip: process.platform !== "win32" }, async () => {
  const cwd = folder()
  const py = join(cwd, "x.py")
  const cmd = join(cwd, "wrap.cmd")
  writeFileSync(py, "print('hi')\n")
  writeFileSync(cmd, `@echo off\r\n"${process.execPath}" -e "console.log('cmd-ran:' + process.argv[1])" "%~dp0x.py" %*\r\n`)

  const proc = launch({ file: cmd, args: [], cwd, env: buildEnv() })
  let out = ""
  proc.stdout.setEncoding("utf8")
  proc.stdout.on("data", (chunk: string) => {
    out += chunk
  })
  await proc.exited
  assert.match(out, /cmd-ran:.*x\.py/)
})

test("7. missing agent wording suits both commands and URLs", async () => {
  const cwd = folder()
  const listed = await createKit({ onQuestion: "decline", agents: { antigravity: { path: "no-such-agent-here" } } }).listAgents()
  const agy = listed.find((entry) => entry.agent === "antigravity")!
  assert.equal(agy.installed, false)
  assert.doesNotMatch(agy.problem!, /Install it with:/)
  assert.match(agy.problem!, /Install it: https:\/\/antigravity\.google/)

  await assert.rejects(
    start({ agent: "antigravity", onQuestion: "decline", path: "no-such-agent-here", cwd }),
    (error) => error instanceof AgentError && error.code === "not_installed" && !/Install it with:/.test(error.message) && /Install it: https:\/\/antigravity\.google/.test(error.message),
  )
})
