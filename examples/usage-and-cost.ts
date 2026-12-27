import { start, type AgentName } from "@krishnadobhal/acp-kit"

const agent = (process.argv[2] ?? "claude") as AgentName

const session = await start({
  agent,
  estimateCost: true,
  onQuestion: "decline",
})

try {
  const result = await session.send("Say hello in one short sentence.").result
  console.log("Reply:", result.text)
  if (result.usage) {
    console.log(
      `Tokens: ${result.usage.inputTokens} in (${result.usage.cachedInputTokens} cached), ${result.usage.outputTokens} out`,
    )
  }
  if (result.cost) {
    console.log(`Cost: $${result.cost.usd.toFixed(6)} (${result.cost.source})`)
  } else {
    console.log("Cost: unavailable for this model")
  }
} finally {
  await session.close()
}
