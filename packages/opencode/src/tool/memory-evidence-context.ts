import { SessionTurnProvenance } from "@opencode-ai/core/v1/session-turn-provenance"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import type { ExchangeMemory } from "@/exchange/memory"
import type { Context as ToolContext } from "./tool"

type Evidence = NonNullable<ExchangeMemory.Input["evidence"]>[number]
type Invocation = Pick<ToolContext, "sessionID" | "messageID" | "messages" | "retention">
type ToolCandidate = { session_id: string; message_id: string; part_id: string; tool: string; output: string }

const MAX_REFS_IN_ERROR = 6

/**
 * Resolve only identities that are already present in the trusted native Session
 * context. Never infer a Session for OXP/OFXP or a host/direct tool invocation.
 * The database-backed MemoryEvidence.verify is still the authoritative admission
 * boundary: a context hit is a locator, not proof of persistence or entailment.
 */
export function resolveCurrentEvidence(
  evidence: readonly Evidence[] | undefined,
  ctx: Invocation,
): Evidence[] | undefined {
  if (!evidence || ctx.retention === "none") return evidence?.slice()
  const sessionID = String(ctx.sessionID)
  const messages = ctx.messages.filter((message) => String(message.info.sessionID) === sessionID)
  const latestUserIndex = messages.findLastIndex((message) => message.info.role === "user")
  const currentTurn = messages.slice(latestUserIndex + 1)

  const isHuman = (message: SessionV1.WithParts) => {
    const provenance = SessionTurnProvenance.resolveInfo(message.info)
    return message.info.role === "user" && provenance?.confidence === "explicit" &&
      provenance.owner === "user" && SessionTurnProvenance.isSemanticUserInfo(message.info)
  }
  const userTextMatches = (message: SessionV1.WithParts, excerpt: string) =>
    message.parts.some((part) => part.type === "text" && part.synthetic !== true && part.text.includes(excerpt))

  const candidates = (source: Evidence): ToolCandidate[] => {
    // A quoted output can identify an older result. Without an excerpt, only
    // completed tool calls in the current conversational turn are eligible.
    const eligible = source.excerpt?.trim() ? messages : currentTurn
    return eligible.flatMap((message) => message.info.role !== "assistant" ? [] :
      message.parts.flatMap((part) => {
        if (part.type !== "tool" || part.tool === "memory" || !part.id) return []
        if (part.state.status !== "completed" && part.state.status !== "error") return []
        const output = part.state.status === "completed" ? part.state.output : part.state.error
        return [{
          session_id: sessionID,
          message_id: String(message.info.id),
          part_id: String(part.id),
          tool: part.tool,
          output,
        }]
      }))
  }

  return evidence.map((source) => {
    if (source.source_type !== "user_message" && source.source_type !== "tool_output") return source
    if (source.session_id?.trim() && source.session_id.trim() !== sessionID) return source
    if (source.source_type === "user_message") {
      if (source.session_id?.trim() && source.message_id?.trim()) return source
      const excerpt = source.excerpt?.trim()
      const matching = source.message_id?.trim()
        ? messages.filter((message) => String(message.info.id) === source.message_id?.trim() && isHuman(message))
        : excerpt
          ? messages.filter((message) => isHuman(message) && userTextMatches(message, excerpt))
          : latestUserIndex >= 0 && isHuman(messages[latestUserIndex]!) ? [messages[latestUserIndex]!] : []
      if (matching.length !== 1) {
        throw new Error(
          "Cannot resolve user_message evidence to one explicitly user-owned turn in this Session. " +
          "Supply the exact session_id and message_id from Session history; host/synthetic turns cannot be cited as human evidence.",
        )
      }
      return { ...source, session_id: sessionID, message_id: String(matching[0]!.info.id) }
    }

    if (source.session_id?.trim() && source.message_id?.trim() && source.part_id?.trim()) return source
    const excerpt = source.excerpt?.trim()
    const matching = candidates(source).filter((candidate) =>
      (!source.message_id?.trim() || candidate.message_id === source.message_id.trim()) &&
      (!source.part_id?.trim() || candidate.part_id === source.part_id.trim()) &&
      (!excerpt || candidate.output.includes(excerpt)),
    )
    if (matching.length !== 1) {
      const refs = matching.slice(-MAX_REFS_IN_ERROR)
        .map((item) => `${item.tool}: session_id=${item.session_id} message_id=${item.message_id} part_id=${item.part_id}`)
      throw new Error(
        `Cannot uniquely resolve tool_output evidence (${matching.length} candidate(s)). ` +
        "Use a unique excerpt from the actual output, or cite exact session_id, message_id and part_id from Session history." +
        (refs.length ? ` Candidate references: ${refs.join("; ")}` : ""),
      )
    }
    const match = matching[0]!
    return { ...source, session_id: match.session_id, message_id: match.message_id, part_id: match.part_id }
  })
}
