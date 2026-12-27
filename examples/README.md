# Examples

Each file in this folder is a standalone TypeScript script that runs directly on Node 22+ and uses the public `acp-kit` API.

## Running the examples

In this repository, build the package first so Node can resolve `"@krishnadobhal/acp-kit"` from `dist/`:

```sh
pnpm build
```

Then run any example and optionally pass the agent name (`claude`, `codex`, or `antigravity`). If omitted, `claude` is used by default:

```sh
node examples/quick-start.ts
node examples/quick-start.ts codex
node examples/quick-start.ts antigravity
```

> Note: Running these examples starts the real agent CLI installed on your machine and uses your own account quota or API billing.

## What each file shows

| Example | Shows | Temp folder |
|---|---|---|
| `quick-start.ts` | Start a session, stream text events, and read `turn.result`. | No |
| `tools.ts` | Register local JavaScript tools with Zod schemas, including `needsApproval` routed through `onPermission`. | No |
| `permissions.ts` | Use `onPermission` to allow file edits, deny shell commands, and inspect `permission_denied` events. | Yes (cleaned up) |
| `questions.ts` | Answer agent questions via `onQuestion` from the terminal, or pick the first option when stdin is not a TTY. | No |
| `images.ts` | Send a local PNG image (`examples/assets/red-circle.png`) alongside a text prompt. | No |
| `mcp-and-flags.ts` | Configure a local stdio MCP server (`examples/assets/mcp-server.mjs`), `env`, `effort`, `flags`, and per-agent settings with `createKit`. | No |
| `steer-and-cancel.ts` | Steer an active turn with `session.steer()` and interrupt another turn with `session.cancel()`. | No |
| `resume.ts` | Close a session and resume it later by `session.id`. | Yes (cleaned up) |
| `usage-and-cost.ts` | Read token usage and reported or estimated session cost (`estimateCost: true`). | No |
| `list-agents.ts` | Check which agent CLIs (and the Claude SDK) are installed with `listAgents()`. | No |
