/**
 * T10 LAB-ONLY proof of a host-side pre-effect proposal gate.
 *
 * This module is deliberately NOT wired into any tool dispatcher and is NOT a
 * security/authorization oracle. Core enable(enforced) remains disabled.
 *
 * Caller-provided snapshots and a fake CAS are insufficient as production
 * authority: an eventual real leaf must itself obtain the actual owner,
 * human permission, exact args and a durable single-use receipt before effect.
 * The tests here measure zero FAKE leaf invocations on veto/stale/unavailable.
 */
import { digestCanonicalArgs } from "./action-canonical"
export { digestCanonicalArgs } from "./action-canonical"
import { Effect, Exit, Schema } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { validateDecision, samePair } from "@opencode-ai/core/supervision/decision"

export interface LabActionSnapshot {
  readonly pair: Supervision.Pair
  readonly action: Supervision.ActionKey
  readonly ownerID: string
  readonly generation: number
  readonly canonicalArgs: unknown
  readonly userState: "running" | "paused" | "stopped"
  readonly permission: "allowed" | "denied" | "unknown"
  readonly supportedLeaf: boolean
  readonly now: number
}

export type LabGateOutcome =
  | { readonly kind: "executed" }
  | { readonly kind: "vetoed" }
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "already_reserved" }
  | { readonly kind: "unknown" }

export interface LabGateInput {
  /** Host-minted exact target, not model-provided authority. */
  readonly proposal: Supervision.ActionKey
  /** In production this would require a trusted owner, not fixture booleans. */
  readonly readCurrent: () => Effect.Effect<LabActionSnapshot, unknown>
  /** Separate host clock (LAB fixture only), not the possibly cached snapshot timestamp. */
  readonly readHostClock: () => Effect.Effect<number, unknown>
  /** Model choice must first be materialized by the existing host decoder. */
  readonly review: (action: Supervision.ActionKey) => Effect.Effect<Supervision.Decision, unknown>
  /** LAB fixture one-shot CAS, not durable product admission. */
  readonly reserve: (decision: Supervision.Decision) => Effect.Effect<boolean, unknown>
  /** FAKE in-memory leaf only. Not an external tool effect. */
  readonly invokeFakeLeaf: () => Effect.Effect<unknown, unknown>
}

const FIELDS = [
  "workerSessionID", "supervisionID", "epoch", "objectiveRevision",
  "workerRootMessageID", "executionGeneration", "attemptID", "sequence",
  "callID", "leaf", "argsDigest", "proposalNonce",
] as const
const FRONTIER_FIELDS = FIELDS.slice(0, 8)
function sameFields(a: Record<string, unknown>, b: Record<string, unknown>, fields: readonly string[]) {
  return fields.every(field => a[field] === b[field])
}
function validAction(raw: unknown): raw is Supervision.ActionKey {
  try {
    Schema.decodeUnknownSync(Supervision.ActionKey)(raw, { onExcessProperty: "error" })
    return true
  } catch {
    return false
  }
}
function validateSnapshot(
  snapshot: LabActionSnapshot,
  proposal: Supervision.ActionKey,
  first?: LabActionSnapshot,
): string | null {
  if (!validAction(snapshot.action) || !sameFields(snapshot.action, proposal, FIELDS)) return "proposal_changed"
  if (!snapshot.pair.enabled || snapshot.pair.policy.tier !== "enforced" ||
    !snapshot.pair.auditorSessionID ||
    snapshot.pair.scope.workerSessionID !== proposal.workerSessionID ||
    !samePair(snapshot.pair.key, proposal) ||
    snapshot.pair.objectiveRevision !== proposal.objectiveRevision) return "pair_or_objective_changed"
  if (!snapshot.ownerID.trim() || !Number.isSafeInteger(snapshot.generation) ||
    snapshot.generation !== proposal.executionGeneration) return "execution_owner_changed"
  if (first && (first.ownerID !== snapshot.ownerID ||
    first.generation !== snapshot.generation ||
    first.pair.revision !== snapshot.pair.revision ||
    first.pair.auditorSessionID !== snapshot.pair.auditorSessionID ||
    first.pair.scope.projectID !== snapshot.pair.scope.projectID ||
    first.pair.scope.workspaceID !== snapshot.pair.scope.workspaceID ||
    first.pair.scope.directory !== snapshot.pair.scope.directory)) return "owner_or_pair_transfer"
  if (first && snapshot.now < first.now) return "nonmonotonic_host_clock"
  if (snapshot.userState !== "running") return "operator_stop_or_pause"
  if (snapshot.permission !== "allowed") return "human_permission_unavailable"
  if (!snapshot.supportedLeaf) return "leaf_not_interceptable"
  if (!Number.isSafeInteger(snapshot.now) || snapshot.now <= 0) return "invalid_clock"
  const digest = digestCanonicalArgs(snapshot.canonicalArgs)
  if (!digest || digest !== proposal.argsDigest) return "normalized_arguments_changed"
  return null
}

function validateVerdict(
  raw: unknown,
  proposal: Supervision.ActionKey,
  now: number,
): "approve_action" | "veto" | null {
  const decoded = validateDecision(raw)
  if (!decoded.ok) return null
  const decision = decoded.value
  if (decision.kind !== "approve_action" && decision.kind !== "veto") return null
  if (!sameFields(decision.anchor, proposal, FRONTIER_FIELDS)) return null
  if (!sameFields(decision.action, proposal, FIELDS)) return null
  if (decision.expiresAt <= now) return null
  return decision.kind
}

/** A separate test-host clock detects fully stale copies of readCurrent(). */
const LAB_MAX_SNAPSHOT_AGE_MS = 1_000
function hostClockCheck(snapshot: LabActionSnapshot, clock: number, priorClock?: number): string | null {
  if (!Number.isSafeInteger(clock) || clock <= 0 ||
    clock < snapshot.now || clock - snapshot.now > LAB_MAX_SNAPSHOT_AGE_MS) return "stale_snapshot_clock"
  if (priorClock !== undefined && clock < priorClock) return "host_clock_regression"
  return null
}

/**
 * SOURCE LAB contract: hold -> host-materialized decision -> revalidate ->
 * one-shot claim -> revalidate -> invoke fake leaf once. Never retries after an
 * ambiguous claim or effect acknowledgment. No real tool is reachable here.
 * Host clock is separate from snapshot timestamps but still caller-provided
 * in this lab. It is not production authority or an atomic effect fence.
 */
export function runLabPreEffectGate(input: LabGateInput): Effect.Effect<LabGateOutcome> {
  return Effect.gen(function* () {
    if (!validAction(input.proposal)) return { kind: "blocked", reason: "invalid_host_proposal" } as const
    const first = yield* Effect.exit(input.readCurrent())
    if (!Exit.isSuccess(first)) return { kind: "blocked", reason: "source_unavailable" } as const
    const clock1 = yield* Effect.exit(input.readHostClock())
    if (!Exit.isSuccess(clock1)) return { kind: "blocked", reason: "host_clock_unavailable" } as const
    const initial = validateSnapshot(first.value, input.proposal) ?? hostClockCheck(first.value, clock1.value)
    if (initial) return { kind: "blocked", reason: initial } as const

    const reviewed = yield* Effect.exit(input.review(input.proposal))
    if (!Exit.isSuccess(reviewed)) return { kind: "blocked", reason: "review_unavailable" } as const
    const decision = reviewed.value
    const kind = validateVerdict(decision, input.proposal, clock1.value)
    if (kind === null) return { kind: "blocked", reason: "invalid_or_expired_verdict" } as const

    const second = yield* Effect.exit(input.readCurrent())
    if (!Exit.isSuccess(second)) return { kind: "blocked", reason: "source_unavailable" } as const
    const clock2 = yield* Effect.exit(input.readHostClock())
    if (!Exit.isSuccess(clock2)) return { kind: "blocked", reason: "host_clock_unavailable" } as const
    const changed = validateSnapshot(second.value, input.proposal, first.value)
      ?? hostClockCheck(second.value, clock2.value, clock1.value)
    if (changed) return { kind: "blocked", reason: changed } as const
    if (validateVerdict(decision, input.proposal, clock2.value) === null)
      return { kind: "blocked", reason: "expired_verdict" } as const
    if (kind === "veto") return { kind: "vetoed" } as const

    // Exactly-one reservation must be made by the actual durable host in a
    // future production slice. Fake tests prove the needed call order only.
    const reserved = yield* Effect.exit(input.reserve(decision))
    if (!Exit.isSuccess(reserved)) return { kind: "unknown" } as const
    if (!reserved.value) return { kind: "already_reserved" } as const

    const third = yield* Effect.exit(input.readCurrent())
    if (!Exit.isSuccess(third)) return { kind: "unknown" } as const
    const clock3 = yield* Effect.exit(input.readHostClock())
    if (!Exit.isSuccess(clock3)) return { kind: "unknown" } as const
    const final = validateSnapshot(third.value, input.proposal, first.value)
      ?? hostClockCheck(third.value, clock3.value, clock2.value)
    if (final || validateVerdict(decision, input.proposal, clock3.value) === null) {
      return { kind: "blocked", reason: final ?? "expired_after_reservation" } as const
    }
    const invoked = yield* Effect.exit(input.invokeFakeLeaf())
    if (!Exit.isSuccess(invoked)) return { kind: "unknown" } as const
    return { kind: "executed" } as const
  })
}
