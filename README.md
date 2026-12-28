# acp-kit

Switch between Claude Code, Codex and Antigravity by changing one line.

```ts
import { start } from "@krishnadobhal/acp-kit"

const session = await start({
  agent: "codex", // or "claude", "antigravity"
  cwd: "./my-app",
  onQuestion: "decline",
})

const { text } = await session.send("Summarize this project.").result
console.log(text)
await session.close()
```

You write your tools, permission rules and event handling once:

- **Your own tools:** plain JavaScript functions with Zod schemas, run in your Node process.
- **One event stream:** the same events whichever agent is running.
- **One permission callback:** approve or deny what the agent asks to do.
- **Sessions:** resume, steer a running turn or cancel it.
- **Usage and cost:** token counts for all three. Claude reports cost; Codex and Antigravity costs are estimates you opt into.

Requires Node 22 or newer (ESM only), plus the CLI for each agent you use.

## When to use the official SDKs instead

If you only need one agent, use its own SDK. You get new features sooner and have one less layer to debug. acp-kit is for when you need more than one, or want to let your users choose.

## Install

[View `@krishnadobhal/acp-kit` on npm](https://www.npmjs.com/package/@krishnadobhal/acp-kit)

```sh
npm install @krishnadobhal/acp-kit zod
```

Install the CLI for each agent you want to run:

- **Claude Code**: `npm install -g @anthropic-ai/claude-code` (version 2.1.326 or newer) and install the optional peer dependency:
  ```sh
  npm install @anthropic-ai/claude-agent-sdk
  ```
- **Codex**: `npm install -g @openai/codex`
- **Antigravity**: install `agy` from https://antigravity.google

Sign in to each CLI before starting sessions, or pass API keys through `env`.

## Quick start

```ts
import { start } from "@krishnadobhal/acp-kit"

const session = await start({
  agent: "codex",
  cwd: "./my-app",
  onQuestion: "decline",
})

try {
  const turn = session.send("List the files in this folder.")
  for await (const event of turn) {
    if (event.type === "text") process.stdout.write(event.text)
  }
  const result = await turn.result
  console.log("\nStop reason:", result.stopReason)
} finally {
  await session.close()
}
```

With TypeScript, or on Node 24 and newer, `await using session = await start(...)` closes the session for you.

The `examples/` folder in the repository has a small program for most of the features below. It is not part of the npm package.

## Tools and `needsApproval`

Define JavaScript tools with `tool()` and Zod object schemas. They run inside your Node process. The `run` handler can return a value or a promise. `acp-kit` awaits the result before sending it to the agent.

```ts
import { createKit, tool } from "@krishnadobhal/acp-kit"
import { z } from "zod"

const weather = tool({
  name: "get_weather",
  description: "Current weather for a city",
  input: z.object({ city: z.string() }),
  run: async ({ city }) => `Sunny in ${city}`,
})

const deploy = tool({
  name: "deploy",
  description: "Deploy a build",
  input: z.object({ env: z.enum(["staging", "production"]) }),
  needsApproval: true,
  run: ({ env }) => ({ deployed: env }),
})

const kit = createKit({
  tools: [weather, deploy],
  onPermission: (request) => (request.input?.env === "staging" ? "allow" : { decision: "deny", reason: "staging only" }),
  onQuestion: "decline",
})

const session = await kit.start({ agent: "codex" })
await session.close()
```

Tool names must match `/^[A-Za-z0-9_-]{1,64}$/` and be unique. Tools run without asking unless `needsApproval: true`. If a tool throws, the error message is sent back to the agent as a tool error.

## MCP servers

Pass stdio or HTTP MCP servers through `mcpServers`. The server name `"acpkit"` is reserved for your JS tools.

```ts
import { start } from "@krishnadobhal/acp-kit"

const session = await start({
  agent: "claude",
  onQuestion: "decline",
  mcpServers: {
    docs: { url: "https://docs.example/mcp", headers: { Authorization: "Bearer token" } },
    local: { command: "node", args: ["./mcp-server.js"], env: { NODE_ENV: "production" } },
  },
})
await session.close()
```

## Flags, `env`, `path`, `model`, `effort`, `systemPrompt` and `native`

- `path`: executable path or name on `PATH`.
- `flags`: extra CLI arguments for the agent. For Claude, use the long form (`--flag`, `--flag value` or `--flag=value`), each flag once.
- `env`: added to `process.env`; set a key to `undefined` to remove it.
- `model` and `effort`: default model and reasoning effort. You can override both per turn in `session.send(prompt, { model, effort })`, and the new values stay active for later turns. Inspect `session.models` to see available model IDs and supported effort values.
- `systemPrompt`: appended to the agent's own system prompt.
- `native`: agent-specific options (`ClaudeNative`, `CodexNative`, `AntigravityNative`).

```ts
import { createKit } from "@krishnadobhal/acp-kit"

const kit = createKit({
  onQuestion: "decline",
  systemPrompt: "Be concise.",
  env: { DEBUG: undefined },
  agents: {
    claude: { model: "sonnet", effort: "high", flags: ["--verbose"] },
    codex: {
      effort: "high",
      native: { config: { web_search: "live" }, thread: { serviceName: "my-app" } },
    },
    antigravity: {
      native: { authMethod: "gemini-api-key", configOptions: { thought_level: "high" } },
    },
  },
})

const session = await kit.start({ agent: "codex", cwd: "./my-app" })
await session.close()
```

## Settings order

With `createKit()`, settings combine in this order, and later values win:

1. Shared kit settings (`createKit({ ... })`)
2. Per-agent settings (`createKit({ agents: { codex: { ... } } })`)
3. Per-session settings (`kit.start({ ... })`)

`flags` and `tools` are concatenated in that order. `env`, `mcpServers`, `prices`, and `native` are shallow-merged in that order.

## Access levels and permissions

Set `access` to control what the agent can do:

- `"read-only"`: no edits and no commands. Supported on Claude and Codex; throws `unsupported` on Antigravity.
- `"ask"` (default): requests from the agent go to `onPermission`.
- `"auto-edit"`: file edits inside `cwd` are allowed automatically; everything else goes to `onPermission`.
- `"full"`: everything is allowed without asking and without sandboxing.

If `onPermission` is omitted, every request the agent asks about is denied.

```ts
import { start, type PermissionAnswer } from "@krishnadobhal/acp-kit"

const session = await start({
  agent: "codex",
  access: "ask",
  onQuestion: "decline",
  onPermission: async (request, { signal }): Promise<PermissionAnswer> => {
    if (signal.aborted) return "deny"
    if (request.kind === "read") return "allow"
    return { decision: "deny", reason: "Read-only policy" }
  },
})
await session.close()
```

When a permission is denied (or `onPermission` throws), the turn stream emits a `permission_denied` event with the `request` and `reason`.

## Questions

`onQuestion` is required in `start()` and `createKit()`. Pass a callback to answer agent questions, or `"decline"` to tell the agent nobody can answer.

```ts
import { start } from "@krishnadobhal/acp-kit"

const session = await start({
  agent: "claude",
  onQuestion: async (question, { signal }) => {
    if (signal.aborted) return null
    return question.options[0]?.label ?? null
  },
})
await session.close()
```

Return an option label, an array of labels (when `question.multiple` is `true`), free text, or `null` to decline.

## Images

Send images from disk (`path`) or memory (`data` + `mimeType`) alongside text parts. Supported file extensions: `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`.

```ts
import { readFileSync } from "node:fs"
import { start } from "@krishnadobhal/acp-kit"

const session = await start({ agent: "codex", onQuestion: "decline" })
await session.send([
  { type: "text", text: "Compare these two images." },
  { type: "image", path: "./before.png" },
  { type: "image", data: readFileSync("./after.png"), mimeType: "image/png" },
]).result
await session.close()
```

## Steering and cancel

Only one turn runs at a time per session; calling `send()` while a turn is active throws `AgentError("busy")`.

- `session.steer(text)` sends an extra message into the running turn. Rejects with `AgentError("not_running")` if no turn is active or the agent refuses steering.
- `session.cancel()` stops the running turn; `turn.result` resolves with `stopReason: "cancelled"`. You can also pass an `AbortSignal` to `session.send(prompt, { signal })` or `start({ signal })`.

```ts
import { start } from "@krishnadobhal/acp-kit"

const session = await start({ agent: "codex", onQuestion: "decline" })
const turn = session.send("Write a long explanation of TCP.")

for await (const event of turn) {
  if (event.type === "text") {
    await session.steer("Keep it to two sentences.")
    break
  }
}

await session.cancel()
const result = await turn.result
console.log(result.stopReason)
await session.close()
```

## Commands and skills

Call `session.commands()` to list available slash commands or skills, then send `"/<name>"` as your prompt.

```ts
import { start } from "@krishnadobhal/acp-kit"

const session = await start({ agent: "codex", onQuestion: "decline" })
const commands = await session.commands()
console.log(commands.map((c) => c.name))
await session.send("/review src").result
await session.close()
```

## Token usage and cost

Each `TurnResult` includes `usage` (`inputTokens`, `cachedInputTokens`, `outputTokens`, where `inputTokens` includes `cachedInputTokens`) when reported by the agent.

- Claude reports its own session cost (`source: "reported"`).
- Codex and Antigravity can estimate session cost (`source: "estimated"`) from token usage when you set `estimateCost: true` (downloads public prices from models.dev) or pass `prices` directly. `prices` overrides downloaded prices.
- Estimated cost starts at zero after a resume. If a model has no known price, `cost` is `undefined`.

```ts
import { start } from "@krishnadobhal/acp-kit"

const session = await start({
  agent: "codex",
  onQuestion: "decline",
  estimateCost: true,
  prices: { "gpt-5": { input: 1.25, cachedInput: 0.125, output: 10 } },
})
const { usage, cost } = await session.send("Hello").result
console.log(usage, cost)
await session.close()
```

## Resume

Save `session.id` and pass it back as `resume` in a later `start()` call. Pass your `tools` again if the resumed session should keep them.

```ts
import { start } from "@krishnadobhal/acp-kit"

const first = await start({ agent: "claude", cwd: "./my-app", onQuestion: "decline" })
const id = first.id
await first.send("Remember: blue.").result
await first.close()

const second = await start({ agent: "claude", cwd: "./my-app", resume: id, onQuestion: "decline" })
const reply = await second.send("What color did I ask you to remember?").result
console.log(reply.text)
await second.close()
```

## `listAgents`

Check which agent CLIs (and the Claude SDK) are installed without starting a session.

```ts
import { listAgents } from "@krishnadobhal/acp-kit"

for (const entry of await listAgents()) {
  console.log(entry.agent, entry.installed, entry.version ?? entry.problem)
}
```

`kit.listAgents()` uses the `path` and `env` configured on that kit.

## Errors

All package errors are instances of `AgentError` with a `code: AgentErrorCode`:

| Code | Meaning |
|---|---|
| `not_installed` | Agent executable or `@anthropic-ai/claude-agent-sdk` is missing. |
| `auth_required` | Agent is not signed in or API credentials were rejected. |
| `session_not_found` | Resumed session ID does not exist. |
| `unsupported` | Feature or option is not supported by the chosen agent. |
| `invalid_options` | Invalid `cwd`, flags, tool names, image path, or required options. |
| `busy` | `send()` was called while another turn is already running. |
| `not_running` | `steer()` was called when no turn is running or steering was refused. |
| `turn_failed` | The agent reported a failed turn (session remains open). |
| `exited` | The agent process exited unexpectedly or did not stop after cancel. |
| `timeout` | Starting the agent exceeded `startTimeoutMs` (default 60 seconds). |
| `closed` | Method called on a closed session, or active turn aborted by `close()`. |

```ts
import { AgentError, start } from "@krishnadobhal/acp-kit"

try {
  await start({ agent: "codex", resume: "missing-id", onQuestion: "decline" })
} catch (error) {
  if (error instanceof AgentError) console.error(error.code, error.message)
}
```

## Support by agent

| Feature | Claude | Codex | Antigravity |
|---|---|---|---|
| JS tools | In-process | Local HTTP MCP server | Local HTTP MCP server |
| MCP servers, flags, env | Yes | Yes | Yes |
| Model, effort, system prompt | Yes | Yes | Yes |
| `access: "read-only"` | Yes | Yes | Error (`unsupported`) |
| `projectSettings: false` | Yes | Yes | Error (`unsupported`) |
| Resume, cancel, steering | Yes | Yes | Yes |
| Images | Yes | Yes | Yes |
| Questions | Yes | Yes | Yes (ACP forms) |
| Commands / skills | Commands | Skills | Commands |
| Token usage | Yes | Yes | Yes |
| Cost | Reported | Estimated | Estimated |

## Safety notes

- **Untrusted folders**: By default, agents load project settings, hooks and MCP servers from `cwd`, which can run arbitrary commands. Set `projectSettings: false` when pointing at folders you do not trust. Antigravity throws `unsupported` for `projectSettings: false`.
- **Permissions**: `onPermission` only sees actions that the agent itself asks permission for. If you omit `onPermission`, all such requests are denied. The user's own agent settings count too: with the "Auto" permission preset, Antigravity edits files without asking, even with `access: "ask"`.
- **Custom tools**: Your own JS tools run without asking unless you set `needsApproval: true`.
- **Estimated cost**: Cost with `source: "estimated"` is calculated from public API list prices and is not a bill.
- **Provider terms**: Check each provider's terms before shipping a product built on personal subscription logins, or pass API keys through `env`.

## License

MIT
