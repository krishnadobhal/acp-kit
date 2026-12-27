import { connectAntigravity } from "./antigravity/index.ts"
import { connectClaude } from "./claude/index.ts"
import { connectCodex } from "./codex/index.ts"
import type { AgentProbe } from "../core/detect.ts"
import type { Connect } from "../core/driver.ts"
import type { AgentName } from "../types.ts"

export type AgentEntry = AgentProbe & {
  connect: Connect<unknown>
}

function checkClaudeSdk(): string | undefined {
  try {
    import.meta.resolve("@anthropic-ai/claude-agent-sdk")
    return undefined
  } catch {
    return "Package @anthropic-ai/claude-agent-sdk is not installed. Run: npm install @anthropic-ai/claude-agent-sdk"
  }
}

export const AGENTS: Record<AgentName, AgentEntry> = {
  claude: {
    agent: "claude",
    defaultProgram: "claude",
    installHint: "npm install -g @anthropic-ai/claude-code",
    connect: connectClaude as Connect<unknown>,
    check: checkClaudeSdk,
  },
  codex: {
    agent: "codex",
    defaultProgram: "codex",
    installHint: "npm install -g @openai/codex",
    connect: connectCodex as Connect<unknown>,
  },
  antigravity: {
    agent: "antigravity",
    defaultProgram: "agy",
    installHint: "https://antigravity.google",
    connect: connectAntigravity as Connect<unknown>,
  },
}

export const AGENT_LIST: readonly AgentEntry[] = Object.values(AGENTS)
