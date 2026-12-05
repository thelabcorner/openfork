/**
 * T09 host-authorized hard interruption: fail-closed admission contract.
 *
 * NOT INSTALLED in the real supervisor yet: the only durable pair tier
 * currently permitted by Core is guidance, for which this gate rejects every
 * interrupt. The read-only reviewer still offers observe/steer only.
 *
 * This module is the independent host authority check needed BEFORE enabling
 * a high-impact tier. No model, provider event, or tool may construct its
 * witness. The host must bind it to the current SessionExecutionOwner, canonical
 * worker root, unique physical attempt, consent/adapter inventory and its
 * already-issued durable decision receipt.
 *
 * A stop request is NOT evidence of rollback or provider teardown. A durable
 * intent CAS and a post-CAS recheck precede the exact attempt-local signal.
 * If the host signal or receipt confirmation is ambiguous, never retry it.
 */
import { Effect, Exit } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { validateDecision, samePair, stableReviewKey } from "@opencode-ai/core/supervision/decision"
import { INTERRUPT_RESERVED_DETAIL, type Interface as SupervisionRepository } from "@opencode-ai/core/supervision/repository"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import type { SessionID } from "@opencode-ai/schema/session-id"
import type { SessionMessage } from "@opencode-ai/schema/session-message"
import type { WorkerAttemptIdentity } from "./processor-tap"
import type { AttemptStopResult } from "./attempt-interrupt"

export type HardInterruptRejectReason =
  | "invalid_decision"
  | "durable_receipt_missing"
  | "durable_receipt_mismatch"
  | "not_authorized_for_tier"
  | "no_explicit_high_impact_consent"
  | "unsupported_provider_route"
  | "native_provider_effects_unfenced"
  | "opaque_history_unsupported"
  | "missing_worker_owner"
  | "stale_worker_or_pair"
  | "stale_physical_attempt"
  | "auditor_not_bound"
  | "incomplete_or_stale_evidence"
  | "goal_or_user_precedence"
  | "unsafe_tool_execution"
  | "expired_decision"

/**
 * All values below are host-supplied snapshots from authoritative services;
 * reading this interface from user/tool/model JSON is a security violation.
 * The worker's assistantMessageID is not in the model verdict: only the real
 * physical SessionProcessor owner can select its cancellation target.
 */
export interface HardInterruptWitness {
  readonly pair: Supervision.Pair
  readonly receipt: Supervision.Receipt | null
  readonly auditorSessionID: SessionID | null
  readonly workerRootMessageID: SessionMessage.ID
  readonly attempt: WorkerAttemptIdentity
  readonly generation: number
  readonly ownerID: string
  readonly now: number
  readonly observedWindowThrough: number
  readonly producedThrough: number
  readonly evidenceRefs: readonly string[]
  readonly completeEvidence: boolean
  readonly gap: boolean
  readonly userState: "running" | "stop_requested" | "paused" | "stopped"
  readonly goalFocused: boolean
  readonly toolState: "clean" | "active" | "unknown"
  readonly hardInterruptConsented: boolean
  readonly adapter: {
    /** Explicitly certified actual physical-provider cancellation, not an SDK label. */
    readonly physicalCancellationSupported: boolean
    /** The model cannot execute native/host effects behind the interrupt gate. */
    readonly nativeToolsDisabled: boolean
    /** Current provider route's signed/opaque replay behavior is supported. */
    readonly signedOpaqueReplaySafe: boolean
  }
}

export type Preflight = { readonly ok: true } |
  { readonly ok: false; readonly reason: HardInterruptRejectReason }
const reject = (reason: HardInterruptRejectReason): Preflight => ({ ok: false, reason })
const freshEnough = (time: number, created: number) =>
  Number.isSafeInteger(time) && Number.isSafeInteger(created) &&
  time >= created && time - created <= 5_000

export function preflightHardInterrupt(
  candidate: Supervision.Decision,
  witness: HardInterruptWitness,
  phase: "before_reservation" | "after_reservation" = "before_reservation",
): Preflight {
  const checked = validateDecision(candidate)
  if (!checked.ok || checked.value.kind !== "interrupt" || checked.value.confidence !== "high") {
    return reject("invalid_decision")
  }
  const decision = checked.value
  const receipt = witness.receipt
  if (!receipt) return reject("durable_receipt_missing")
  const stored = validateDecision(receipt.decision)
  if (receipt.disposition !== "issued" ||
    receipt.detail !== (phase === "before_reservation" ? null : INTERRUPT_RESERVED_DETAIL) || !stored.ok ||
    // Decode both as the identical structural schema before computing the
    // digest: JSON key insertion order is not durable decision identity.
    stableReviewKey(stored.value) !== stableReviewKey(decision)) {
    return reject("durable_receipt_mismatch")
  }
  const pair = witness.pair
  if (!pair.enabled || !samePair(decision.anchor, pair.key) ||
    decision.anchor.objectiveRevision !== pair.objectiveRevision) {
    return reject("stale_worker_or_pair")
  }
  // Current production admission refuses enforced tiers, so the positive
  // branch is reachable in controlled lab fixtures only. This must not be
  // relaxed merely because a model requests a stop.
  if (pair.policy.tier !== "enforced") return reject("not_authorized_for_tier")
  if (!witness.hardInterruptConsented) return reject("no_explicit_high_impact_consent")
  if (!witness.adapter.physicalCancellationSupported) return reject("unsupported_provider_route")
  if (!witness.adapter.nativeToolsDisabled) return reject("native_provider_effects_unfenced")
  if (!witness.adapter.signedOpaqueReplaySafe) return reject("opaque_history_unsupported")
  if (!witness.ownerID.trim() || !Number.isSafeInteger(witness.generation) || witness.generation < 1) {
    return reject("missing_worker_owner")
  }
  if (decision.anchor.executionGeneration !== witness.generation ||
    decision.anchor.workerRootMessageID !== witness.workerRootMessageID) {
    return reject("stale_worker_or_pair")
  }
  const attempt = witness.attempt
  if (attempt.sessionID !== pair.key.workerSessionID || attempt.attemptID !== decision.anchor.attemptID ||
    !attempt.assistantMessageID || !Number.isSafeInteger(attempt.requestSentAt) ||
    attempt.requestSentAt <= 0 || attempt.summary) {
    return reject("stale_physical_attempt")
  }
  if (!witness.auditorSessionID || witness.auditorSessionID !== pair.auditorSessionID ||
    witness.auditorSessionID === pair.key.workerSessionID) return reject("auditor_not_bound")
  // High-impact review must be complete through the exact selected frontier,
  // with no intermediate loss or later, unreviewed provider event. Plain
  // guidance can tolerate lag; active interruption cannot.
  if (!witness.completeEvidence || witness.gap ||
    witness.observedWindowThrough !== decision.anchor.sequence ||
    witness.producedThrough !== decision.anchor.sequence ||
    decision.evidenceRefs.some(ref => !witness.evidenceRefs.includes(ref))) {
    return reject("incomplete_or_stale_evidence")
  }
  if (witness.userState !== "running" || witness.goalFocused) return reject("goal_or_user_precedence")
  if (witness.toolState !== "clean") return reject("unsafe_tool_execution")
  if (!freshEnough(witness.now, receipt.createdAt)) return reject("expired_decision")
  return { ok: true }
}

export type InterruptOutcome =
  | { readonly kind: "rejected"; readonly reason: HardInterruptRejectReason }
  | { readonly kind: "already_reserved" }
  | { readonly kind: "superseded"; readonly reason: HardInterruptRejectReason }
  | { readonly kind: "unsafe" }
  | { readonly kind: "unknown" }
  | { readonly kind: "signaled" }

/**
 * Host-only driver. reserve() MUST be a durable, single-winner CAS over the
 * exact decision/pair/epoch; this callback MUST NOT be a normal in-memory flag
 * in production. signalExactAttempt() MUST independently recheck physical
 * owner safety and user Stop immediately before changing its local stop bit.
 */
/**
 * Trusted Core adapter: the two decisions determining high-impact authority
 * are retrieved from durable, scoped storage, not supplied as untrusted host
 * parameters. Production enable(enforced) remains disabled until T10 and
 * adapter-specific safety inventory are complete.
 */
export function applyDurableHardInterrupt(input: {
  readonly scope: Supervision.Scope
  readonly decision: Supervision.Decision
  readonly repository: Pick<SupervisionRepository, "current" | "receipt" | "reserveInterrupt" | "transition">
  /** Fresh authoritative generation and human-interrupt marker, not cached caller claims. */
  readonly executionOwner: Pick<SessionExecutionOwner.Interface, "snapshot">
  /** Physical attempt/Goal/Stop/capability facts from the current host owner. */
  readonly readHost: () => Effect.Effect<Omit<HardInterruptWitness, "pair" | "receipt">, unknown>
  /** The physical owner must re-check local safety immediately before stop. */
  readonly signalExactAttempt: (attempt: WorkerAttemptIdentity) => Effect.Effect<AttemptStopResult, unknown>
}): Effect.Effect<InterruptOutcome> {
  const current = () => Effect.gen(function* () {
    const [pair, receipt, host, owner] = yield* Effect.all([
      input.repository.current(input.scope),
      input.repository.receipt(input.scope, input.decision.id),
      input.readHost(),
      input.executionOwner.snapshot(SessionSchema.ID.make(input.scope.workerSessionID)),
    ])
    if (!pair || !owner.ownerID || owner.ownerID !== host.ownerID ||
      owner.generation !== host.generation || owner.interruptGeneration !== undefined ||
      owner.recoveryOwnerID !== undefined) {
      // Cross-domain post-CAS check. A stale physical host callback must not
      // supply its cached owner token after operator Stop or generation
      // transfer. An ambiguous claimed signal remains reserved/unknown.
      return yield* Effect.fail(new Error("durable execution owner unavailable or changed"))
    }
    return { ...host, pair, receipt: receipt ?? null } satisfies HardInterruptWitness
  })
  return applyHardInterrupt({
    decision: input.decision,
    readCurrent: current,
    reserve: (witness) => input.repository.reserveInterrupt({
      scope: input.scope, id: input.decision.id, key: input.decision.anchor,
      execution: { ownerID: witness.ownerID, generation: witness.generation },
    }).pipe(
      Effect.as(true),
      Effect.catch((error) => error.code === "conflict"
        ? Effect.succeed(false)
        : Effect.fail(error)),
    ),
    signalExactAttempt: input.signalExactAttempt,
    recordSignalReceipt: (witness) => input.repository.transition({
      scope: input.scope, id: input.decision.id, key: input.decision.anchor,
      expected: "issued", next: "admitted",
      execution: { ownerID: witness.ownerID, generation: witness.generation },
      detail: "host physical stop signal accepted; provider teardown not confirmed",
    }).pipe(Effect.as(true)),
  })
}

export function applyHardInterrupt(input: {
  readonly decision: Supervision.Decision
  readonly readCurrent: () => Effect.Effect<HardInterruptWitness, unknown>
  readonly reserve: (witness: HardInterruptWitness) => Effect.Effect<boolean, unknown>
  readonly signalExactAttempt: (attempt: WorkerAttemptIdentity) => Effect.Effect<AttemptStopResult, unknown>
  /** Records accepted stop-signal receipt, NOT tool rollback or teardown. */
  readonly recordSignalReceipt: (witness: HardInterruptWitness) => Effect.Effect<boolean, unknown>
}): Effect.Effect<InterruptOutcome> {
  return Effect.gen(function* () {
    const first = yield* Effect.exit(input.readCurrent())
    if (!Exit.isSuccess(first)) return { kind: "rejected", reason: "missing_worker_owner" } as const
    const checked = preflightHardInterrupt(input.decision, first.value)
    if (!checked.ok) return { kind: "rejected", reason: checked.reason } as const

    // Reservation is the host's durable one-shot boundary. Never reenter or
    // blindly retry after an ambiguous commit/claim response.
    const reserved = yield* Effect.exit(input.reserve(first.value))
    if (!Exit.isSuccess(reserved)) return { kind: "unknown" } as const
    if (!reserved.value) return { kind: "already_reserved" } as const

    const latest = yield* Effect.exit(input.readCurrent())
    if (!Exit.isSuccess(latest)) return { kind: "unknown" } as const
    const fresh = preflightHardInterrupt(input.decision, latest.value, "after_reservation")
    if (!fresh.ok) return { kind: "superseded", reason: fresh.reason } as const

    // The physical owner is the final fence. The cancellation request is not
    // evidence the provider was disposed or an external action rolled back.
    const signal = yield* Effect.exit(input.signalExactAttempt(latest.value.attempt))
    if (!Exit.isSuccess(signal)) return { kind: "unknown" } as const
    if (signal.value === "unsafe") return { kind: "unsafe" } as const
    if (signal.value !== "requested") return { kind: "superseded", reason: "stale_physical_attempt" } as const
    const recorded = yield* Effect.exit(input.recordSignalReceipt(latest.value))
    if (!Exit.isSuccess(recorded) || !recorded.value) return { kind: "unknown" } as const
    return { kind: "signaled" } as const
  })
}
