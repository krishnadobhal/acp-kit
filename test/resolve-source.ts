import { registerHooks } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const entry = pathToFileURL(resolve(import.meta.dirname, "..", "src", "index.ts")).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@krishnadobhal/acp-kit") return { url: entry, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const MODELS_DEV_URL = "https://models.dev/api.json"
const FAKE_PRICES_PAGE = {
  openai: {
    models: {
      m1: { cost: { input: 10, cache_read: 1, output: 20 } },
    },
  },
}

const realFetch = globalThis.fetch

globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (url === MODELS_DEV_URL) {
    return new Response(JSON.stringify(FAKE_PRICES_PAGE), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  const { hostname } = new URL(url)
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]") {
    return realFetch(input, init)
  }
  throw new Error(`Network access is disabled in tests: ${url}`)
}
