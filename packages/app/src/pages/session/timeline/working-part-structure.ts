import type { Part } from "@opencode-ai/sdk/v2"
import { isPendingUnavailableReasoningPrefix, isUnavailableReasoningSentinel } from "@opencode-ai/core/reasoning-sentinel"

/**
 * Project a live assistant part into only the fields that can change timeline
 * row topology while a turn is working. Text/reasoning growth is represented by
 * a binary empty/non-empty marker; ordinary tool input/output growth disappears
 * entirely; `question` retains only hidden-vs-visible status.
 *
 * Mounted row components still read the authoritative Part store directly, so
 * this projection never alters rendered content. Its sole purpose is to keep
 * row construction asleep for token/content deltas that cannot affect row
 * membership or grouping.
 */
const textMarker = (part: Extract<Part, { type: "text" | "reasoning" }>) => {
  const hiddenReasoning =
    part.type === "reasoning" &&
    (isUnavailableReasoningSentinel(part.text) ||
      (part.time?.end === undefined && isPendingUnavailableReasoningPrefix(part.text)))
  return hiddenReasoning ? "" : part.text.trim() ? "x" : ""
}

const toolStatusMarker = (part: Extract<Part, { type: "tool" }>) =>
  part.tool === "question" && (part.state.status === "pending" || part.state.status === "running")
    ? "pending"
    : "completed"

export function projectWorkingAssistantParts(parts: readonly Part[]): Part[] {
  return parts.map((part) => {
    if (part.type === "text" || part.type === "reasoning") {
      return {
        id: part.id,
        type: part.type,
        text: textMarker(part),
      } as Part
    }
    if (part.type === "tool") {
      return {
        id: part.id,
        type: "tool",
        tool: part.tool,
        state: { status: toolStatusMarker(part) },
      } as unknown as Part
    }
    return { id: part.id, type: part.type } as Part
  })
}

/**
 * A streamed Part delta can mutate the *existing* Part object in place. Never
 * use Part/array identity to conclude that the topology is unchanged.
 *
 * Instead compare the live source fields against the previous IMMUTABLE
 * projection in a single pass. On the overwhelmingly common text/output delta
 * the same snapshot is returned: no array, Part objects, or second equality
 * traversal are allocated. If anything structural changes, delegate back to
 * the canonical projection above so all row-construction semantics stay shared.
 *
 * This is safe to use as Solid createMemo's previous-value callback; the
 * previous snapshot is never mutated and downstream rows retain identity.
 */
export function reuseWorkingAssistantPartsProjection(parts: readonly Part[], previous: Part[]): Part[] {
  if (parts.length === previous.length) {
    let same = true
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!
      const prior = previous[index]!
      if (part.id !== prior.id || part.type !== prior.type) {
        same = false
        break
      }
      if (part.type === "text" || part.type === "reasoning") {
        if ((prior.type !== "text" && prior.type !== "reasoning") || textMarker(part) !== prior.text) {
          same = false
          break
        }
        continue
      }
      if (part.type === "tool") {
        if (prior.type !== "tool" || part.tool !== prior.tool || toolStatusMarker(part) !== prior.state.status) {
          same = false
          break
        }
      }
    }
    if (same) return previous
  }
  return projectWorkingAssistantParts(parts)
}

export function workingAssistantPartsEqual(left: readonly Part[], right: readonly Part[]) {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!
    const b = right[index]!
    if (a.id !== b.id || a.type !== b.type) return false
    if ((a.type === "text" || a.type === "reasoning") && b.type === a.type) {
      if (a.text !== b.text) return false
      continue
    }
    if (a.type === "tool" && b.type === "tool") {
      if (a.tool !== b.tool || a.state.status !== b.state.status) return false
    }
  }
  return true
}
