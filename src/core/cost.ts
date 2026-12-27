import type { Outcome } from "./driver.ts"
import { estimate } from "./prices.ts"
import type { Cost, Price } from "../types.ts"

export function createCostTracker(options: {
  prices?: Record<string, Price>
  downloadedPrices?: Promise<Record<string, Price>>
}): (outcome: Outcome) => Promise<Cost | undefined> {
  let estimatedUsd = 0
  let costUnknown = false

  return async (outcome: Outcome): Promise<Cost | undefined> => {
    if (outcome.reportedUsd !== undefined) {
      return { usd: outcome.reportedUsd, source: "reported" }
    }
    if (!outcome.usage || (!options.prices && !options.downloadedPrices)) return undefined
    if (costUnknown) return undefined
    const model = outcome.model
    let price = model ? options.prices?.[model] : undefined
    if (!price && model && options.downloadedPrices) {
      price = (await options.downloadedPrices)[model]
    }
    if (!price) {
      costUnknown = true
      return undefined
    }
    estimatedUsd += estimate(outcome.usage, price)
    return { usd: estimatedUsd, source: "estimated" }
  }
}
