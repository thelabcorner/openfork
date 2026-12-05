/** Human-readable status is derived from host-provided sanitized reason codes.
 * Never promote a configured pairing to a live auditor, and do not display
 * arbitrary backend/provider failure text in the composer. */
export const SUPERVISION_BLOCKED_KEYS: Readonly<Record<string, string>> = {
  cross_route_consent_required: "supervision.issue.crossRoute",
  auditor_route_unavailable: "supervision.issue.modelRoute",
  auditor_provider_unavailable: "supervision.issue.provider",
  auditor_invalid_verdict: "supervision.issue.verdict",
  auditor_protocol_violation: "supervision.issue.protocol",
  focused_goal_active: "supervision.issue.goalActive",
  focused_goal_present: "supervision.issue.goalPresent",
  goal_focus_unavailable: "supervision.issue.goalUnavailable",
  auditor_not_provisioned: "supervision.issue.auditorMissing",
  interrupt_signal_outcome_unconfirmed: "supervision.issue.uncertainEffect",
  action_leaf_outcome_unconfirmed: "supervision.issue.uncertainEffect",
  retry_budget_exhausted: "supervision.issue.exhausted",
  review_failed: "supervision.issue.reviewFailed",
  review_defect: "supervision.issue.reviewFailed",
} as const

export function supervisionBlockedKey(code: string | null | undefined) {
  if (!code) return
  return SUPERVISION_BLOCKED_KEYS[code] ??
    (code.startsWith("prompt_") ? "supervision.issue.evidence" : "supervision.issue.generic")
}

/** Only active foreground workers need a periodic live-status projection.
 * A durable pairing, in isolation, never implies a running reviewer. */
export function pollSupervisionWhileWorking(input: {
  enabled?: boolean
  working?: boolean
  phase?: string
}) {
  return input.enabled === true && input.working === true
}
