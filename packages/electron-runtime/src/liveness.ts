import type { RuntimeLivenessEvent, RuntimeLivenessOptions, RuntimeLivenessState } from "./types.ts"

export type { RuntimeLivenessEvent, RuntimeLivenessState }

/**
 * Main-process liveness supervisor.
 *
 * Extracted from `packages/desktop/src/main/sidecar-liveness.ts` with identical
 * semantics: a runtime whose event loop is blocked still has a live child
 * process, so only a loopback probe can notice. A hung runtime is reported as
 * `suspected-hang` rather than crashed, because the supervisor — not this
 * package — owns restart policy and crash generation (spec §5).
 */
export function startRuntimeLiveness(options: RuntimeLivenessOptions): () => void {
  const now = options.now ?? Date.now
  const startedAt = now()
  const threshold = options.failureThreshold ?? 3
  const graceMs = options.startupGraceMs ?? 20_000
  let failures = 0
  let stopped = false
  let probing = false
  let reported: RuntimeLivenessState | undefined

  const report = (state: RuntimeLivenessState) => {
    if (state === reported) return
    reported = state
    // A status observer (for example a renderer IPC sender) sits outside the
    // probe path. Its teardown race must not be counted as a runtime failure.
    try {
      options.onState({
        state,
        consecutiveFailures: failures,
        checkedAt: new Date(now()).toISOString(),
      })
    } catch {}
  }

  const recordFailure = () => {
    // Within the startup grace window a slow first import is not a hang.
    if (now() - startedAt < graceMs) return
    failures++
    if (failures >= threshold) report("suspected-hang")
  }

  const timer = setInterval(() => {
    // Skip rather than queue: a probe that outlives the interval would otherwise
    // accumulate one in-flight request per tick against a struggling runtime.
    if (stopped || probing) return
    probing = true
    void options
      .probe()
      .then((healthy) => {
        if (stopped) return
        if (healthy) {
          failures = 0
          report("healthy")
          return
        }
        recordFailure()
      })
      .catch(() => {
        if (stopped) return
        recordFailure()
      })
      .finally(() => {
        probing = false
      })
  }, options.intervalMs ?? 5_000)
  // Never hold the host's event loop open just to supervise a runtime.
  timer.unref?.()

  return () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    report("stopped")
  }
}
