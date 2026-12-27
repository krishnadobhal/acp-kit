import { methods } from "@agentclientprotocol/sdk"
import type { ClientConnection, SessionConfigOption, SessionConfigSelectOption } from "@agentclientprotocol/sdk"
import { AgentError } from "../../core/errors.ts"
import type { Model } from "../../types.ts"
import type { RpcErrorHandler } from "./setup.ts"

function selectValues(option: SessionConfigOption): SessionConfigSelectOption[] {
  if (option.type !== "select") return []
  return option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry]))
}

export function createConfigOptions(
  initial: SessionConfigOption[],
  sessionId: string,
  connection: ClientConnection,
  handleRpcError: RpcErrorHandler,
) {
  let configOptions = initial

  function findOption(idOrCategory: string): SessionConfigOption | undefined {
    return configOptions.find((option) => option.id === idOrCategory || option.category === idOrCategory)
  }

  return {
    replace(options: SessionConfigOption[]) {
      configOptions = options
    },
    currentModel(): string | undefined {
      const option = findOption("model")
      return option?.type === "select" ? option.currentValue : undefined
    },
    models(): Model[] {
      const modelOption = findOption("model")
      if (!modelOption) return []
      const effortOption = findOption("thought_level")
      const efforts = effortOption ? selectValues(effortOption).map((entry) => entry.value) : []
      return selectValues(modelOption).map((entry) => ({ id: entry.value, name: entry.name, efforts }))
    },
    async choose(idOrCategory: string, value: string | boolean) {
      const option = findOption(idOrCategory)
      if (!option) {
        throw new AgentError("unsupported", `Antigravity does not offer config option "${idOrCategory}".`)
      }
      if (option.type === "select") {
        const values = selectValues(option)
        if (typeof value !== "string" || !values.some((entry) => entry.value === value)) {
          const offered = values.map((entry) => entry.value).join(", ")
          throw new AgentError("unsupported", `Unsupported ${idOrCategory} "${String(value)}". Offered: ${offered}`)
        }
        if (option.currentValue === value) return
        const response = await connection.agent
          .request(methods.agent.session.setConfigOption, { sessionId, configId: option.id, value })
          .catch((error) => handleRpcError(error, "turn_failed"))
        configOptions = response.configOptions
        return
      }
      if (typeof value !== "boolean") {
        throw new AgentError("unsupported", `Config option "${idOrCategory}" expects a boolean.`)
      }
      if (option.currentValue === value) return
      const response = await connection.agent
        .request(methods.agent.session.setConfigOption, { sessionId, configId: option.id, type: "boolean", value })
        .catch((error) => handleRpcError(error, "turn_failed"))
      configOptions = response.configOptions
    },
  }
}
