import type { CreateElicitationRequest, CreateElicitationResponse, ElicitationSchema } from "@agentclientprotocol/sdk"
import type { Context } from "../../core/driver.ts"
import { isRecord } from "../../core/records.ts"
import type { AntigravityNative } from "../../types.ts"

type Choice = { value: string; label: string; description?: string }

type QuestionSpec = {
  key: string
  question: string
  multiple: boolean
  choices: Choice[]
  hasOther: boolean
}

export type QuestionContext = {
  sessionId(): string | undefined
  hasActiveTurn(): boolean
  askQuestion: Context<AntigravityNative>["askQuestion"]
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined)

function parseEnumChoices(values: unknown): Choice[] | undefined {
  if (!Array.isArray(values)) return undefined
  const choices: Choice[] = []
  for (const item of values) {
    if (typeof item === "string") {
      choices.push({ value: item, label: item })
    } else if (isRecord(item) && typeof item.const === "string" && typeof item.title === "string") {
      choices.push({
        value: item.const,
        label: item.title,
        ...(typeof item.description === "string" && item.description ? { description: item.description } : {}),
      })
    } else {
      return undefined
    }
  }
  return choices
}

function parseQuestions(schema: ElicitationSchema, message: string): QuestionSpec[] | undefined {
  const properties = schema.properties ?? {}
  const keys = Object.keys(properties)
  const keySet = new Set(keys)
  const otherKeys = new Set<string>()
  for (const key of keys) {
    if (key.endsWith("_other") && keySet.has(key.slice(0, -"_other".length))) {
      if (properties[key]?.type !== "string") return undefined
      otherKeys.add(key)
    }
  }

  const questions: QuestionSpec[] = []
  for (const key of keys) {
    if (otherKeys.has(key)) continue
    const prop = properties[key]
    if (!isRecord(prop)) return undefined
    const hasOther = otherKeys.has(`${key}_other`)
    const question = str(prop.title) ?? str(message) ?? key

    if (prop.type === "string") {
      const choices = prop.oneOf != null ? parseEnumChoices(prop.oneOf) : prop.enum != null ? parseEnumChoices(prop.enum) : []
      if (!choices) return undefined
      questions.push({ key, question, multiple: false, choices, hasOther })
      continue
    }

    if (prop.type === "array" && isRecord(prop.items)) {
      const choices = prop.items.anyOf != null ? parseEnumChoices(prop.items.anyOf) : prop.items.enum != null ? parseEnumChoices(prop.items.enum) : undefined
      if (!choices) return undefined
      questions.push({ key, question, multiple: true, choices, hasOther })
      continue
    }

    return undefined
  }
  return questions
}

export async function handleElicitation(params: CreateElicitationRequest, ctx: QuestionContext): Promise<CreateElicitationResponse> {
  if (
    !ctx.hasActiveTurn() ||
    params.mode !== "form" ||
    !("sessionId" in params) ||
    params.sessionId !== ctx.sessionId() ||
    !("requestedSchema" in params) ||
    !isRecord(params.requestedSchema)
  ) {
    return { action: "decline" }
  }
  const questions = parseQuestions(params.requestedSchema as ElicitationSchema, params.message)
  if (!questions) return { action: "decline" }

  const content: Record<string, string | string[]> = {}
  for (const item of questions) {
    const options = item.choices.map(({ label, description }) => (description !== undefined ? { label, description } : { label }))
    const answer = await ctx.askQuestion({ question: item.question, options, multiple: item.multiple })
    if (answer === null) return { action: "decline" }

    if (!item.multiple) {
      const text = answer[0] ?? ""
      const matched = item.choices.find((choice) => choice.label === text)
      if (matched) content[item.key] = matched.value
      else if (item.hasOther) content[`${item.key}_other`] = text
      else content[item.key] = text
    } else {
      const selected: string[] = []
      const other: string[] = []
      for (const text of answer) {
        const matched = item.choices.find((choice) => choice.label === text)
        if (matched) selected.push(matched.value)
        else if (item.hasOther) other.push(text)
        else selected.push(text)
      }
      if (selected.length > 0 || !item.hasOther) content[item.key] = selected
      if (other.length > 0) content[`${item.key}_other`] = other.join(", ")
    }
  }

  return { action: "accept", content }
}
