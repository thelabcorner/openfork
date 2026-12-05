import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SessionOperatorRecovery } from "./operator-stop"
import type { SessionID } from "./schema"
import { Effect } from "effect"

/**
 * A finished provider step is not necessarily a finished logical turn.
 * Explicit Resume may need to continue an unknown-finish stream or to deliver
 * already-executed tool results. Conversely, settled stop/error turns are not
 * permission to issue another provider request without a new pending input.
 */
export function resumeHasUnfinishedTurn(info?: {
  readonly role: string
  readonly error?: unknown
  readonly finish?: string
  readonly time?: { readonly created?: number; readonly completed?: number }
}): boolean {
  if (!info) return false
  if (info.role === "user") return true
  if (info.role !== "assistant" || info.error !== undefined) return false
  return info.time?.completed === undefined || info.finish === "unknown" || info.finish === "tool-calls" || info.finish === "length"
}

export type ResumeBlockedReason = "uncontained" | "ownership_race" | "recovery_owned_elsewhere"

/** Typed admission failure; never confuse a blocked Session with bad input. */
export class SessionResumeBlockedError extends Error {
  override readonly name = "SessionResumeBlockedError"
  constructor(readonly reason: ResumeBlockedReason) {
    super(reason === "uncontained"
      ? "Session recovery cannot prove the interrupted generation safe to release; the Session remains paused."
      : reason === "ownership_race"
        ? "Session recovery ownership changed while Resume was being admitted; no execution was started."
        : "Another runtime currently owns Session recovery; no execution was started.")
  }
}

/** Shared admission check; healthy live contention remains coalescible. */
export const requireResumeReady = Effect.fn("SessionResume.requireReady")(function* (sessionID: SessionID) {
  const ownership = yield* SessionExecutionOwner.Service
  const recovery = yield* SessionOperatorRecovery.Service
  const snapshot = yield* ownership.snapshot(sessionID)
  const recovered = yield* recovery.recover(sessionID, snapshot.generation)
  if (recovered === "uncontained")
    return yield* Effect.fail(new SessionResumeBlockedError("uncontained"))
  if (recovered === "stale")
    return yield* Effect.fail(new SessionResumeBlockedError("ownership_race"))
  if (recovered === "live" && snapshot.recoveryOwnerID)
    return yield* Effect.fail(new SessionResumeBlockedError("recovery_owned_elsewhere"))
})
