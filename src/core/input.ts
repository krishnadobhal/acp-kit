import { readFile } from "node:fs/promises"
import { extname } from "node:path"
import type { Input } from "./driver.ts"
import { AgentError } from "./errors.ts"
import type { Prompt } from "../types.ts"

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
}

export async function prepareInput(prompt: Prompt): Promise<Input[]> {
  if (typeof prompt === "string") return [{ type: "text", text: prompt }]
  const parts: Input[] = []
  for (const part of prompt) {
    if (part.type === "text") {
      parts.push({ type: "text", text: part.text })
    } else if ("path" in part) {
      const mimeType = IMAGE_MIME[extname(part.path).toLowerCase()]
      if (!mimeType) {
        throw new AgentError("invalid_options", `Unsupported image type: ${part.path}`)
      }
      let data: Buffer
      try {
        data = await readFile(part.path)
      } catch (error) {
        throw new AgentError("invalid_options", `Could not read image: ${part.path}`, { cause: error })
      }
      parts.push({ type: "image", data: data.toString("base64"), mimeType })
    } else {
      parts.push({ type: "image", data: Buffer.from(part.data).toString("base64"), mimeType: part.mimeType })
    }
  }
  return parts
}
