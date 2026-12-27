import { createInterface } from "node:readline/promises"
import { start, type AgentName } from "@krishnadobhal/acp-kit"

const agent = (process.argv[2] ?? "claude") as AgentName

const session = await start({
  agent,
  onQuestion: async (question, { signal }) => {
    console.log("Question:", question.question)
    for (const option of question.options) {
      console.log(`  - ${option.label}${option.description ? `: ${option.description}` : ""}`)
    }
    if (!process.stdin.isTTY) {
      const choice = question.options[0]?.label ?? null
      console.log("Chosen (non-TTY):", choice)
      return choice
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const answer = await rl.question("Your answer: ", { signal })
      return answer.trim() || null
    } finally {
      rl.close()
    }
  },
})

try {
  const result = await session.send(
    "Use your question tool to ask me a multiple-choice question with options Red and Blue, then reply with my choice.",
  ).result
  console.log("Reply:", result.text)
} finally {
  await session.close()
}
