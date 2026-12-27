import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { delimiter, join, resolve } from "node:path"
import { describe, test } from "node:test"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import type { AgentName } from "../src/index.ts"
import { folder } from "./folder.ts"

const execFileAsync = promisify(execFile)
const WINDOWS = process.platform === "win32"
const ROOT = resolve(import.meta.dirname, "..")
const EXAMPLES_DIR = join(ROOT, "examples")
const FAKES_DIR = join(import.meta.dirname, "fakes")
const RESOLVE_HOOK = pathToFileURL(join(import.meta.dirname, "resolve-source.ts")).href

const AGENTS: readonly AgentName[] = ["claude", "codex", "antigravity"]

const PROGRAMS: Record<AgentName, string> = {
  claude: "claude",
  codex: "codex",
  antigravity: "agy",
}

const EXPECTATIONS: Record<string, (stdout: string, agent: AgentName) => void> = {
  "quick-start.ts": (stdout) => {
    assert.match(stdout, /Hello/)
    assert.match(stdout, /Stop reason:\s*completed/)
  },
  "tools.ts": (stdout) => {
    assert.match(stdout, /Sunny in Paris/)
    assert.match(stdout, /staging/)
  },
  "permissions.ts": (stdout) => {
    assert.match(stdout, /edit/i)
    assert.match(stdout, /notes\.txt exists:\s*true/)
    assert.match(stdout, /command/i)
    assert.match(stdout, /Commands are not allowed/)
  },
  "questions.ts": (stdout) => {
    assert.match(stdout, /Which color\?/)
    assert.match(stdout, /red/i)
  },
  "images.ts": (stdout) => {
    assert.match(stdout, /image\/png/)
  },
  "mcp-and-flags.ts": (stdout) => {
    assert.match(stdout, /Howdy: hello/)
  },
  "steer-and-cancel.ts": (stdout) => {
    assert.match(stdout, /Keep it to one sentence\./)
    assert.match(stdout, /cancelled/)
  },
  "resume.ts": (stdout) => {
    assert.match(stdout, /cobalt/i)
    assert.match(stdout, /Resumed session:/)
  },
  "usage-and-cost.ts": (stdout, agent) => {
    assert.match(stdout, /Tokens:/)
    const expectedSource = agent === "claude" ? "reported" : "estimated"
    assert.match(stdout, new RegExp(`Cost:.*\\$[0-9]+\\.[0-9]+.*${expectedSource}`))
  },
  "list-agents.ts": (stdout) => {
    for (const agent of AGENTS) assert.match(stdout, new RegExp(agent))
    assert.match(stdout, /1\.2\.3/)
  },
}

function makeFakeBin(): string {
  const binDir = folder()
  for (const agent of AGENTS) {
    const program = PROGRAMS[agent]
    const fakePath = join(FAKES_DIR, `${agent}.mjs`)
    if (WINDOWS) {
      const trampoline = `${program}.mjs`
      writeFileSync(join(binDir, trampoline), `import ${JSON.stringify(pathToFileURL(fakePath).href)}\n`)
      writeFileSync(join(binDir, `${program}.cmd`), `@node "%~dp0\\${trampoline}" %*\r\n`)
    } else {
      const shimPath = join(binDir, program)
      writeFileSync(shimPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakePath)} "$@"\n`)
      chmodSync(shimPath, 0o755)
    }
  }
  return binDir
}

function withFakePath(binDir: string, fakeLog: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ACP_KIT_FAKE_LOG: fakeLog }
  const pathKey = Object.keys(env).find((key) => (WINDOWS ? key.toLowerCase() === "path" : key === "PATH")) ?? "PATH"
  const current = env[pathKey] ?? ""
  env[pathKey] = current ? `${binDir}${delimiter}${current}` : binDir
  return env
}

const binDir = makeFakeBin()
const exampleFiles = readdirSync(EXAMPLES_DIR)
  .filter((name) => name.endsWith(".ts"))
  .sort()

describe("examples", { concurrency: true }, () => {
  test("every example file has an explicit expectation", () => {
    assert.ok(exampleFiles.length > 0, "Expected at least one example in examples/")
    for (const file of exampleFiles) {
      assert.ok(file in EXPECTATIONS, `Missing expectation in test/examples.test.ts for examples/${file}`)
    }
  })

  for (const file of exampleFiles) {
    describe(file, { concurrency: true }, () => {
      for (const agent of AGENTS) {
        test(agent, async () => {
          const check = EXPECTATIONS[file]
          assert.ok(check, `Missing expectation in test/examples.test.ts for examples/${file}`)

          const logDir = folder()
          const fakeLog = join(logDir, "fakes.log")
          const { stdout, stderr } = await execFileAsync(
            process.execPath,
            ["--import", RESOLVE_HOOK, join(EXAMPLES_DIR, file), agent],
            {
              cwd: ROOT,
              env: withFakePath(binDir, fakeLog),
              timeout: 30_000,
              windowsHide: true,
            },
          )

          assert.equal(stderr, "", `Unexpected stderr from examples/${file} (${agent}):\n${stderr}`)
          assert.ok(existsSync(fakeLog), `Fake agent was not invoked for examples/${file} (${agent})`)
          const usedFakes = readFileSync(fakeLog, "utf8").trim().split(/\r?\n/).filter(Boolean)
          if (file === "list-agents.ts") {
            for (const name of AGENTS) {
              assert.ok(usedFakes.includes(name), `Expected fake ${name} to be invoked, saw: ${usedFakes.join(", ")}`)
            }
          } else {
            assert.ok(usedFakes.includes(agent), `Expected fake ${agent} to be invoked, saw: ${usedFakes.join(", ")}`)
          }

          check(stdout, agent)
        })
      }
    })
  }
})
