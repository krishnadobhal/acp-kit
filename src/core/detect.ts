import { buildEnv, findProgram, launch } from "./process.ts"
import { mergeEnv } from "./settings.ts"
import type { AgentName, InstalledAgent, KitOptions } from "../types.ts"

const VERSION_TIMEOUT_MS = 10_000

export type AgentProbe = {
  agent: AgentName
  defaultProgram: string
  installHint: string
  check?: () => string | undefined
}

async function readVersion(executable: string, env: Record<string, string>): Promise<string | undefined> {
  const proc = launch({ file: executable, args: ["--version"], cwd: process.cwd(), env })
  let output = ""
  proc.stdout.setEncoding("utf8")
  proc.stdout.on("data", (chunk: string) => {
    output += chunk
  })
  let timer: NodeJS.Timeout | undefined
  const timedOut = await Promise.race([
    proc.exited.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), VERSION_TIMEOUT_MS)
      timer.unref()
    }),
  ])
  if (timer) clearTimeout(timer)
  if (timedOut) await proc.stop()
  return output.match(/\d+\.\d+\.\d+/)?.[0]
}

export async function probeAgents(agents: readonly AgentProbe[], kit?: KitOptions): Promise<InstalledAgent[]> {
  return Promise.all(
    agents.map(async ({ agent, defaultProgram, installHint, check }): Promise<InstalledAgent> => {
      const agentLayer = kit?.agents?.[agent]
      const env = buildEnv(mergeEnv(kit?.env, agentLayer?.env))
      const program = agentLayer?.path ?? defaultProgram
      const found = findProgram(program, env)
      if (!found) {
        return { agent, installed: false, problem: `Could not find "${program}". Install it: ${installHint}` }
      }
      const problem = check?.()
      if (problem) {
        return { agent, installed: false, path: found, problem }
      }
      const version = await readVersion(found, env)
      return { agent, installed: true, path: found, ...(version ? { version } : {}) }
    }),
  )
}
