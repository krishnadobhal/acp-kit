import { writeFileSync } from "node:fs"
import { callHttpTool, callStdioMcp, lines, report, translatePrompt } from "./lines.mjs"

const send = lines(onMessage)
const waiting = new Map()
let nextId = 1000
const ask = (method, params) => new Promise((resolve) => (waiting.set(++nextId, resolve), send({ id: nextId, method, params })))
const notify = (method, params) => send({ method, params })

const threadId = "codex-thread"
const slowSkills = process.argv.includes("--slow-skills")
const log = { starts: [], interrupts: [], steers: [] }
let start = {}
let resumed = false
let turnCount = 0
let total = 100
let active

async function onMessage(message) {
  if (!message.method) return waiting.get(message.id)?.(message.result ?? { error: message.error })
  const { id, method, params } = message
  const reply = (result) => send({ id, result })
  const fail = (code, text) => send({ id, error: { code, message: text } })
  const open = () => ((start = params), reply({ thread: { id: threadId }, model: params.model ?? "m1" }))
  if (method === "initialize") return reply({})
  if (method === "model/list") return reply({ data: [{ model: "m1", displayName: "Model 1", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }], nextCursor: null })
  if (method === "skills/list") {
    const answer = () => reply({ data: [{ cwd: params.cwds[0], errors: [], skills: [{ name: "review", description: "Review code", path: "/skills/review", enabled: true }, { name: "off", description: "Disabled", path: "/skills/off", enabled: false }] }] })
    return slowSkills ? setTimeout(answer, 150) : answer()
  }
  if (method === "thread/start") return params.model === "needs-login" ? fail(-32000, "Not logged in") : open()
  if (method === "thread/resume") return params.threadId === threadId ? ((resumed = true), open()) : fail(-32600, `no rollout found for thread id ${params.threadId}`)
  if (method === "turn/start") {
    const turnId = `turn-${++turnCount}`
    log.starts.push({ turnId, text: params.input[0].text })
    active = { turnId, text: params.input[0].text, params }
    reply({ turn: { id: turnId } })
    return run(active)
  }
  if (method === "turn/steer") {
    log.steers.push({ expectedTurnId: params.expectedTurnId, text: params.input[0].text })
    if (!active?.steered || !params.expectedTurnId || params.expectedTurnId !== active.turnId) return fail(-32600, "no active turn to steer")
    reply({ turnId: params.expectedTurnId })
    return active.steered(params.input[0].text)
  }
  if (method === "turn/interrupt") {
    log.interrupts.push({ turnId: params.turnId })
    reply({})
    return end("interrupted")
  }
}

const text = (delta, itemId = "message-1") => notify("item/agentMessage/delta", { threadId, turnId: active.turnId, itemId, delta })

function end(status = "completed", error = null) {
  const { turnId } = active
  active = undefined
  total += 10
  const count = (n) => ({ totalTokens: n * 2, inputTokens: n, cachedInputTokens: n / 10, cacheWriteInputTokens: 0, outputTokens: n, reasoningOutputTokens: 0 })
  notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total: count(total), last: count(10), modelContextWindow: 1000 } })
  notify("turn/completed", { threadId, turn: { id: turnId, status, error } })
}

async function run({ text: rawPrompt, turnId, params }) {
  const prompt = translatePrompt(rawPrompt)
  notify("item/agentMessage/delta", { threadId: "someone-else", turnId, itemId: "x", delta: "LEAK" })
  if (prompt === "hello") {
    text("Hel")
    text("lo")
    return end()
  }
  if (prompt === "run") {
    const item = { type: "commandExecution", id: "call-1", command: "rm -rf build", cwd: start.cwd, status: "inProgress" }
    notify("item/started", { threadId, turnId, item })
    const { decision } = await ask("item/commandExecution/requestApproval", { kind: "command", threadId, turnId, itemId: "call-1", command: "rm -rf build", cwd: start.cwd })
    if (!active) return
    notify("item/completed", { threadId, turnId, item: { ...item, status: decision === "accept" ? "completed" : "declined", aggregatedOutput: decision === "accept" ? "removed" : null } })
    text(decision, "message-2")
    return end()
  }
  if (prompt === "edit" || prompt === "edit outside" || prompt === "edit notes.txt") {
    const path = prompt === "edit outside" ? `${start.cwd}/../b.txt` : prompt === "edit notes.txt" ? `${start.cwd}/notes.txt` : `${start.cwd}/a.txt`
    notify("item/started", { threadId, turnId, item: { type: "fileChange", id: "call-2", changes: [{ path, kind: { type: "add" }, diff: "+hi" }], status: "inProgress" } })
    const { decision } = await ask("item/fileChange/requestApproval", { threadId, turnId, itemId: "call-2" })
    if (prompt === "edit notes.txt" && decision === "accept") writeFileSync(path, "hello")
    text(decision, "message-2")
    return end()
  }
  if (prompt.startsWith("tool ")) {
    const [, name, args] = prompt.match(/^tool (\S+) (.*)$/)
    const server = start.config.mcp_servers.acpkit
    text(JSON.stringify(await callHttpTool(server.url, server.http_headers, name, JSON.parse(args))))
    return end()
  }
  if (prompt === "question") {
    const { answers } = await ask("item/tool/requestUserInput", { threadId, turnId, itemId: "q", isBlocking: true, questions: [{ id: "color", header: "Color", question: "Which color?", isOther: true, isSecret: false, options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cool" }] }] })
    text(answers.color.answers[0])
    return end()
  }
  if (prompt === "async question") {
    text("asking")
    notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: "message-1", text: "asking", questions: [{ title: "Which color?", options: ["Red", "Blue"] }] } })
    return end()
  }
  if (prompt.startsWith("Which color?")) {
    text(`got ${prompt.split("\n")[1]}`, "message-3")
    return end()
  }
  if (prompt === "image") {
    const [, mimeType, data] = /^data:(.*);base64,(.*)$/.exec(params.input[1].url)
    text(`${mimeType}:${data}`)
    return end()
  }
  if (prompt === "wait") {
    active.steered = (more) => (text(` ${more}`), end())
    return text("waiting")
  }
  if (prompt === "fail") return end("failed", { message: "The model is overloaded" })
  if (prompt === "crash") {
    process.stderr.write("fatal: out of cheese\n")
    return setTimeout(() => process.exit(3), 20)
  }
  if (prompt === "report") {
    text(report({ start, turn: params }))
    return end()
  }
  if (prompt === "log") {
    text(JSON.stringify(log))
    return end()
  }
  if (prompt === "perm write+net") {
    const res = await ask("item/permissions/requestApproval", {
      threadId,
      turnId,
      itemId: "perm-1",
      environmentId: null,
      startedAtMs: 0,
      cwd: start.cwd,
      reason: "Need write and network",
      permissions: { fileSystem: { read: null, write: [`${start.cwd}/a.txt`] }, network: { enabled: true } },
    })
    text(JSON.stringify(res.permissions))
    return end()
  }
  if (prompt === "perm net") {
    const res = await ask("item/permissions/requestApproval", {
      threadId,
      turnId,
      itemId: "perm-2",
      environmentId: null,
      startedAtMs: 0,
      cwd: start.cwd,
      reason: "Need network",
      permissions: { fileSystem: null, network: { enabled: true } },
    })
    text(JSON.stringify(res.permissions))
    return end()
  }
  if (prompt === "edit unseen grant") {
    const { decision } = await ask("item/fileChange/requestApproval", { threadId, turnId, itemId: "fc-1", grantRoot: start.cwd })
    text(decision)
    return end()
  }
  if (prompt === "edit grant") {
    notify("item/started", { threadId, turnId, item: { type: "fileChange", id: "fc-2", changes: [{ path: `${start.cwd}/a.txt`, kind: { type: "add" }, diff: "+hi" }], status: "inProgress" } })
    const { decision } = await ask("item/fileChange/requestApproval", { threadId, turnId, itemId: "fc-2", grantRoot: start.cwd })
    text(decision)
    return end()
  }
  if (prompt === "$review wait") {
    active.steered = (more) => (text(` ${more}`), end())
    return text("waiting")
  }
  if (prompt.startsWith("mcp ")) {
    const [, serverName, toolName, args] = prompt.match(/^mcp (\S+) (\S+) (.*)$/)
    const server = start.config.mcp_servers[serverName]
    text(await callStdioMcp(server, toolName, JSON.parse(args)))
    return end()
  }
  if (prompt === "recall cobalt") {
    text(resumed ? "cobalt" : "unknown")
    return end()
  }
  text([prompt, ...params.input.slice(1).map((part) => `${part.type}:${part.name}`)].join(" + "))
  end()
}
