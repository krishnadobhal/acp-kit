import assert from "node:assert/strict"
import { join } from "node:path"
import { describe, test } from "node:test"
import { createKit, type PermissionRequest, type Session, type StartOptions } from "../../src/index.ts"
import { folder } from "../folder.ts"

const kit = createKit({
  onQuestion: "decline",
  startTimeoutMs: 20_000,
  agents: { codex: { path: join(import.meta.dirname, "..", "fakes", "codex.mjs") } },
})

async function using<T>(options: Partial<StartOptions<"codex">>, work: (session: Session) => Promise<T>): Promise<T> {
  const session = await kit.start({ agent: "codex", cwd: folder(), ...options })
  try {
    return await work(session)
  } finally {
    await session.close()
  }
}

describe("codex edge cases", () => {
  test("item/permissions/requestApproval asks under auto-edit and uses fetch only for network-only", async () => {
    const asked: PermissionRequest[] = []
    await using(
      {
        access: "auto-edit",
        onPermission: (request) => {
          asked.push(request)
          return "deny"
        },
      },
      async (session) => {
        const writeNet = await session.send("perm write+net").result
        assert.equal(writeNet.text, "{}")
        assert.equal(asked.length, 1)
        assert.equal(asked[0]!.kind, "other")
        assert.equal(asked[0]!.paths?.length, 1)

        const netOnly = await session.send("perm net").result
        assert.equal(netOnly.text, "{}")
        assert.equal(asked.length, 2)
        assert.equal(asked[1]!.kind, "fetch")
      },
    )
  })

  test("item/fileChange/requestApproval asks under auto-edit when unseen or with grantRoot", async () => {
    const asked: PermissionRequest[] = []
    await using(
      {
        access: "auto-edit",
        onPermission: (request) => {
          asked.push(request)
          return "deny"
        },
      },
      async (session) => {
        assert.equal((await session.send("edit unseen grant").result).text, "decline")
        assert.equal(asked.length, 1)
        assert.equal(asked[0]!.paths, undefined)

        assert.equal((await session.send("edit grant").result).text, "decline")
        assert.equal(asked.length, 2)
      },
    )
  })

  test("cancel during slow skills/list resolves cancelled without starting or interrupting a turn", async () => {
    await using({ flags: ["--slow-skills"] }, async (session) => {
      const turn = session.send("/review src")
      await new Promise((resolve) => setTimeout(resolve, 20))
      await session.cancel()
      assert.equal((await turn.result).stopReason, "cancelled")

      const log = JSON.parse((await session.send("log").result).text)
      assert.deepEqual(log.starts.map((entry: { text: string }) => entry.text), ["log"])
      assert.deepEqual(log.interrupts, [])
    })
  })

  test("steer during slow skills/list waits for the real turn id", async () => {
    await using({ flags: ["--slow-skills"] }, async (session) => {
      const turn = session.send("/review wait")
      await new Promise((resolve) => setTimeout(resolve, 20))
      await session.steer("faster")
      const result = await turn.result
      assert.equal(result.stopReason, "completed")
      assert.equal(result.text, "waiting faster")

      const log = JSON.parse((await session.send("log").result).text)
      assert.equal(log.steers.length, 1)
      assert.ok(log.steers[0].expectedTurnId)
    })
  })
})
