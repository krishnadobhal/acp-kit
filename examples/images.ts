import { join } from "node:path"
import { start, type AgentName } from "@krishnadobhal/acp-kit"

const agent = (process.argv[2] ?? "claude") as AgentName
const imagePath = join(import.meta.dirname, "assets", "red-circle.png")

const session = await start({
  agent,
  onQuestion: "decline",
})

try {
  const result = await session.send([
    { type: "text", text: "What shape and color are shown in this image?" },
    { type: "image", path: imagePath },
  ]).result
  console.log(result.text)
} finally {
  await session.close()
}
