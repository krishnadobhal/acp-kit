import type { Input } from "../../core/driver.ts"
import { textInput, type SkillEntry, type UserInput } from "./protocol.ts"
import type { RpcClient } from "./rpc.ts"

export function createSkills(rpc: RpcClient, cwd: string) {
  let skillsPromise: Promise<SkillEntry[]> | undefined

  const loadSkills = (): Promise<SkillEntry[]> => {
    if (!skillsPromise) {
      skillsPromise = rpc
        .call<{ data?: { skills?: SkillEntry[] }[] }>("skills/list", { cwds: [cwd] })
        .then((response) =>
          (response.data ?? []).flatMap((entry) => (entry.skills ?? []).filter((skill) => skill.enabled)),
        )
        .catch((error) => {
          skillsPromise = undefined
          throw error
        })
    }
    return skillsPromise
  }

  const buildInput = async (parts: Input[]): Promise<UserInput[]> => {
    const out: UserInput[] = []
    let skillPart: UserInput | undefined
    let checkedFirstText = false

    for (const part of parts) {
      if (part.type === "image") {
        out.push({ type: "image", url: `data:${part.mimeType};base64,${part.data}` })
        continue
      }
      let text = part.text
      if (!checkedFirstText) {
        checkedFirstText = true
        const match = /^\/([^\s]+)(?=\s|$)/.exec(text)
        if (match) {
          const skills = await loadSkills().catch(() => [] as SkillEntry[])
          const found = skills.find((skill) => skill.name === match[1])
          if (found) {
            text = `$${found.name}${text.slice(found.name.length + 1)}`
            skillPart = { type: "skill", name: found.name, path: found.path }
          }
        }
      }
      out.push(textInput(text))
    }

    if (skillPart) out.push(skillPart)
    return out
  }

  return { loadSkills, buildInput }
}
