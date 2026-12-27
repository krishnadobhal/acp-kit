import { writeFileSync } from "node:fs"
import { callStdioMcp, lines, report, translatePrompt } from "./lines.mjs"

const argv = process.argv.slice(2)
const flag = (name) => {
  const index = argv.findIndex((arg) => arg === name || arg.startsWith(`${name}=`))
  if (index !== -1) return argv[index].includes("=") ? argv[index].slice(name.length + 1) : argv[index + 1]
}
const hasLifecycle = !argv.includes("--no-lifecycle")
const send = lines(onMessage)
const waiting = new Map()
let nextId = 1
const ask = (request) => new Promise((resolve) => (waiting.set(`fake-${++nextId}`, resolve), send({ type: "control_request", request_id: `fake-${nextId}`, request })))

const session_id = flag("--resume") ?? flag("--session-id") ?? "claude-session"
const resumed = Boolean(flag("--resume"))
const common = () => ({ session_id, uuid: crypto.randomUUID() })
const lifecycle = (command_uuid, state) => hasLifecycle && send({ type: "command_lifecycle", command_uuid, state, ...common() })
const commands = [{ name: "review", description: "Review code", argumentHint: "path" }]
const models = [{ value: "m1", displayName: "Model 1", description: "", supportsEffort: true, supportedEffortLevels: ["low", "high"] }]
const queued = []
let initialize
let settings = {}
let cost = 0
let turn

if (session_id === "missing") {
  process.stderr.write("No conversation found with session ID: missing\n")
  process.exit(1)
}

function startTurn(entry) {
  turn = { uuid: entry.uuid, parts: entry.parts }
  lifecycle(entry.uuid, "started")
  void run(entry.parts[0].text)
}

function startNext() {
  if (turn || queued.length === 0) return
  const next = queued.shift()
  setImmediate(() => startTurn(next))
}

async function onMessage(message) {
  if (message.type === "control_response") return waiting.get(message.response.request_id)?.(message.response.response ?? message.response)
  if (message.type === "control_request") {
    const { request_id, request } = message
    if (request.subtype === "initialize") initialize = request
    if (request.subtype === "set_model") settings.model = request.model
    if (request.subtype === "apply_flag_settings") settings = { ...settings, ...request.settings }
    const response =
      request.subtype === "initialize"
        ? { commands, agents: [], output_style: "default", available_output_styles: [], account: {}, models, mcp_servers_applied: true }
        : request.subtype === "interrupt" && hasLifecycle
          ? { still_queued: queued.map((entry) => entry.uuid) }
          : {}
    send({ type: "control_response", response: { subtype: "success", request_id, response } })
    if (request.subtype === "interrupt" && turn) {
      end({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", errors: ["interrupted"] }, { cancelled: true })
    }
    return
  }
  if (message.type !== "user") return
  const content = message.message.content
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : content
  if (turn) {
    queued.push({ uuid: message.uuid, parts })
    lifecycle(message.uuid, "queued")
    if (turn.onSteer) turn.onSteer()
    return
  }
  startTurn({ uuid: message.uuid, parts })
}

let messageCount = 0
function text(...parts) {
  const id = `msg-${++messageCount}`
  const event = (event) => send({ type: "stream_event", event, parent_tool_use_id: null, ...common() })
  event({ type: "message_start", message: { id } })
  for (const part of parts) event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } })
  send({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text: parts.join("") }] }, parent_tool_use_id: null, ...common() })
}

function end(extra = {}, { cancelled = false, folded } = {}) {
  if (!turn) return
  const { uuid } = turn
  turn = undefined
  cost += 0.5
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    total_cost_usd: cost,
    usage: { input_tokens: 9, cache_read_input_tokens: 1, cache_creation_input_tokens: 0, output_tokens: 10 },
    ...(!cancelled
      ? hasLifecycle
        ? { user_message_uuid: uuid, user_message_uuids: [uuid], queued_turn_count: 0 }
        : { user_message_uuid: uuid }
      : {}),
    ...common(),
    ...extra,
  })
  lifecycle(uuid, cancelled ? "cancelled" : "completed")
  if (folded) lifecycle(folded, "completed")
  startNext()
}

async function useTool(id, name, input) {
  send({ type: "assistant", message: { id: `msg-${++messageCount}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null, ...common() })
  const answer = await ask({ subtype: "can_use_tool", tool_name: name, input, tool_use_id: id })
  if (!turn) return answer
  const allowed = answer.behavior === "allow"
  send({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: !allowed, content: allowed ? "removed" : answer.message }] }, parent_tool_use_id: null, ...common() })
  return answer
}

const verdict = ({ behavior }) => text(behavior === "allow" ? "accept" : "decline")

async function run(rawWords) {
  const words = translatePrompt(rawWords)
  send({ type: "system", subtype: "init", ...common(), model: "m1", tools: [], mcp_servers: [], permissionMode: "default" })
  if (words === "hello") {
    send({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "LEAK" } }, parent_tool_use_id: "sub", ...common() })
    text("Hel", "lo")
    return end()
  }
  if (words === "run") {
    const answer = await useTool("call-1", "Bash", { command: "rm -rf build" })
    if (!turn) return
    verdict(answer)
    return end()
  }
  if (words === "edit" || words === "edit outside" || words === "edit notes.txt") {
    const filePath = words === "edit outside" ? `${process.cwd()}/../b.txt` : words === "edit notes.txt" ? `${process.cwd()}/notes.txt` : `${process.cwd()}/a.txt`
    const answer = await useTool("call-2", "Write", { file_path: filePath, content: words === "edit notes.txt" ? "hello" : "hi" })
    if (words === "edit notes.txt" && answer.behavior === "allow") writeFileSync(filePath, "hello")
    verdict(answer)
    return end()
  }
  if (words.startsWith("tool ")) {
    const [, name, args] = words.match(/^tool (\S+) (.*)$/)
    const parsed = JSON.parse(args)
    const answer = await ask({ subtype: "can_use_tool", tool_name: `mcp__acpkit__${name}`, input: parsed, tool_use_id: "call-tool" })
    if (!turn) return
    if (answer.behavior !== "allow") {
      text(JSON.stringify({ denied: answer.message }))
      return end()
    }
    const rpc = async (body) => (await ask({ subtype: "mcp_message", server_name: "acpkit", message: { jsonrpc: "2.0", ...body } })).mcp_response
    await rpc({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } } })
    const list = await rpc({ id: 2, method: "tools/list", params: {} })
    const called = await rpc({ id: 3, method: "tools/call", params: { name, arguments: parsed } })
    text(JSON.stringify({ tools: list.result.tools, result: called.result }))
    return end()
  }
  if (words === "question") {
    const answer = await useTool("call-5", "AskUserQuestion", { questions: [{ question: "Which color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cool" }] }] })
    text(answer.behavior === "allow" ? answer.updatedInput.answers["Which color?"] : answer.message)
    return end()
  }
  if (words === "image") {
    const { source } = turn.parts[1]
    text(`${source.media_type}:${source.data}`)
    return end()
  }
  if (words === "wait") {
    turn.onSteer = () => end()
    return text("waiting")
  }
  if (words === "wait-fold") {
    turn.onSteer = () => {
      const folded = queued.shift()
      text(folded.parts[0].text)
      end({}, { folded: folded.uuid })
    }
    return text("waiting")
  }
  if (words === "wait-hold") {
    return text("waiting")
  }
  if (words === "fail") return end({ is_error: true, result: "The model is overloaded" })
  if (words === "crash") {
    process.stderr.write("fatal: out of cheese\n")
    return setTimeout(() => process.exit(3), 20)
  }
  if (words === "report") {
    text(report({ initialize, settings, model: flag("--model"), effort: flag("--effort") }))
    return end()
  }
  if (words.startsWith("mcp ")) {
    const [, serverName, toolName, args] = words.match(/^mcp (\S+) (\S+) (.*)$/)
    const parsed = JSON.parse(args)
    const answer = await useTool("call-mcp", `mcp__${serverName}__${toolName}`, parsed)
    if (!turn) return
    if (answer.behavior !== "allow") {
      text("decline")
      return end()
    }
    const servers = initialize?.mcpServers ?? (flag("--mcp-config") ? JSON.parse(flag("--mcp-config")).mcpServers : undefined)
    text(await callStdioMcp(servers[serverName], toolName, parsed))
    return end()
  }
  if (words === "recall cobalt") {
    text(resumed ? "cobalt" : "unknown")
    return end()
  }
  text(words)
  end()
}
