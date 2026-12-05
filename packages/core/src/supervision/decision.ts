import { createHash } from "node:crypto"
import { Schema } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"

export type OfferedAction = { readonly targetID: string; readonly action: Supervision.ActionKey; readonly expiresAt: number }
export type ReviewContext = {
  readonly anchor: Supervision.Frontier
  readonly evidenceRefs: readonly string[]
  readonly offeredActions: readonly OfferedAction[]
  readonly allowed: readonly Supervision.Decision["kind"][]
}
export type ValidationResult<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly reason: string }

const encoder = new TextEncoder()
const bounded = (text: string, limit: number) => text.trim().length > 0 && encoder.encode(text).length <= limit
const safePositive = (value: number) => Number.isSafeInteger(value) && value > 0
const highImpact = (kind: Supervision.Decision["kind"]) =>
  kind === "approve_action" || kind === "veto" || kind === "interrupt" || kind === "object_completion"

export function stableReviewKey(raw: unknown): string {
  return createHash("sha256").update(JSON.stringify(raw)).digest("hex")
}

export function samePair(a: Supervision.PairKey, b: Supervision.PairKey): boolean {
  return a.workerSessionID === b.workerSessionID && a.supervisionID === b.supervisionID && a.epoch === b.epoch
}
export function sameAttempt(a: Supervision.Frontier, b: Supervision.Frontier): boolean {
  return samePair(a, b) && a.objectiveRevision === b.objectiveRevision &&
    a.workerRootMessageID === b.workerRootMessageID && a.executionGeneration === b.executionGeneration &&
    a.attemptID === b.attemptID
}
function validFrontier(frontier: Supervision.Frontier): boolean {
  return [frontier.epoch, frontier.objectiveRevision, frontier.executionGeneration, frontier.sequence].every(safePositive) &&
    bounded(frontier.attemptID, 256) && bounded(frontier.workerRootMessageID, 128) &&
    bounded(frontier.workerSessionID, 128)
}
function validReport(report: Supervision.ModelDecision | Supervision.Decision): string | undefined {
  if (!bounded(report.reason, 1024)) return "invalid_reason"
  if (report.evidenceRefs.length > 8 || new Set(report.evidenceRefs).size !== report.evidenceRefs.length ||
    report.evidenceRefs.some((ref) => !bounded(ref, 256))) return "invalid_evidence"
  if (report.kind !== "observe" && report.evidenceRefs.length === 0) return "evidence_required"
  if ("guidance" in report && !bounded(report.guidance, 4096)) return "invalid_guidance"
  if (highImpact(report.kind) && report.confidence !== "high") return "insufficient_confidence"
}

export function validateDecision(raw: unknown): ValidationResult<Supervision.Decision> {
  let value: Supervision.Decision
  try {
    value = Schema.decodeUnknownSync(Supervision.Decision)(raw, { onExcessProperty: "error" })
  } catch {
    return { ok: false, reason: "invalid_decision_shape" }
  }
  const invalid = validReport(value)
  if (invalid) return { ok: false, reason: invalid }
  if (!validFrontier(value.anchor)) return { ok: false, reason: "invalid_frontier" }
  if ("action" in value) {
    const action = value.action
    if (!validFrontier(action) || !sameAttempt(action, value.anchor) || action.sequence > value.anchor.sequence ||
      !bounded(action.callID, 256) || !bounded(action.leaf, 256) || !bounded(action.proposalNonce, 256) ||
      !safePositive(value.expiresAt)) return { ok: false, reason: "invalid_action_anchor" }
  }
  return { ok: true, value }
}

/** The model may select only a host-offered target. It never supplies a Session,
 * execution generation, tool arguments, digest, expiry, or durable identity. */
export function materializeDecision(raw: unknown, context: ReviewContext, now: number, stableID?: string): ValidationResult<Supervision.Decision> {
  let verdict: Supervision.ModelDecision
  try {
    verdict = Schema.decodeUnknownSync(Supervision.ModelDecision)(raw, { onExcessProperty: "error" })
  } catch {
    return { ok: false, reason: "invalid_model_decision_shape" }
  }
  const invalid = validReport(verdict)
  if (invalid) return { ok: false, reason: invalid }
  if (!context.allowed.includes(verdict.kind)) return { ok: false, reason: "unsupported_decision" }
  if (verdict.evidenceRefs.some((ref) => !context.evidenceRefs.includes(ref))) return { ok: false, reason: "foreign_evidence" }
  const base = { id: stableID === undefined ? Supervision.DecisionID.create() : Supervision.DecisionID.make(stableID), anchor: context.anchor }
  if ("targetID" in verdict) {
    const offered = context.offeredActions.filter((item) => item.targetID === verdict.targetID)
    if (offered.length !== 1) return { ok: false, reason: "unknown_or_ambiguous_target" }
    const target = offered[0]
    if (!Number.isSafeInteger(now) || target.expiresAt <= now) return { ok: false, reason: "expired_target" }
    const { targetID: _targetID, ...report } = verdict
    return validateDecision({ ...report, ...base, action: target.action, expiresAt: target.expiresAt })
  }
  return validateDecision({ ...verdict, ...base })
}
