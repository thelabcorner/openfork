/**
 * Per-project backoff for a *failed* shadow Git stage, not a cached snapshot.
 *
 * A deterministic git-add error (e.g. a Windows-forbidden tracked filename)
 * otherwise re-runs a full worktree inventory, stat pass and Git stage on
 * every Session turn. The failure remains visible to callers as `undefined`,
 * never a substituted/stale tree. The clock is monotonic and the state is
 * scoped to the Snapshot instance, not shared across unrelated projects.
 *
 * Do not clear this on ordinary watcher invalidations: a busy/dirty worktree
 * can generate more watcher events than Session turns and bypass the backoff.
 * Successful staging clears the streak, and time always permits another probe.
 */
export function createStageFailureBackoff(now: () => number = () => performance.now()) {
  const BASE_MS = 2_000
  const MAX_MS = 30_000
  let failures = 0
  let retryAfter = 0
  let suppressed = 0

  return {
    allow(): boolean {
      if (now() >= retryAfter) return true
      suppressed += 1
      return false
    },
    failed(): void {
      failures = Math.min(failures + 1, 32)
      retryAfter = now() + Math.min(MAX_MS, BASE_MS * 2 ** Math.min(failures - 1, 4))
    },
    succeeded(): void {
      failures = 0
      retryAfter = 0
    },
    diagnostics() {
      return {
        stageConsecutiveFailures: failures,
        stageSuppressedRetries: suppressed,
        stageRetryRemainingMs: Math.max(0, retryAfter - now()),
      }
    },
  }
}
