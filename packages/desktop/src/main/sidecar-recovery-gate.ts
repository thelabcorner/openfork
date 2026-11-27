/**
 * Pure, deterministic unexpected-exit recovery policy for the Electron
 * NodeService. This module NEVER forks, terminates, retries or resubmits work.
 *
 * Runtime orchestration must separately preserve endpoint/credential identity,
 * fence old OXP and browser generations, and prove a new healthy utility before
 * publishing it. Deliberate stop, app shutdown and initial startup failure are
 * intentionally ineligible for automatic recovery.
 */
export type SidecarRecoveryPhase =
  | "idle"
  | "starting"
  | "healthy"
  | "backoff"
  | "exhausted"
  | "stopped"

export type SidecarTerminationReason =
  | "clean-exit"
  | "abnormal-exit"
  | "killed"
  | "crashed"
  | "oom"
  | "launch-failed"
  | "integrity-failure"
  | "memory-eviction"
  | "unknown"

export type SidecarRecoveryDecision =
  | { readonly kind: "ignored"; readonly generation: number }
  | { readonly kind: "stopped"; readonly generation: number }
  | { readonly kind: "exhausted"; readonly generation: number; readonly failures: number }
  | {
      readonly kind: "retry"
      readonly generation: number
      readonly failures: number
      readonly delayMs: number
      readonly notBeforeMs: number
      readonly reason: SidecarTerminationReason
    }

type Options = {
  /** Number of consecutive unexpected exits for which recovery is eligible. */
  maxRetries?: number
  baseDelayMs?: number
  maxDelayMs?: number
  /** A stable healthy generation resets the backoff after this duration. */
  stableResetMs?: number
}

export class SidecarRecoveryGate {
  readonly maxRetries: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  readonly stableResetMs: number
  private phase: SidecarRecoveryPhase = "idle"
  private generation = 0
  private failures = 0
  private readyAtMs: number | undefined
  private retryAtMs: number | undefined

  constructor(options: Options = {}) {
    this.maxRetries = options.maxRetries ?? 3
    this.baseDelayMs = options.baseDelayMs ?? 1_000
    this.maxDelayMs = options.maxDelayMs ?? 30_000
    this.stableResetMs = options.stableResetMs ?? 120_000
    if (![this.maxRetries, this.baseDelayMs, this.maxDelayMs, this.stableResetMs].every(Number.isSafeInteger) ||
        this.maxRetries < 0 || this.baseDelayMs < 1 || this.maxDelayMs < this.baseDelayMs || this.stableResetMs < 1) {
      throw new RangeError("Invalid bounded sidecar recovery policy")
    }
  }

  get status() {
    return {
      phase: this.phase,
      generation: this.generation,
      consecutiveFailures: this.failures,
      retryNotBeforeMs: this.retryAtMs ?? null,
    } as const
  }

  /** Must be called before constructing a child; returns null while not eligible. */
  beginAttempt(nowMs: number): number | null {
    if (!Number.isFinite(nowMs)) return null
    if (this.phase === "idle") {
      this.generation++
      this.phase = "starting"
      return this.generation
    }
    if (this.phase !== "backoff" || this.retryAtMs === undefined || nowMs < this.retryAtMs) return null
    this.retryAtMs = undefined
    this.readyAtMs = undefined
    this.generation++
    this.phase = "starting"
    return this.generation
  }

  markHealthy(generation: number, nowMs: number): boolean {
    if (this.phase !== "starting" || generation !== this.generation || !Number.isFinite(nowMs)) return false
    this.phase = "healthy"
    this.readyAtMs = nowMs
    return true
  }

  /**
   * Call exactly for a child-specific exit. A global Electron 'gone' reason
   * must first be independently correlated to the owned child generation;
   * never borrow a reason from another utility process with the same name.
   *
   * Even exit code 0 is unexpected absent explicit owner-requested shutdown.
   */
  onExit(input: {
    generation: number
    exitCode: number
    reason?: SidecarTerminationReason
    requestedStop?: boolean
    nowMs: number
  }): SidecarRecoveryDecision {
    const { generation, exitCode: _exitCode, nowMs } = input
    if (generation !== this.generation || this.phase === "stopped" ||
        this.phase === "backoff" || this.phase === "exhausted" ||
        this.phase === "idle") {
      return { kind: "ignored", generation }
    }
    if (input.requestedStop) {
      this.stop()
      return { kind: "stopped", generation }
    }
    // A startup failure requires explicit remediation/opt-in; don't let a
    // failing binary enter a self-sustaining restart loop.
    if (this.phase === "starting" || !Number.isFinite(nowMs)) {
      this.phase = "exhausted"
      return { kind: "exhausted", generation, failures: this.failures }
    }
    if (this.readyAtMs !== undefined && nowMs >= this.readyAtMs &&
        nowMs - this.readyAtMs >= this.stableResetMs) {
      this.failures = 0
    }
    this.failures++
    if (this.failures > this.maxRetries) {
      this.phase = "exhausted"
      this.retryAtMs = undefined
      return { kind: "exhausted", generation, failures: this.failures }
    }
    const delayMs = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** Math.min(this.failures - 1, 30))
    this.retryAtMs = nowMs + delayMs
    this.phase = "backoff"
    return {
      kind: "retry",
      generation,
      failures: this.failures,
      delayMs,
      notBeforeMs: this.retryAtMs,
      reason: input.reason ?? "unknown",
    }
  }

  /** Terminal within this owner. Cancels any scheduled retry eligibility. */
  stop(): void {
    this.phase = "stopped"
    this.readyAtMs = undefined
    this.retryAtMs = undefined
  }
}
