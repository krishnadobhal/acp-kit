import { join } from "node:path"
import { createKit, type AgentName } from "@krishnadobhal/acp-kit"

const agent = (process.argv[2] ?? "claude") as AgentName
const serverPath = join(import.meta.dirname, "assets", "mcp-server.mjs")

const kit = createKit({
  onQuestion: "decline",
  effort: "high",
  systemPrompt: "Be concise.",
  env: { APP_MODE: "demo", DEBUG: undefined },
  mcpServers: {
    local: {
      command: process.execPath,
      args: [serverPath],
      env: { GREETING_PREFIX: "Howdy" },
    },
  },
  onPermission: (request) => {
    if (request.kind === "tool" && request.toolName?.endsWith("greet")) return "allow"
    return { decision: "deny", reason: "Only the local greet tool is allowed" }
  },
  agents: {
    claude: { flags: ["--max-turns", "4"] },
    codex: { flags: ["-c", "hide_agent_reasoning=true"] },
    antigravity: { native: { configOptions: { thought_level: "high" } } },
  },
})

const session = await kit.start({ agent })

try {
  const result = await session.send(
    'Call the "greet" tool on the "local" MCP server with the message "hello" and reply with its exact output.',
  ).result
  console.log(result.text)
} finally {
  await session.close()
}
