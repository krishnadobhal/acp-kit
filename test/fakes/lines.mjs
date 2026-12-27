import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import { basename } from "node:path"

if (process.env.ACP_KIT_FAKE_LOG) {
  const entry = basename(process.argv[1] ?? "", ".mjs")
  const agent = entry === "agy" ? "antigravity" : entry
  appendFileSync(process.env.ACP_KIT_FAKE_LOG, `${agent}\n`)
}

if (process.argv.includes("--version")) {
  console.log("fake-agent 1.2.3 (test)")
  process.exit(0)
}

const EXAMPLE_PROMPTS = [
  [/^say hello/i, "hello"],
  [/get_weather/i, 'tool get_weather {"city":"Paris"}'],
  [/deploy tool/i, 'tool deploy {"env":"staging"}'],
  [/file edit or write tool.*notes\.txt/i, "edit notes.txt"],
  [/shell command to create.*denied\.txt/i, "run"],
  [/use your question tool/i, "question"],
  [/what shape and color are shown in this image/i, "image"],
  [/detailed explanation of how tcp/i, "wait"],
  [/very long story/i, "wait"],
  [/call the "greet" tool on the "local" mcp server/i, 'mcp local greet {"message":"hello"}'],
  [/remember the code word:\s*cobalt/i, "remember cobalt"],
  [/what code word did i ask you to remember/i, "recall cobalt"],
]

export function translatePrompt(text) {
  for (const [pattern, mapped] of EXAMPLE_PROMPTS) {
    if (pattern.test(text)) return mapped
  }
  return text
}

export function lines(onMessage) {
  let rest = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => {
    const parts = (rest + chunk).split("\n")
    rest = parts.pop()
    for (const line of parts) if (line.trim()) onMessage(JSON.parse(line))
  })
  process.stdin.on("end", () => process.exit(0))
  return (message) => process.stdout.write(JSON.stringify(message) + "\n")
}

/** What a prompt of "report" answers with, so tests can see how the agent was started */
export const report = (extra) =>
  JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: { ADDED: process.env.ADDED ?? null, REMOVED: process.env.REMOVED ?? null }, ...extra })

export async function callHttpTool(url, headers, name, args) {
  const post = (body, extra = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers, ...extra }, body: JSON.stringify({ jsonrpc: "2.0", ...body }) })
  const read = async (response) => {
    const text = await response.text()
    const data = text.split("\n").find((line) => line.startsWith("data: {"))
    return JSON.parse(data ? data.slice(6) : text)
  }
  await read(await post({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } } }))
  const list = await read(await post({ id: 2, method: "tools/list", params: {} }))
  const called = await read(await post({ id: 3, method: "tools/call", params: { name, arguments: args } }))
  const status = async (extra) => (await post({ id: 4, method: "tools/list", params: {} }, extra)).status
  return { tools: list.result.tools, result: called.result, statuses: { ok: await status({}), wrongToken: await status({ Authorization: "Bearer no" }), foreignOrigin: await status({ origin: "https://evil.example" }) } }
}

export async function callStdioMcp(server, name, args) {
  const extraEnv = Array.isArray(server.env)
    ? Object.fromEntries(server.env.map((entry) => [entry.name, entry.value]))
    : (server.env ?? {})
  const child = spawn(server.command, server.args ?? [], {
    env: { ...process.env, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  try {
    let buffer = ""
    const reply = (id) =>
      new Promise((resolve, reject) => {
        const onData = (chunk) => {
          buffer += chunk
          const parts = buffer.split("\n")
          buffer = parts.pop()
          for (const line of parts) {
            if (!line.trim()) continue
            const msg = JSON.parse(line)
            if (msg.id === id) {
              child.stdout.off("data", onData)
              resolve(msg)
            }
          }
        }
        child.stdout.setEncoding("utf8")
        child.stdout.on("data", onData)
        child.once("error", reject)
      })
    const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`)
    const init = reply(1)
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } } })
    await init
    const called = reply(2)
    send({ id: 2, method: "tools/call", params: { name, arguments: args } })
    const res = await called
    return res.result.content[0].text
  } finally {
    child.stdin.end()
    child.kill()
  }
}
