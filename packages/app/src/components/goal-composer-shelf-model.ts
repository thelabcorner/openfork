export type GoalLifecycleStatus =
  | "draft"
  | "active"
  | "paused"
  | "blocked"
  | "verifying"
  | "completed"
  | "cancelled"
  | "failed"

export type GoalLifecycleAction = "start" | "pause" | "resume"

export function isGoalTerminal(status: GoalLifecycleStatus | string) {
  return status === "completed" || status === "cancelled" || status === "failed"
}

/** Statuses where the Goal timer is counting. Verifying keeps counting so audit time is included. */
export function isGoalCountingStatus(status: GoalLifecycleStatus | string) {
  return status === "active" || status === "verifying"
}

/**
 * Durable active working time: folded `activeMs` plus the still-open
 * `activeSince` segment when one exists. Drafts never open a segment;
 * paused/blocked/terminal Goals have no open segment so the value freezes.
 */
export function goalActiveElapsedMs(
  goal: {
    status: string
    time: { activeMs?: number | string | null; activeSince?: number | string | null }
  },
  now: number,
): number {
  const base = Number(goal.time.activeMs ?? 0) || 0
  const since = goal.time.activeSince
  if (since == null || since === "") return base
  const started = typeof since === "number" ? since : Number(since)
  if (!Number.isFinite(started)) return base
  if (!isGoalCountingStatus(goal.status)) return base
  return base + Math.max(0, now - started)
}

export function goalLifecycleAction(status: GoalLifecycleStatus | string): GoalLifecycleAction | undefined {
  if (status === "draft") return "start"
  if (status === "active") return "pause"
  if (status === "paused" || status === "blocked") return "resume"
  return undefined
}

/**
 * Manual criterion cycle used by the Goal popover. Completion is gated on every
 * criterion passing with evidence attached, so the UI has to be able to walk a
 * criterion all the way around without a separate menu.
 */
export function nextCriterionStatus(status: string) {
  if (status === "pending") return "passed" as const
  if (status === "passed") return "failed" as const
  return "pending" as const
}

export function formatGoalElapsed(ms: number) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  if (totalSeconds === 0) return "0s"
  const MINUTE = 60
  const HOUR = 60 * MINUTE
  const DAY = 24 * HOUR
  const WEEK = 7 * DAY
  const MONTH = 30 * DAY
  let rest = totalSeconds
  const months = Math.floor(rest / MONTH)
  rest -= months * MONTH
  const weeks = Math.floor(rest / WEEK)
  rest -= weeks * WEEK
  const days = Math.floor(rest / DAY)
  rest -= days * DAY
  const hours = Math.floor(rest / HOUR)
  rest -= hours * HOUR
  const minutes = Math.floor(rest / MINUTE)
  rest -= minutes * MINUTE
  const seconds = rest
  const parts: string[] = []
  if (months) parts.push(`${months}mo`)
  if (weeks) parts.push(`${weeks}w`)
  if (days) parts.push(`${days}d`)
  if (hours) parts.push(`${hours}h`)
  if (minutes) parts.push(`${minutes}m`)
  if (seconds) parts.push(`${seconds}s`)
  return parts.join(" ") || "0s"
}
