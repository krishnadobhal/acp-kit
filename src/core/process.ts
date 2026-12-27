import { spawn as nodeSpawn, spawnSync, type ChildProcess } from "node:child_process"
import { accessSync, constants, readFileSync, statSync } from "node:fs"
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path"
import type { Readable, Writable } from "node:stream"
import { spawn as crossSpawn } from "cross-spawn"
import { AgentError } from "./errors.ts"

export type AgentProcess = {
  child: ChildProcess
  stdin: Writable
  stdout: Readable
  exited: Promise<AgentError>
  stop(): Promise<void>
}

const WINDOWS = process.platform === "win32"
const STDERR_LIMIT = 4000
const STOP_WAIT_MS = 2000
const CLOSE_GRACE_MS = 500
const DROPPED_ENV = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CODEX_THREAD_ID",
])

const active = new Set<ChildProcess>()
let exitHookInstalled = false

function killTreeSync(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (WINDOWS) {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
    } else {
      process.kill(-pid, "SIGKILL")
    }
  } catch {
    try {
      child.kill("SIGKILL")
    } catch {}
  }
}

function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (WINDOWS) {
      const killer = nodeSpawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
      killer.on("error", () => {
        try {
          child.kill("SIGKILL")
        } catch {}
      })
    } else {
      process.kill(-pid, "SIGKILL")
    }
  } catch {
    try {
      child.kill("SIGKILL")
    } catch {}
  }
}

function ensureExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on("exit", () => {
    for (const child of active) killTreeSync(child)
    active.clear()
  })
}

function shouldDropEnv(name: string): boolean {
  const upper = WINDOWS ? name.toUpperCase() : name
  return DROPPED_ENV.has(upper) || upper.startsWith("CODEX_SANDBOX")
}

export function buildEnv(extra?: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || shouldDropEnv(key)) continue
    env[key] = value
  }
  if (!extra) return env
  for (const [key, value] of Object.entries(extra)) {
    if (WINDOWS) {
      const lower = key.toLowerCase()
      for (const existing of Object.keys(env)) {
        if (existing.toLowerCase() === lower) delete env[existing]
      }
    } else {
      delete env[key]
    }
    if (value !== undefined) env[key] = value
  }
  return env
}

function envValue(env: Record<string, string>, name: string): string | undefined {
  if (!WINDOWS) return env[name]
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isJsFile(filePath: string): boolean {
  return /\.(?:mjs|cjs|js)$/i.test(filePath)
}

function isRunnable(filePath: string): boolean {
  if (!isFile(filePath)) return false
  if (WINDOWS) return extname(filePath) !== ""
  if (isJsFile(filePath)) return true
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function windowsExts(env: Record<string, string>): string[] {
  const raw = envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD"
  return raw.split(";").filter(Boolean)
}

export function findProgram(program: string, env: Record<string, string>): string | undefined {
  const hasSep = program.includes("/") || program.includes("\\") || isAbsolute(program)
  const exts = WINDOWS ? windowsExts(env) : []

  const check = (candidate: string): string | undefined => {
    if (WINDOWS) {
      if (extname(candidate) !== "") {
        return isRunnable(candidate) ? resolve(candidate) : undefined
      }
      for (const ext of exts) {
        const withExt = candidate + ext
        if (isRunnable(withExt)) return resolve(withExt)
      }
      return undefined
    }
    return isRunnable(candidate) ? resolve(candidate) : undefined
  }

  if (hasSep) return check(program)

  const pathVar = envValue(env, "PATH") ?? ""
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue
    const found = check(join(dir, program))
    if (found) return found
  }
  return undefined
}

function unwrapCmdShim(file: string): string {
  if (!WINDOWS || !/\.cmd$/i.test(file)) return file
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return file
  }
  // npm .cmd shims pass arguments through cmd.exe, which truncates at newlines and 8191 chars.
  const match = text.match(/["']?%~?dp0\\?([^"'\r\n]+)["']?\s+%\*/i)
  if (!match?.[1]) return file
  const target = resolve(dirname(file), match[1])
  return /\.(?:js|mjs|cjs|exe)$/i.test(target) && isFile(target) ? target : file
}

export function launch({
  file,
  args,
  cwd,
  env,
}: {
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
}): AgentProcess {
  ensureExitHook()
  const target = unwrapCmdShim(file)
  const options = {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: !WINDOWS,
  }

  const child = isJsFile(target)
    ? nodeSpawn(process.execPath, [target, ...args], options)
    : crossSpawn(target, args, options)

  active.add(child)

  const stdin = child.stdin!
  const stdout = child.stdout!
  stdin.on("error", () => {})

  let stderr = ""
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_LIMIT)
  })

  let settled = false
  let closeTimer: NodeJS.Timeout | undefined
  let resolveExited!: (error: AgentError) => void
  const exited = new Promise<AgentError>((resolve) => {
    resolveExited = resolve
  })

  const buildExitError = (code: number | null, signal: NodeJS.Signals | null) => {
    const tail = stderr.trim()
    const detail = tail ? `: ${tail}` : ""
    const how = code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`
    return new AgentError("exited", `The agent ended with ${how}${detail}`)
  }

  const finish = (error: AgentError) => {
    if (settled) return
    settled = true
    if (closeTimer) clearTimeout(closeTimer)
    active.delete(child)
    resolveExited(error)
  }

  child.on("error", (error) => {
    finish(new AgentError("not_installed", `Could not start ${file}: ${error.message}`, { cause: error }))
  })

  // If a grandchild keeps inherited pipes open after the agent exits, "close" never fires.
  child.on("exit", (code, signal) => {
    if (settled || closeTimer) return
    closeTimer = setTimeout(() => {
      stdin.destroy()
      stdout.destroy()
      child.stderr?.destroy()
      finish(buildExitError(code, signal))
    }, CLOSE_GRACE_MS)
    closeTimer.unref()
  })

  child.on("close", (code, signal) => {
    finish(buildExitError(code, signal))
  })

  let stopping: Promise<void> | undefined
  const stop = (): Promise<void> => {
    if (settled) return Promise.resolve()
    if (stopping) return stopping
    stopping = (async () => {
      try {
        stdin.end()
      } catch {}
      let timer: NodeJS.Timeout | undefined
      const timedOut = await Promise.race([
        exited.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), STOP_WAIT_MS)
          timer.unref()
        }),
      ])
      if (timer) clearTimeout(timer)
      if (timedOut && !settled) {
        killTree(child)
        await exited
      }
    })()
    return stopping
  }

  return { child, stdin, stdout, exited, stop }
}

export function requireFolder(cwd: string): void {
  let ok = false
  try {
    ok = statSync(cwd).isDirectory()
  } catch {
    ok = false
  }
  if (!ok) throw new AgentError("invalid_options", `Folder does not exist: ${cwd}`)
}
