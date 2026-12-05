/**
 * T10 host-owned exact-action admission for a single controlled leaf.
 *
 * This is an isolated integration seam, not a general tool gateway. It is not
 * installed in SessionTools or nested Code/MCP; production enable(enforced)
 * still rejects. Never expose this function as a model tool. The model sees
 * only an opaque offered targetID, NOT the ActionKey, owner or arguments.
 *
 * The real executable leaf is supplied by the host. It must independently
 * own human permissions, abort/Stop priority, and side effects. The final
 * source read is a conservative witness, not proof of linearizability with a
 * future operator cancellation that races actual external I/O.
 */
import { randomUUID } from "node:crypto"
import { Effect, Exit } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { materializeDecision, samePair } from "@opencode-ai/core/supervision/decision"
import type { Interface as Repository, InterruptExecutionFence } from "@opencode-ai/core/supervision/repository"
import { digestCanonicalArgs } from "./action-canonical"

export interface HostActionWitness {
  /** Host-minted exact proposal. No model may supply or override this. */
  readonly action: Supervision.ActionKey
  readonly execution: InterruptExecutionFence
  readonly normalizedArgs: unknown
  readonly currentRootMessageID: string
  readonly currentAttemptID: string
  readonly currentCallID: string
  readonly currentLeaf: string
  readonly producedThrough: number
  readonly evidenceRefs: readonly string[]
  readonly userState: "running" | "stopped" | "paused" | "stop_requested"
  readonly humanPermission: "allowed" | "denied" | "unknown"
  readonly highImpactConsented: boolean
  /** Independently audited host route inventory, not a model suggestion. */
  readonly route: "direct_host_write" | "unsupported"
  readonly supportedLeaf: boolean
  readonly now: number
}

export type ActionGateOutcome =
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "vetoed" }
  | { readonly kind: "executed" }
  | { readonly kind: "already_reserved" }
  | { readonly kind: "unknown" }

type Snapshot = {
  readonly pair: Supervision.Pair
  readonly host: HostActionWitness
}

function sameActionKey(a: Supervision.ActionKey, b: Supervision.ActionKey): boolean {
  return a.workerSessionID === b.workerSessionID && a.supervisionID === b.supervisionID &&
    a.epoch === b.epoch && a.objectiveRevision === b.objectiveRevision &&
    a.workerRootMessageID === b.workerRootMessageID &&
    a.executionGeneration === b.executionGeneration &&
    a.attemptID === b.attemptID && a.sequence === b.sequence &&
    a.callID === b.callID && a.leaf === b.leaf &&
    a.argsDigest === b.argsDigest && a.proposalNonce === b.proposalNonce
}
function check(snapshot: Snapshot, scope: Supervision.Scope, prior?: Snapshot): string | null {
  const { pair, host } = snapshot
  const action = host.action
  if (!pair.enabled || pair.policy.tier !== "enforced" ||
    !pair.auditorSessionID || pair.auditorSessionID === scope.workerSessionID ||
    !samePair(pair.key, action) || pair.objectiveRevision !== action.objectiveRevision ||
    pair.scope.workerSessionID !== scope.workerSessionID ||
    pair.scope.projectID !== scope.projectID || pair.scope.workspaceID !== scope.workspaceID ||
    pair.scope.directory !== scope.directory) return "pair_or_scope_not_enforceable"
  if (!host.highImpactConsented) return "no_high_impact_consent"
  if (host.route !== "direct_host_write" || host.currentLeaf !== "write" ||
    !host.supportedLeaf || action.leaf !== "write") return "unsupported_leaf_route"
  if (!host.execution.ownerID || host.execution.generation !== action.executionGeneration ||
    host.currentRootMessageID !== action.workerRootMessageID ||
    host.currentAttemptID !== action.attemptID ||
    host.currentCallID !== action.callID ||
    host.producedThrough !== action.sequence) return "stale_action_frontier"
  if (host.userState !== "running") return "user_stop_or_pause"
  if (host.humanPermission !== "allowed") return "human_permission_denied_or_unknown"
  if (!host.evidenceRefs.length || host.evidenceRefs.length > 8 ||
    new Set(host.evidenceRefs).size !== host.evidenceRefs.length) return "untrusted_review_evidence"
  const digest = digestCanonicalArgs(host.normalizedArgs)
  if (!digest || digest !== action.argsDigest) return "normalized_args_changed"
  if (!Number.isSafeInteger(host.now) || host.now <= 0 ||
    Math.abs(Date.now() - host.now) > 1_000) return "stale_host_clock"
  if (prior && (!sameActionKey(prior.host.action, action) ||
    prior.pair.revision !== pair.revision ||
    prior.pair.auditorSessionID !== pair.auditorSessionID ||
    prior.host.execution.ownerID !== host.execution.ownerID ||
    prior.host.execution.generation !== host.execution.generation ||
    host.now < prior.host.now)) return "owner_or_target_changed"
  return null
}
export function applyHostActionGate(input: {
  readonly scope: Supervision.Scope
  readonly repository: Pick<Repository, "current" | "recordDecision" | "reserveAction" | "transition">
  readonly executionOwner: Pick<SessionExecutionOwner.Interface, "snapshot">
  /** Must independently refresh current physical attempt, Stop and permission. */
  readonly readHost: () => Effect.Effect<HostActionWitness, unknown>
  /** Returns only an untrusted bounded ModelDecision, never an ActionKey. */
  readonly review: (offeredTargetID: string) => Effect.Effect<unknown, unknown>
  /** Actual host leaf, never a model/tool-supplied callback in production. */
  readonly invokeLeaf: (canonicalArgs: unknown) => Effect.Effect<unknown, unknown>
  /** LAB-adapter no-op report: the host adapter pre-reads the leaf target and
   * reports a byte-identical no-op. When true, the gate refuses without
   * consuming a claim or recording `applied`. Production leaves report this
   * through their own pre-read; absent means unknown (proceed). */
  readonly isNoop?: () => boolean
}): Effect.Effect<ActionGateOutcome> {
  const current = () => Effect.gen(function* () {
    const [pair, owner, host] = yield* Effect.all([
      input.repository.current(input.scope),
      input.executionOwner.snapshot(SessionSchema.ID.make(input.scope.workerSessionID)),
      input.readHost(),
    ])
    if (!pair || !owner.ownerID || owner.ownerID !== host.execution.ownerID ||
      owner.generation !== host.execution.generation ||
      owner.interruptGeneration !== undefined ||
      owner.recoveryOwnerID !== undefined) {
      return yield* Effect.fail(new Error("authoritative_execution_owner_unavailable"))
    }
    return { pair, host }
  })
  return Effect.gen(function* () {
    const first = yield* Effect.exit(current())
    if (!Exit.isSuccess(first)) return { kind: "blocked", reason: "unavailable_authority" } as const
    const issue = check(first.value, input.scope)
    if (issue) return { kind: "blocked", reason: issue } as const
    const action = first.value.host.action
    // The strict digest validator proves args are bounded plain JSON before
    // this copy. Copy once so caller mutation cannot alter the executed bytes
    // after we re-check the final digest.
    let frozenArgs: unknown
    try { frozenArgs = JSON.parse(JSON.stringify(first.value.host.normalizedArgs)) }
    catch { return { kind: "blocked", reason: "unserializable_args" } as const }
    const offerID = "csm_target_" + randomUUID()
    const expiresAt = Date.now() + 3_000
    const { callID: _callID, leaf: _leaf, argsDigest: _argsDigest, proposalNonce: _nonce, ...frontier } = action
    const context = {
      anchor: frontier,
      evidenceRefs: first.value.host.evidenceRefs,
      offeredActions: [{ targetID: offerID, action, expiresAt }],
      allowed: ["approve_action", "veto"] as const,
    }
    const raw = yield* Effect.exit(input.review(offerID).pipe(Effect.timeout("3 seconds")))
    if (!Exit.isSuccess(raw)) return { kind: "blocked", reason: "auditor_unavailable" } as const
    const decoded = materializeDecision(raw.value, context, Date.now())
    if (!decoded.ok) return { kind: "blocked", reason: decoded.reason } as const
    const decision = decoded.value
    const afterReview = yield* Effect.exit(current())
    if (!Exit.isSuccess(afterReview)) return { kind: "blocked", reason: "unavailable_authority" } as const
    const reviewedIssue = check(afterReview.value, input.scope, first.value)
    if (reviewedIssue) return { kind: "blocked", reason: reviewedIssue } as const
    if (Date.now() >= expiresAt) return { kind: "blocked", reason: "review_expired" } as const
    const recorded = yield* Effect.exit(input.repository.recordDecision(input.scope, decision))
    if (!Exit.isSuccess(recorded)) return { kind: "unknown" } as const
    if (decision.kind === "veto") {
      // A veto does not claim a leaf. This is a negative, host-observed
      // decision, not authorization for a synthetic action.
      const denied = yield* Effect.exit(input.repository.transition({
        scope: input.scope, key: afterReview.value.pair.key,
        id: decision.id, expected: "issued", next: "rejected",
        detail: "host_blocked_exact_action",
      }))
      return Exit.isSuccess(denied) ? { kind: "vetoed" } as const : { kind: "unknown" } as const
    }
    if (decision.kind !== "approve_action") return { kind: "blocked", reason: "non_approval" } as const
    // Byte-identical no-op detection BEFORE reserving: a write that changes
    // nothing must not consume an exclusive physical claim or an `applied`
    // receipt. The host adapter pre-reads its leaf target and reports via
    // `isNoop`. Settle the recorded decision as rejected rather than leaving
    // a permanently pending "issued" approval with no possible effect.
    // A failed/ambiguous settlement is unknown, not silently cleared.
    if (input.isNoop?.()) {
      const settled = yield* Effect.exit(input.repository.transition({
        scope: input.scope, key: afterReview.value.pair.key,
        id: decision.id, expected: "issued", next: "rejected",
        detail: "host_noop_no_mutation",
      }))
      return Exit.isSuccess(settled)
        ? { kind: "blocked", reason: "noop_no_mutation" } as const
        : { kind: "unknown" } as const
    }
    const reserved = yield* input.repository.reserveAction({
      scope: input.scope, key: afterReview.value.pair.key,
      id: decision.id, action, execution: afterReview.value.host.execution,
    }).pipe(
      Effect.as({ kind: "reserved" as const }),
      Effect.catch((error) => Effect.succeed({
        kind: error.code === "conflict" ? "already_reserved" as const : "unknown" as const,
      })),
      Effect.catchDefect(() => Effect.succeed({ kind: "unknown" as const })),
    )
    if (reserved.kind !== "reserved") return reserved
    const final = yield* Effect.exit(current())
    if (!Exit.isSuccess(final)) return { kind: "unknown" } as const
    const finalIssue = check(final.value, input.scope, first.value)
    if (finalIssue || Date.now() >= expiresAt ||
      digestCanonicalArgs(frozenArgs) !== final.value.host.action.argsDigest) {
      return { kind: "blocked", reason: finalIssue ?? "expired_or_changed_after_reservation" } as const
    }
    // The actual host leaf must enforce its own final Stop/permission boundary.
    // No model-retry is permitted if its result is ambiguous.
    const executed = yield* Effect.exit(input.invokeLeaf(frozenArgs))
    if (!Exit.isSuccess(executed)) {
      // Once a physical claim has been reserved, a leaf error may mean
      // partial effects or an unobserved commit. Terminally poison the
      // issued receipt as UNKNOWN when storage is available: otherwise a
      // later direct issued->admitted settlement could fabricate success
      // for the failed invocation. Never retry the leaf or this transition.
      yield* Effect.exit(input.repository.transition({
        scope: input.scope, id: decision.id, key: final.value.pair.key,
        expected: "issued", next: "unknown",
        detail: "host_leaf_outcome_unconfirmed",
      }))
      return { kind: "unknown" } as const
    }
    const admitted = yield* Effect.exit(input.repository.transition({
      scope: input.scope, id: decision.id, key: final.value.pair.key,
      action, execution: final.value.host.execution,
      expected: "issued", next: "admitted",
      detail: "host leaf returned success; outcome evidence pending",
    }))
    if (!Exit.isSuccess(admitted)) return { kind: "unknown" } as const
    const applied = yield* Effect.exit(input.repository.transition({
      scope: input.scope, id: decision.id, key: final.value.pair.key,
      action, execution: final.value.host.execution,
      expected: "admitted", next: "applied",
      detail: "host leaf success confirmed",
    }))
    return Exit.isSuccess(applied) ? { kind: "executed" } as const : { kind: "unknown" } as const
  })
}
