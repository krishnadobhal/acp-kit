import { start, type AgentName } from "@krishnadobhal/acp-kit"

const agent = (process.argv[2] ?? "claude") as AgentName

const session = await start({
  agent,
  onQuestion: "decline",
})

try {
  const turn = session.send("Say hello in one short sentence.")
  for await (const event of turn) {
    if (event.type === "text") process.stdout.write(event.text)
  }
  const result = await turn.result
  console.log("\nStop reason:", result.stopReason)
} finally {
  await session.close()
}
