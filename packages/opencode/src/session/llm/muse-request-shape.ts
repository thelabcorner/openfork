import type { ModelMessage } from "ai"
import type { Provider } from "@/provider/provider"
import { isMuseModel } from "@/provider/transform"

type WireTool = { type?: string; name?: string }

const VALID_TOOL_NAME = /^[a-zA-Z0-9_.-]{1,64}$/
const validToolName = (name: string) => VALID_TOOL_NAME.test(name) && name.indexOf(".") === name.lastIndexOf(".")
const validCallID = (id: string) => id.length > 0 && id.length <= 64

/**
 * Payload-free diagnostics of the FINAL SDK request shape, after OpenFork's
 * provider-specific wire normalization. No prompts, tool arguments/results,
 * tool names, tool-call IDs, credentials, or response bodies are retained.
 *
 * These counts distinguish a malformed replay from an opaque hosted 400
 * without turning provider diagnostics into a transcript-exfiltration path.
 */
export function inspectMuseRequestShape(
  model: Pick<Provider.Model, "providerID" | "api">,
  messages: readonly ModelMessage[],
  tools: readonly WireTool[] | undefined,
  providerOptions: unknown,
) {
  if (!["opencode", "opencode-go"].includes(model.providerID) || !isMuseModel(model)) return undefined

  const names = tools?.filter((item) => item.type === "function").map((item) => item.name) ?? []
  const calls = new Map<string, number>()
  const outputs = new Map<string, number>()
  let reasoningParts = 0
  let emptyAssistantTurns = 0
  let emptyAssistantTextParts = 0
  let invalidToolCallIDs = 0
  let invalidHistoricalToolNames = 0
  let toolCalls = 0
  let toolOutputs = 0

  for (const msg of messages) {
    if (msg.role === "assistant" && typeof msg.content === "string" && msg.content.trim().length === 0) {
      emptyAssistantTurns++
    }
    if (!Array.isArray(msg.content)) continue
    if (msg.role === "assistant" && msg.content.length === 0) emptyAssistantTurns++
    for (const part of msg.content) {
      if (part.type === "reasoning") reasoningParts++
      if (part.type === "text" && msg.role === "assistant" && part.text.trim().length === 0) {
        emptyAssistantTextParts++
      }
      if (part.type !== "tool-call" && part.type !== "tool-result") continue
      const callID = typeof part.toolCallId === "string" ? part.toolCallId : ""
      const name = typeof part.toolName === "string" ? part.toolName : ""
      if (!validCallID(callID)) invalidToolCallIDs++
      if (!validToolName(name)) invalidHistoricalToolNames++
      const ids = part.type === "tool-call" ? calls : outputs
      ids.set(callID, (ids.get(callID) ?? 0) + 1)
      if (part.type === "tool-call") toolCalls++
      else toolOutputs++
    }
  }

  let unmatchedToolCalls = 0
  let orphanToolOutputs = 0
  for (const [id, count] of calls) unmatchedToolCalls += Math.max(0, count - (outputs.get(id) ?? 0))
  for (const [id, count] of outputs) orphanToolOutputs += Math.max(0, count - (calls.get(id) ?? 0))
  const options =
    providerOptions && typeof providerOptions === "object" && !Array.isArray(providerOptions)
      ? (providerOptions as Record<string, unknown>)
      : {}
  const openai =
    options.openai && typeof options.openai === "object" && !Array.isArray(options.openai)
      ? (options.openai as Record<string, unknown>)
      : {}

  return {
    messageCount: messages.length,
    toolDefinitions: names.length,
    invalidToolDefinitions: names.filter((name) => typeof name !== "string" || !validToolName(name)).length,
    toolCalls,
    toolOutputs,
    invalidToolCallIDs,
    invalidHistoricalToolNames,
    unmatchedToolCalls,
    orphanToolOutputs,
    reasoningParts,
    emptyAssistantTurns,
    emptyAssistantTextParts,
    reasoningEffort: typeof openai.reasoningEffort === "string" ? openai.reasoningEffort : "unset",
    stored: openai.store === true,
  }
}
