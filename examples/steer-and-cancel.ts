import { start, type AgentName } from "@krishnadobhal/acp-kit"

const agent = (process.argv[2] ?? "claude") as AgentName

const session = await start({
  agent,
  onQuestion: "decline",
})

try {
  const first = session.send("Write a detailed explanation of how TCP works.")
  let steered = false
  for await (const event of first) {
    if (event.type !== "text") continue
    process.stdout.write(event.text)
    if (!steered) {
      steered = true
      await session.steer("Keep it to one sentence.")
    }
  }
  const firstResult = await first.result
  console.log("\nFirst turn:", firstResult.stopReason)

  const second = session.send("Write a very long story about a lighthouse.")
  let cancelled = false
  for await (const event of second) {
    if (event.type === "text" && !cancelled) {
      cancelled = true
      await session.cancel()
    }
  }
  const secondResult = await second.result
  console.log("Second turn:", secondResult.stopReason)
} finally {
  await session.close()
}
