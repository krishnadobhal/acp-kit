import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import { z } from "zod"
import { start, tool, type PermissionRequest } from "../../src/index.ts"
import { folder } from "../folder.ts"

const fake = join(import.meta.dirname, "..", "fakes", "antigravity.mjs")

const ping = tool({
  name: "ping",
  description: "Returns pong",
  input: z.object({}),
  run: () => "pong",
})

test("native.meta.antigravity merges with systemPrompt and eagerMcpServers", async () => {
  const session = await start({
    agent: "antigravity",
    path: fake,
    cwd: folder(),
    onQuestion: "decline",
    systemPrompt: "Be concise.",
    tools: [ping],
    native: {
      meta: {
        outer: 1,
        antigravity: {
          custom: "yes",
          eagerMcpServers: ["docs"],
        },
      },
    },
  })
  try {
    const seen = JSON.parse((await session.send("report").result).text)
    const meta = seen.start._meta
    assert.equal(meta.outer, 1)
    assert.equal(meta.antigravity.custom, "yes")
    assert.deepEqual(meta.antigravity.systemPrompt, { append: "Be concise." })
    assert.deepEqual(meta.antigravity.eagerMcpServers, ["docs", "acpkit"])
  } finally {
    await session.close()
  }
})

test("native.meta.antigravity user keys win and eagerMcpServers avoids duplicates", async () => {
  const session = await start({
    agent: "antigravity",
    path: fake,
    cwd: folder(),
    onQuestion: "decline",
    systemPrompt: "Ignored.",
    tools: [ping],
    native: {
      meta: {
        antigravity: {
          systemPrompt: { append: "User wins." },
          eagerMcpServers: ["acpkit", "docs"],
        },
      },
    },
  })
  try {
    const seen = JSON.parse((await session.send("report").result).text)
    const agy = seen.start._meta.antigravity
    assert.deepEqual(agy.systemPrompt, { append: "User wins." })
    assert.deepEqual(agy.eagerMcpServers, ["acpkit", "docs"])
  } finally {
    await session.close()
  }
})

test("a call to another MCP server is asked about as a tool, not as a command", async () => {
  const requests: PermissionRequest[] = []
  const session = await start({
    agent: "antigravity",
    path: fake,
    cwd: folder(),
    onQuestion: "decline",
    tools: [ping],
    mcpServers: { local: { command: process.execPath, args: ["unused.mjs"] } },
    onPermission: (request) => {
      requests.push(request)
      return "deny"
    },
  })
  try {
    await session.send('mcp local ping {"message":"hello"}').result
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.kind, "tool")
    assert.equal(requests[0]!.toolName, "ping")
    assert.equal(requests[0]!.command, undefined)
  } finally {
    await session.close()
  }
})
