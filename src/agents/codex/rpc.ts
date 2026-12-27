import type { Readable, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"

export class RpcError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(message)
    this.name = "RpcError"
    this.code = code
  }
}

export type RpcHandlers = {
  request: (method: string, params: unknown) => unknown | Promise<unknown>
  notification: (method: string, params: unknown) => void
}

export type RpcClient = {
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>
  notify: (method: string, params?: unknown) => void
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

export function openRpc(streams: { stdin: Writable; stdout: Readable }, handlers: RpcHandlers): RpcClient {
  const { stdin, stdout } = streams
  const pending = new Map<unknown, Pending>()
  const decoder = new StringDecoder("utf8")
  let nextId = 0
  let buffer = ""

  const write = (message: unknown) => {
    if (!stdin.destroyed && stdin.writable) {
      stdin.write(`${JSON.stringify(message)}\n`)
    }
  }

  const handleLine = (line: string) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return
    const message = parsed as Record<string, unknown>

    if (typeof message.method === "string") {
      if ("id" in message && message.id !== undefined && message.id !== null) {
        const id = message.id
        let outcome: Promise<unknown>
        try {
          outcome = Promise.resolve(handlers.request(message.method as string, message.params))
        } catch (error) {
          outcome = Promise.reject(error)
        }
        outcome.then(
          (result) => write({ id, result: result ?? null }),
          (error: unknown) => {
            const code = error instanceof RpcError ? error.code : -32603
            const text = error instanceof Error ? error.message : String(error)
            write({ id, error: { code, message: text } })
          },
        )
      } else {
        handlers.notification(message.method, message.params)
      }
      return
    }

    if ("id" in message) {
      const waiter = pending.get(message.id)
      if (!waiter) return
      pending.delete(message.id)
      if ("error" in message && message.error !== null && message.error !== undefined) {
        const err = message.error as Record<string, unknown>
        const code = typeof err.code === "number" ? err.code : -32603
        const text = typeof err.message === "string" ? err.message : "RPC error"
        waiter.reject(new RpcError(code, text))
      } else {
        waiter.resolve(message.result)
      }
    }
  }

  stdout.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk)
    for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line) handleLine(line)
    }
  })

  stdout.on("end", () => {
    buffer += decoder.end()
    const line = buffer.trim()
    buffer = ""
    if (line) handleLine(line)
  })

  return {
    call<T = unknown>(method: string, params?: unknown): Promise<T> {
      const id = ++nextId
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
        write(params === undefined ? { id, method } : { id, method, params })
      })
    },
    notify(method: string, params?: unknown) {
      write(params === undefined ? { method } : { method, params })
    },
  }
}
