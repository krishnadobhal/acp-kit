import { createInterface } from "node:readline"

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const prefix = process.env.GREETING_PREFIX ?? "Hello"

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)

rl.on("line", (line) => {
  if (!line.trim()) return
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === "initialize") {
    return send({
      id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "local-example", version: "1.0.0" },
      },
    })
  }
  if (method === "tools/list") {
    return send({
      id,
      result: {
        tools: [
          {
            name: "greet",
            description: "Prefixes a message with GREETING_PREFIX from the server environment",
            inputSchema: {
              type: "object",
              properties: { message: { type: "string" } },
              required: ["message"],
            },
          },
        ],
      },
    })
  }
  if (method === "tools/call" && params?.name === "greet") {
    const message = params.arguments?.message ?? ""
    return send({ id, result: { content: [{ type: "text", text: `${prefix}: ${message}` }] } })
  }
  send({ id, error: { code: -32601, message: `Unknown method: ${method}` } })
})
