/**
 * WorkBuddy's refresh policy is intentionally separate from the generic
 * provider-discovery lifecycle. No network, timers, account secrets or Effect
 * runtime in this decision: fixture tests can certify exact TTL boundaries.
 */
export const WORKBUDDY_CATALOG_TTL_MS = 5 * 60_000
export const WORKBUDDY_CATALOG_RETRY_MS = 30_000

export type WorkBuddyRefreshDecision = "cached" | "retry-after" | "revalidate"

export function workBuddyRefreshDecision(input: {
  now: number
  lastSuccessAt?: number
  retryAfter?: number
  currentRevision?: string
  lastSuccessfulRevision?: string
  lastAttemptRevision?: string
}): WorkBuddyRefreshDecision {
  const sameSuccessfulRevision =
    input.currentRevision === undefined || input.currentRevision === input.lastSuccessfulRevision
  const sameAttemptRevision =
    input.currentRevision === undefined || input.currentRevision === input.lastAttemptRevision
  if (
    sameSuccessfulRevision &&
    input.lastSuccessAt !== undefined &&
    input.now >= input.lastSuccessAt &&
    input.now - input.lastSuccessAt < WORKBUDDY_CATALOG_TTL_MS
  ) return "cached"
  if (sameAttemptRevision && input.now < (input.retryAfter ?? 0)) return "retry-after"
  return "revalidate"
}
