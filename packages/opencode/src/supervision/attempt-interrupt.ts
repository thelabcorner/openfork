/**
 * T09: exact physical provider-attempt stop handshake.
 *
 * This is not a model-callable API and does not decide whether a supervisor is
 * authorized to hard-steer. SessionProcessor owns its lifetime; only the
 * host-authenticated review broker may later receive the request closure after
 * checking pair epoch, objective revision, worker generation and user lifecycle.
 *
 * A request is one-shot. It never assumes that cancelling the provider undoes
 * any tool execution, native side effect, signed reasoning or external call.
 */
import { Deferred, Effect } from "effect"
import type { WorkerAttemptIdentity } from "./processor-tap"

/**
 * Host-only, physical-attempt replay hazard latch.
 *
 * Current tool/reasoning maps are NOT sufficient: those maps deliberately drop
 * settled entries. A provider-executed leaf or signed reasoning block may have
 * completed earlier in the same still-open provider request. Once observed,
 * loss of an active map entry cannot convert that request back to safe.
 *
 * Unsupported normalized event shapes also fail closed. This is a prerequisite
 * for limited text-only interruption, not proof of universal native-tool
 * safety (unreported provider-side effects still require route restrictions).
 */
export interface AttemptSafetyEvent {
  readonly type: string
  readonly providerMetadata?: unknown
  readonly providerExecuted?: unknown
}

const TEXT_ONLY_EVENTS = new Set([
  "step-start", "step-finish", "text-start", "text-delta", "text-end", "finish",
])

function containsProtectedMetadata(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const pending: Array<{ value: object; depth: number }> = [{ value, depth: 0 }]
  let visited = 0
  while (pending.length) {
    if (++visited > 64) return true // complexity limit: unknown native payload
    const next = pending.pop()!
    for (const [key, part] of Object.entries(next.value)) {
      if (/signature|encrypted[_-]?content|redacted[_-]?thinking|provider[_-]?executed/i.test(key)) {
        if (part !== false && part !== null && part !== undefined) return true
      }
      if (part && typeof part === "object" && next.depth < 3) {
        pending.push({ value: part, depth: next.depth + 1 })
      } else if (part && typeof part === "object") {
        return true // deeper native metadata cannot establish replay safety
      }
    }
  }
  return false
}

export function createAttemptStopSafetyLatch() {
  let hazard = false
  const observe = (event: AttemptSafetyEvent): void => {
    if (hazard) return
    if (event.providerExecuted === true || !TEXT_ONLY_EVENTS.has(event.type) ||
      containsProtectedMetadata(event.providerMetadata)) {
      hazard = true
    }
  }
  return { observe, isSafe: () => !hazard }
}

export type AttemptStopResult =
  | "requested"
  | "duplicate"
  | "wrong_attempt"
  | "unsafe"
  | "retired"

export interface PhysicalAttemptStop {
  readonly wake: Effect.Effect<void>
  readonly shouldStop: () => boolean
  /** Requires matching physical identity and a CURRENT host-side safety check. */
  readonly request: (attempt: WorkerAttemptIdentity) => Effect.Effect<AttemptStopResult>
  /** Idempotent owner finalizer; never affects a subsequent physical attempt. */
  readonly retire: () => Effect.Effect<void>
}

function samePhysicalAttempt(a: WorkerAttemptIdentity, b: WorkerAttemptIdentity): boolean {
  return a.sessionID === b.sessionID &&
    a.assistantMessageID === b.assistantMessageID &&
    a.attemptID === b.attemptID &&
    a.requestSentAt === b.requestSentAt &&
    a.summary === b.summary
}

export const createAttemptInterrupt = Effect.fn("Supervision.createAttemptInterrupt")(
  function* (input: {
    readonly attempt: WorkerAttemptIdentity
    /**
     * Owner-local safety, called immediately BEFORE signaling. Conservatively
     * reject any executing/proposed tool or unknown effect (not rollback).
     */
    readonly isSafe: () => boolean
  }) {
    const wake = yield* Deferred.make<void>()
    let state: "open" | "requested" | "retired" = "open"
    const shouldStop = () => state === "requested"
    const request = (attempt: WorkerAttemptIdentity): Effect.Effect<AttemptStopResult> =>
      Effect.uninterruptible(Effect.gen(function* () {
        if (state === "retired") return "retired"
        if (!samePhysicalAttempt(input.attempt, attempt)) return "wrong_attempt"
        if (state === "requested") return "duplicate"
        let safe = false
        try {
          safe = input.isSafe()
        } catch {
          // Safety-check errors are not permission to cancel during unknown
          // leaf/external effects. The host may report a typed downgrade later.
        }
        if (!safe) return "unsafe"
        // The state flip and wake settlement cannot be interrupted halfway:
        // accepted means the silent provider WILL be awakened.
        state = "requested"
        yield* Deferred.succeed(wake, undefined)
        return "requested"
      }))
    const retire = () => Effect.sync(() => { state = "retired" })
    return {
      wake: Deferred.await(wake),
      shouldStop,
      request,
      retire,
    } satisfies PhysicalAttemptStop
  },
)
