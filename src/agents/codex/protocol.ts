export type TokenCounts = {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}

export type FileUpdateChange = {
  path: string
  kind: { type: "add" } | { type: "delete" } | { type: "update"; move_path?: string | null }
}

export type AsyncQuestion = {
  title: string
  options: string[] | null
}

export type ThreadItem = {
  type: string
  id: string
  command?: string
  cwd?: string
  status?: string
  aggregatedOutput?: string | null
  changes?: FileUpdateChange[]
  server?: string
  tool?: string
  arguments?: unknown
  result?: { content?: unknown[]; structuredContent?: unknown } | null
  error?: { message?: string } | null
  query?: string
  questions?: AsyncQuestion[] | null
}

export type SkillEntry = {
  name: string
  description: string
  path: string
  enabled: boolean
}

export type UserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "image"; url: string }
  | { type: "skill"; name: string; path: string }

export type ModelListPage = {
  data?: {
    model: string
    displayName: string
    hidden?: boolean
    supportedReasoningEfforts?: { reasoningEffort: string }[]
  }[]
  nextCursor?: string | null
}

export type ThreadResponse = {
  thread: { id: string }
  model?: string
}

export const textInput = (text: string): UserInput => ({ type: "text", text, text_elements: [] })
