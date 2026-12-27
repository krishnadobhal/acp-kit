import { listAgents } from "@krishnadobhal/acp-kit"

const agents = await listAgents()

for (const entry of agents) {
  if (entry.installed) {
    console.log(`${entry.agent}: installed (${entry.version ?? "unknown version"}) at ${entry.path}`)
  } else {
    console.log(`${entry.agent}: missing - ${entry.problem}`)
  }
}
