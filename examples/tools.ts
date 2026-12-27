import { createKit, tool, type AgentName } from "@krishnadobhal/acp-kit"
import { z } from "zod"

const agent = (process.argv[2] ?? "claude") as AgentName

const weather = tool({
  name: "get_weather",
  description: "Returns the current weather for a city",
  input: z.object({ city: z.string() }),
  run: async ({ city }) => `Sunny in ${city}`,
})

const deploy = tool({
  name: "deploy",
  description: "Deploys the latest build to an environment",
  input: z.object({ env: z.enum(["staging", "production"]) }),
  needsApproval: true,
  run: ({ env }) => ({ deployed: env }),
})

const kit = createKit({
  tools: [weather, deploy],
  onPermission: (request) => {
    if (request.toolName === "deploy" && request.input?.env === "staging") return "allow"
    return { decision: "deny", reason: "Only staging deploys are allowed" }
  },
  onQuestion: "decline",
})

const session = await kit.start({ agent })

try {
  const first = await session.send("Check the weather in Paris using the get_weather tool.").result
  console.log("Weather:", first.text)

  const second = await session.send("Deploy to staging using the deploy tool.").result
  console.log("Deploy:", second.text)
} finally {
  await session.close()
}
