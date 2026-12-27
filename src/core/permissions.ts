import { realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path"
import type { Access, OnPermission, OnQuestion, PermissionAnswer, PermissionRequest, Question } from "../types.ts"

export type PermissionContext = {
  cwd: string
  access: Access
  onPermission?: OnPermission
  signal: () => AbortSignal | undefined
  deny: (request: PermissionRequest, reason: string) => { allow: false; reason: string }
}

export function realPathFor(target: string): string {
  let current = resolve(target)
  const missing: string[] = []
  while (true) {
    try {
      return resolve(realpathSync.native(current), ...missing.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(target)
      missing.push(basename(current))
      current = parent
    }
  }
}

export function isInsideCwd(cwd: string, filePath: string): boolean {
  const realCwd = realPathFor(cwd)
  const realFile = realPathFor(resolve(cwd, filePath))
  const rel = relative(realCwd, realFile)
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
}

export function raceWithAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) return Promise.resolve({ aborted: true })
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ aborted: true })
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve({ aborted: false, value })
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        if (signal.aborted) resolve({ aborted: true })
        else reject(error)
      },
    )
  })
}

export async function askPermission(
  context: PermissionContext,
  request: PermissionRequest,
  callback: OnPermission,
): Promise<{ allow: boolean; reason: string }> {
  const signal = context.signal()
  if (!signal || signal.aborted) {
    return context.deny(request, "Turn ended.")
  }
  let answer: PermissionAnswer
  try {
    const outcome = await raceWithAbort(Promise.resolve(callback(request, { signal })), signal)
    if (outcome.aborted) return context.deny(request, "Turn cancelled.")
    answer = outcome.value
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return context.deny(request, message || "Permission callback threw an error.")
  }
  if (answer === "allow") return { allow: true, reason: "" }
  if (answer === "deny") return context.deny(request, "Denied by onPermission.")
  if (answer.decision === "allow") return { allow: true, reason: answer.reason ?? "" }
  return context.deny(request, answer.reason ?? "Denied by onPermission.")
}

export async function decidePermission(
  context: PermissionContext,
  request: PermissionRequest,
): Promise<{ allow: boolean; reason: string }> {
  if (context.access === "full") return { allow: true, reason: "" }
  if (context.access === "auto-edit" && request.kind === "edit") {
    if (request.paths && request.paths.length > 0 && request.paths.every((file) => isInsideCwd(context.cwd, file))) {
      return { allow: true, reason: "" }
    }
  }
  if (context.access === "read-only") return context.deny(request, "Session is read-only.")
  if (!context.onPermission) {
    return context.deny(request, "Denied because no onPermission callback was provided.")
  }
  return askPermission(context, request, context.onPermission)
}

export async function askUserQuestion(
  onQuestion: OnQuestion | "decline",
  signal: AbortSignal | undefined,
  question: Question,
): Promise<string[] | null> {
  if (onQuestion === "decline") return null
  if (!signal || signal.aborted) return null
  try {
    const outcome = await raceWithAbort(Promise.resolve(onQuestion(question, { signal })), signal)
    if (outcome.aborted) return null
    const answer = outcome.value
    if (answer === null || answer === undefined) return null
    if (typeof answer === "string") return [answer]
    if (Array.isArray(answer)) return answer
    return null
  } catch {
    return null
  }
}
