import assert from "node:assert/strict"
import { test } from "node:test"
import { estimate, listPrices } from "../../src/core/prices.ts"

const page = { google: { models: { "gemini-x": { cost: { input: 3, output: 15, cache_read: 0.15 } }, free: {} } }, openai: { models: { "gpt-x": { cost: { input: 1, output: 2 } } } }, reseller: { models: { "gemini-x": { cost: { input: 99, output: 99 } } } } }

test("reads prices from the makers only, once, and tries again after a failure", async (t) => {
  let calls = 0
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) throw Error("offline")
    return Response.json(page)
  })
  assert.deepEqual(await listPrices(), {})
  const prices = await listPrices()
  await listPrices()
  assert.equal(calls, 2)
  assert.deepEqual(prices, { "gemini-x": { input: 3, output: 15, cachedInput: 0.15 }, "gpt-x": { input: 1, output: 2 } })
})

test("cached tokens cost the input price when no other is known", () => {
  assert.equal(estimate({ inputTokens: 1_000_000, cachedInputTokens: 500_000, outputTokens: 0 }, { input: 2, output: 0 }), 2)
  assert.equal(estimate({ inputTokens: 1_000_000, cachedInputTokens: 500_000, outputTokens: 1_000_000 }, { input: 2, output: 4, cachedInput: 1 }), 5.5)
})
