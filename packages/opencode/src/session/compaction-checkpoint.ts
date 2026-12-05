import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { CompactionAdmission } from "@opencode-ai/core/session/compaction-admission"

/**
 * A provider's nonempty finish flag does not prove it produced a usable
 * checkpoint. A partial/tool-call/error finish must never hide durable history.
 *
 * Intentionally do not require a particular Markdown template: V1 permits
 * custom compaction prompts, and historical checkpoints predate that template.
 * Semantic fidelity is a separate (not yet certified) admission gate.
 *
 * The admission rule itself lives in Core (CompactionAdmission.hasUsableSummary)
 * so the production selector and read-side boundary reconstruction share one
 * expression of the rule.
 */
export function hasUsableCompactionCheckpoint(message: SessionV1.WithParts): boolean {
  return (
    message.info.role === "assistant" &&
    CompactionAdmission.hasUsableSummary({ info: message.info, parts: message.parts })
  )
}

export * as CompactionCheckpoint from "./compaction-checkpoint"
