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

/** Shared admission check; healthy live contention remains coalescible. */
export const requireResumeReady = Effect.fn("SessionResume.requireReady")(function* (sessionID: SessionID) {
  const ownership = yield* SessionExecutionOwner.Service
  const recovery = yield* SessionOperatorRecovery.Service
  const snapshot = yield* ownership.snapshot(sessionID)
  const recovered = yield* recovery.recover(sessionID, snapshot.generation)
  if (recovered === "uncontained" || recovered === "stale")
    return yield* Effect.fail(new Error("Session recovery raced execution or task ownership; Resume has not started execution. Retry Resume after ownership settles."))
  if (recovered === "live" && snapshot.recoveryOwnerID)
    return yield* Effect.fail(new Error("Session recovery is owned by another runtime; Resume has not started execution."))
})
