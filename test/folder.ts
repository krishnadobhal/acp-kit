import { mkdtempSync, realpathSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after } from "node:test"

const folders: string[] = []

after(() => Promise.all(folders.map((path) => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))))

export function folder(): string {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), "acp-kit-")))
  folders.push(path)
  return path
}
