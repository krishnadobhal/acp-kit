import { existsSync, mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { start, type AgentName, type PermissionAnswer } from "@krishnadobhal/acp-kit"

const agent = (process.argv[2] ?? "claude") as AgentName
const cwd = mkdtempSync(join(tmpdir(), "acp-kit-permissions-"))

const session = await start({
  agent,
  cwd,
  access: "ask",
  onQuestion: "decline",
  onPermission: (request): PermissionAnswer => {
    console.log(`Permission request [${request.kind}]: ${request.title}`)
    if (request.kind === "edit") return "allow"
    if (request.kind === "command") return { decision: "deny", reason: "Commands are not allowed" }
    return "deny"
  },
})

try {
  const editTurn = await session.send(
    'Use your file edit or write tool (not shell) to create "notes.txt" in the current folder containing: hello',
  ).result
  console.log("Edit turn:", editTurn.text)
  console.log("notes.txt exists:", existsSync(join(cwd, "notes.txt")))

  const commandTurn = session.send(
    'Run a shell command to create a file named "denied.txt" containing "blocked" in the current folder.',
  )
  for await (const event of commandTurn) {
    if (event.type === "permission_denied") {
      console.log(`Denied [${event.request.kind}]: ${event.reason}`)
    }
  }
  const commandResult = await commandTurn.result
  console.log("Command turn:", commandResult.text)
} finally {
  await session.close()
  await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
