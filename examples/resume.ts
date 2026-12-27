import { mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { start, type AgentName } from "@krishnadobhal/acp-kit"

const agent = (process.argv[2] ?? "claude") as AgentName
const cwd = mkdtempSync(join(tmpdir(), "acp-kit-resume-"))

try {
  const first = await start({ agent, cwd, onQuestion: "decline" })
  const sessionId = first.id
  try {
    const remembered = await first.send("Remember the code word: cobalt.").result
    console.log("First session:", sessionId, "-", remembered.text)
  } finally {
    await first.close()
  }

  const second = await start({ agent, cwd, resume: sessionId, onQuestion: "decline" })
  try {
    const recalled = await second.send("What code word did I ask you to remember?").result
    console.log("Resumed session:", second.id, "-", recalled.text)
  } finally {
    await second.close()
  }
} finally {
  await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
