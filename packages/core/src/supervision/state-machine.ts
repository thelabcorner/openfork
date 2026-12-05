import { Supervision } from "@opencode-ai/schema/supervision"

/** Admission is not application; application is not acknowledgment. Unknown
 * is terminal until a future explicit evidence-based reconciliation owner. */
export function allowedTransition(kind: Supervision.Decision["kind"], from: Supervision.Disposition, to: Supervision.Disposition): boolean {
  if (from === "issued") {
    return to === "admitted" || to === "superseded" || to === "rejected" || to === "expired" ||
      to === "unknown" || (kind === "observe" && to === "applied")
  }
  if (from === "admitted") {
    return to === "applied" || to === "superseded" || to === "rejected" || to === "expired" || to === "unknown"
  }
  return from === "applied" && to === "acknowledged"
}

export function allowedInTier(tier: Supervision.Tier, kind: Supervision.Decision["kind"]): boolean {
  // Completion review is read-only: recording a candidate and ruling on it
  // authorizes no effect, so it is admissible in any tier. Interruptions and
  // exact-action approvals stay enforced-only.
  if (kind === "object_completion") return true
  return tier === "enforced" || kind === "observe" || kind === "advise" || kind === "steer" || kind === "escalate"
}
