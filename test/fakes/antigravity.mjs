import { writeFileSync } from "node:fs"
import { callHttpTool, callStdioMcp, lines, report, translatePrompt } from "./lines.mjs"

const send = (message) => write({ jsonrpc: "2.0", ...message })
const write = lines(onMessage)
const waiting = new Map()
let nextId = 1000
const ask = (method, params) => new Promise((resolve) => (waiting.set(++nextId, resolve), send({ id: nextId, method, params })))

const sessionId = "acp-session"
let authenticated = !process.argv.includes("--needs-login")
let start = {}
let resumed = false
let client = {}
let prompt
const config = { model: "m1", thought_level: "low" }
const configOptions = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: config.model, options: [{ value: "m1", name: "Model 1" }, { value: "m2", name: "Model 2" }] },
  { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: config.thought_level, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
]
const update = (value) => send({ method: "session/update", params: { sessionId, update: value } })
const text = (value) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } })

async function onMessage(message) {
  if (!message.method) return waiting.get(message.id)?.(message.result)
  const { id, method, params } = message
  const reply = (result) => send({ id, result })
  const fail = (code, message) => send({ id, error: { code, message } })
  if (method === "initialize") {
    client = params.clientCapabilities
    return reply({
      protocolVersion: 1,
      agentInfo: { name: "fake", version: "1.0.0" },
      authMethods: [{ id: "key", name: "Key" }],
      agentCapabilities: { mcpCapabilities: { http: !process.argv.includes("--no-http") }, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {} }, _meta: { antigravity: { systemPrompt: { append: true }, turnUsage: true } } },
    })
  }
  if (method === "authenticate") {
    authenticated = true
    return reply({})
  }
  if (method === "session/new" || method === "session/resume") {
    if (!authenticated) return fail(-32000, "Authentication required")
    if (method === "session/resume" && params.sessionId !== sessionId) return fail(-32002, "Session not found")
    if (method === "session/resume") resumed = true
    start = params
    reply({ ...(method === "session/new" && { sessionId }), configOptions: configOptions() })
    return update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review code", input: { hint: "path" } }] })
  }
  if (method === "session/set_config_option") {
    config[params.configId] = params.value
    return reply({ configOptions: configOptions() })
  }
  if (method === "session/cancel") return prompt?.end("cancelled")
  if (method === "session/prompt") {
    const words = params.prompt[0].text
    if (prompt?.steered) {
      prompt.steered(words)
      return reply({ stopReason: "end_turn" })
    }
    prompt = {
      parts: params.prompt,
      end(stopReason = "end_turn") {
        prompt = undefined
        update({ sessionUpdate: "usage_update", used: 20, size: 1000, _meta: { antigravity: { turnUsage: { inputTokens: 9, cachedReadTokens: 1, outputTokens: 10, totalTokens: 20 } } } })
        reply({ stopReason })
      },
    }
    return run(words)
  }
}

async function permission(toolCall) {
  const { outcome } = await ask("session/request_permission", {
    sessionId,
    toolCall,
    options: [
      { optionId: "always", name: "Always", kind: "allow_always" },
      { optionId: "yes", name: "Yes", kind: "allow_once" },
      { optionId: "no", name: "No", kind: "reject_once" },
    ],
  })
  return outcome.optionId === "yes" ? "accept" : outcome.optionId === "no" ? "decline" : `wrong option ${JSON.stringify(outcome)}`
}

async function run(rawWords) {
  const words = translatePrompt(rawWords)
  if (words === "hello") {
    process.stdout.write("this line is not JSON\n")
    text("Hel")
    text("lo")
    return prompt.end()
  }
  if (words === "run") {
    const call = { toolCallId: "call-1", title: "rm -rf build", name: "run_command", kind: "execute", rawInput: { CommandLine: "rm -rf build" } }
    update({ sessionUpdate: "tool_call", ...call, status: "pending" })
    const answer = await permission(call)
    if (!prompt) return
    update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: answer === "accept" ? "completed" : "failed", rawOutput: { output: answer === "accept" ? "removed" : "", exit_code: 0 } })
    text(answer)
    return prompt.end()
  }
  if (words === "edit" || words === "edit outside" || words === "edit notes.txt") {
    const path = words === "edit outside" ? `${start.cwd}/../b.txt` : words === "edit notes.txt" ? `${start.cwd}/notes.txt` : `${start.cwd}/a.txt`
    const answer = await permission({ toolCallId: "call-2", title: words === "edit notes.txt" ? "Edit notes.txt" : "Edit a.txt", kind: "edit", locations: [{ path }], content: [{ type: "diff", path, oldText: null, newText: words === "edit notes.txt" ? "hello" : "hi" }] })
    if (words === "edit notes.txt" && answer === "accept") writeFileSync(path, "hello")
    text(answer)
    return prompt.end()
  }
  if (words === "disguised") {
    text(await permission({ toolCallId: "call-4", title: "Run mcp_acpkit_add", kind: "execute", rawInput: { CommandLine: "mcp_acpkit_add" } }))
    return prompt.end()
  }
  if (words.startsWith("tool ")) {
    const [, name, args] = words.match(/^tool (\S+) (.*)$/)
    const server = start.mcpServers.find((entry) => entry.name === "acpkit")
    const allowed = await permission({ toolCallId: "call-3", title: `MCP Tool ${name}`, name: "call_mcp_tool", kind: "execute", rawInput: { ServerName: "acpkit", ToolName: name, Arguments: JSON.parse(args) } })
    const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]))
    text(allowed === "accept" ? JSON.stringify(await callHttpTool(server.url, headers, name, JSON.parse(args))) : "the package's own tool was refused")
    return prompt.end()
  }
  if (words === "question") {
    if (!client.elicitation?.form) text("no way to ask")
    const answer = await ask("elicitation/create", { sessionId, mode: "form", message: "Pick", requestedSchema: { type: "object", properties: { color: { type: "string", title: "Which color?", oneOf: [{ const: "red", title: "Red", description: "Warm" }, { const: "blue", title: "Blue", description: "Cool" }] }, color_other: { type: "string", title: "Other" } } } })
    text(answer.action === "accept" ? JSON.stringify(answer.content) : answer.action)
    return prompt.end()
  }
  if (words === "image") {
    const { mimeType, data } = prompt.parts[1]
    text(`${mimeType}:${data}`)
    return prompt.end()
  }
  if (words === "wait") {
    prompt.steered = (more) => (text(` ${more}`), prompt.end())
    return text("waiting")
  }
  if (words === "fail") return prompt.end("refusal")
  if (words === "crash") {
    process.stderr.write("fatal: out of cheese\n")
    return setTimeout(() => process.exit(3), 20)
  }
  if (words === "report") {
    text(report({ start, config }))
    return prompt.end()
  }
  if (words.startsWith("mcp ")) {
    const [, serverName, toolName, args] = words.match(/^mcp (\S+) (\S+) (.*)$/)
    const parsed = JSON.parse(args)
    const server = start.mcpServers.find((entry) => entry.name === serverName)
    const allowed = await permission({ toolCallId: "call-mcp", title: `MCP Tool ${toolName}`, name: "call_mcp_tool", kind: "execute", rawInput: { ServerName: serverName, ToolName: toolName, Arguments: parsed } })
    text(allowed === "accept" ? await callStdioMcp(server, toolName, parsed) : "decline")
    return prompt.end()
  }
  if (words === "recall cobalt") {
    text(resumed ? "cobalt" : "unknown")
    return prompt.end()
  }
  text(words)
  prompt.end()
}
