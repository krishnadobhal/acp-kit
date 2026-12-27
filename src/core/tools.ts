import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node"
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import type { z } from "zod"

export const SERVER = "acpkit"

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean }

export type Tool<Input extends z.ZodObject = z.ZodObject> = {
  /** Unique tool name, 1-64 characters of letters, numbers, `_` or `-` */
  name: string
  /** Shown to the model so it knows when to call the tool */
  description: string
  /** Zod object schema for the tool's input */
  input: Input
  /** Ask `onPermission` before running the tool */
  needsApproval?: boolean
  /** Runs in this process. Return a string, JSON value, or throw an error */
  run(input: z.output<Input>): unknown
}

export type RunTool = (tool: Tool, input: Record<string, unknown>) => Promise<ToolResult>

export function tool<Input extends z.ZodObject>(definition: Tool<Input>): Tool<Input> {
  return definition
}

const sha256 = (value: string) => createHash("sha256").update(value).digest()

export async function serveTools(
  tools: Tool[],
  run: RunTool,
): Promise<{ url: string; headers: Record<string, string>; close(): Promise<void> }> {
  const token = randomBytes(32).toString("hex")
  const expectedAuth = sha256(`Bearer ${token}`)
  const validateHost = localhostHostValidation()
  const validateOrigin = localhostOriginValidation()

  const mcpHandler = createMcpHandler(() => {
    const server = new McpServer({ name: SERVER, version: "0.1.0" })
    for (const entry of tools) {
      server.registerTool(entry.name, { description: entry.description, inputSchema: entry.input }, (input) =>
        run(entry, input as Record<string, unknown>),
      )
    }
    return server
  })
  const handleMcp = toNodeHandler(mcpHandler)

  const server = createServer((req, res) => {
    if (!validateHost(req, res)) return
    if (!validateOrigin(req, res)) return
    const auth = req.headers.authorization
    if (typeof auth !== "string" || !timingSafeEqual(sha256(auth), expectedAuth)) {
      res.writeHead(401, { "content-type": "text/plain" }).end("Unauthorized")
      return
    }
    void handleMcp(req, res)
  })

  // A tool may wait on a human approval dialog.
  server.requestTimeout = 0

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  server.unref()

  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    headers: { Authorization: `Bearer ${token}` },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
