import type { Price, Usage } from "../types.ts"

const URL = "https://models.dev/api.json"
const PROVIDERS = ["google", "openai", "anthropic"] as const
const TIMEOUT_MS = 10_000

let cached: Promise<Record<string, Price>> | undefined

type ModelsDevPage = Record<
  string,
  {
    models?: Record<
      string,
      {
        cost?: {
          input?: unknown
          output?: unknown
          cache_read?: unknown
        }
      }
    >
  }
>

export function listPrices(): Promise<Record<string, Price>> {
  if (cached) return cached
  const request = (async (): Promise<Record<string, Price>> => {
    try {
      const response = await fetch(URL, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!response.ok) throw Error(`HTTP ${response.status}`)
      const page = (await response.json()) as ModelsDevPage
      const prices: Record<string, Price> = {}
      for (const provider of PROVIDERS) {
        const models = page?.[provider]?.models
        if (!models || typeof models !== "object") continue
        for (const [id, entry] of Object.entries(models)) {
          const cost = entry?.cost
          if (typeof cost?.input !== "number" || typeof cost?.output !== "number") continue
          const price: Price = { input: cost.input, output: cost.output }
          if (typeof cost.cache_read === "number") price.cachedInput = cost.cache_read
          prices[id] = price
        }
      }
      return prices
    } catch {
      cached = undefined
      return {}
    }
  })()
  cached = request
  return request
}

export function estimate(usage: Usage, price: Price): number {
  const cachedTokens = Math.min(usage.cachedInputTokens, usage.inputTokens)
  const uncachedTokens = Math.max(0, usage.inputTokens - cachedTokens)
  const cachedRate = price.cachedInput ?? price.input
  return (uncachedTokens * price.input + cachedTokens * cachedRate + usage.outputTokens * price.output) / 1_000_000
}
