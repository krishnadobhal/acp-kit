export type AgentErrorCode =
  | "not_installed"
  | "auth_required"
  | "session_not_found"
  | "unsupported"
  | "invalid_options"
  | "busy"
  | "not_running"
  | "turn_failed"
  | "exited"
  | "timeout"
  | "closed"

export class AgentError extends Error {
  readonly code: AgentErrorCode

  constructor(code: AgentErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "AgentError"
    this.code = code
  }
}

const SESSION_NOT_FOUND = /no conversation found|no rollout found|session not found|failed to read session/i
const AUTH_REQUIRED = /not logged in|please run \/login|invalid api key|authentication required|auth_required|unauthorized/i
const AUTH_HINT = "Sign in with the agent's own command or pass its API key in env."

function numericCode(value: unknown): number | undefined {
  if (typeof value === "object" && value !== null && "code" in value) {
    const code = (value as { code: unknown }).code
    if (typeof code === "number") return code
  }
  return undefined
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message: unknown }).message
    if (typeof message === "string") return message
  }
  return String(error)
}

function withAuthHint(message: string): string {
  if (message.includes(AUTH_HINT)) return message
  const separator = message.length === 0 || /[.!?]$/.test(message) ? " " : ". "
  return message ? `${message}${separator}${AUTH_HINT}` : AUTH_HINT
}

export function toAgentError(error: unknown, fallback: AgentErrorCode): AgentError {
  if (error instanceof AgentError) {
    if (error.code !== "exited" && error.code !== "turn_failed") return error
    if (SESSION_NOT_FOUND.test(error.message)) {
      return new AgentError("session_not_found", error.message, { cause: error })
    }
    if (numericCode(error.cause) === -32000 || AUTH_REQUIRED.test(error.message)) {
      return new AgentError("auth_required", withAuthHint(error.message), { cause: error })
    }
    return error
  }

  const message = errorMessage(error)
  if (SESSION_NOT_FOUND.test(message)) {
    return new AgentError("session_not_found", message, { cause: error })
  }
  if (numericCode(error) === -32000 || AUTH_REQUIRED.test(message)) {
    return new AgentError("auth_required", withAuthHint(message), { cause: error })
  }
  return new AgentError(fallback, message, { cause: error })
}
