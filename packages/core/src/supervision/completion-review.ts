/**
 * T11 experimental LAB review of an EXACT finished worker candidate.
 *
 * The private V1 finalizer supplies canonical evidence; synthetic lab
 * callers are retained for contract tests. Do not advertise completionReview
 * until authenticated consent, correction and override are integrated.
 * Ordinary CSM enable or a Goal-focused Session never grants consent.
 * No automatic continuation,
 * Goal state changes, tool execution, or synthetic user turns are performed.
 *
 * The caller must supply a host-observed terminal assistant identity, latest
 * promoted human-user sequence and worker execution owner. All fields are
 * reread after the bounded auditor response; the model never supplies an
 * anchor, Session ID, evidence identity, owner or consent.
 */
import { createHash } from "node:crypto"
import { Effect, Exit } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { SessionID } from "@opencode-ai/schema/session-id"
import { materializeDecision, samePair } from "./decision"
import type { Interface as Repository } from "./repository"
import type { SessionExecutionOwner } from "../session/execution-owner"
import type { CompletionEvidenceAddress } from "./completion-evidence"

export interface HostCompletionCandidate {
  readonly explicitReviewOptIn: boolean
  readonly objective: string
  readonly acceptanceCriteria: readonly string[]
  readonly userState: "running" | "stop_requested" | "paused" | "stopped"
  readonly goalFocus: "clear" | "focused" | "unavailable"
  /** GoalAutomation reservation is a separate durable owner, even if Focus is briefly absent. */
  readonly goalAuditReserved: boolean
  /** Frozen at physical worker-attempt creation; never inferred from today's pair. */
  readonly epochAtAttemptStart: number
  readonly objectiveRevisionAtAttemptStart: number
  readonly consentRevisionAtAttemptStart: number
  /** Host source: worker root and actual successful physical provider attempt. */
  readonly workerRootMessageID: string
  readonly assistantMessageID: string
  readonly attemptID: string
  readonly execution: { readonly ownerID: string; readonly generation: number }
  readonly sequence: number
  readonly expectedLatestHumanSeq: number
  readonly finishReason: string
  readonly processorResult: "continue" | "compact" | "stop"
  readonly hasError: boolean
  readonly hasPendingHostToolCalls: boolean
  /** SHA-256 digest computed by host from canonical final assistant material. */
  readonly finalContentDigest: string
  /** Only factual host-issued, currently visible evidence refs. */
  readonly evidenceRefs: readonly string[]
  readonly completeEvidence: boolean
}

export interface CompletionOffer {
  readonly candidateID: string
  readonly objective: string
  readonly acceptanceCriteria: readonly string[]
  readonly assistantMessageID: string
  readonly finalContentDigest: string
  readonly evidenceRefs: readonly string[]
  readonly frontier: Supervision.Frontier
}

export type CompletionResult =
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "reviewed"; readonly objection: boolean; readonly decisionID: Supervision.DecisionID }
  | { readonly kind: "already_reviewed"; readonly decisionID: Supervision.DecisionID }

type Snapshot = { readonly pair: Supervision.Pair; readonly candidate: HostCompletionCandidate }

const utf8 = new TextEncoder()
const bounds = (str: string, max: number) =>
  typeof str === "string" && str.trim().length > 0 && utf8.encode(str).length <= max
const hex = /^[0-9a-f]{64}$/
const equals = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
const validCandidate = (c: HostCompletionCandidate): string | null => {
  if (c.explicitReviewOptIn !== true) return "completion_review_not_opted_in"
  if (c.goalFocus !== "clear") return c.goalFocus === "focused" ? "focused_goal_owns_completion" : "goal_focus_unavailable"
  if (c.goalAuditReserved) return "goal_automation_owns_completion"
  if (c.userState !== "running") return "user_stop_or_pause"
  if (c.processorResult !== "continue" || c.hasError || c.hasPendingHostToolCalls ||
    !bounds(c.finishReason, 64) ||
    ["tool-calls", "unknown", "content-filter", "error", "length"].includes(c.finishReason))
    return "not_successful_terminal_worker_completion"
  if (!bounds(c.objective, 8192) || !c.acceptanceCriteria.length ||
    c.acceptanceCriteria.length > 8 ||
    c.acceptanceCriteria.some((criterion) => !bounds(criterion, 1024)))
    return "objective_or_acceptance_criteria_missing"
  if (!bounds(c.workerRootMessageID, 128) || !c.workerRootMessageID.startsWith("msg") ||
    !bounds(c.assistantMessageID, 128) || !c.assistantMessageID.startsWith("msg") ||
    !bounds(c.attemptID, 256) ||
    !Number.isSafeInteger(c.epochAtAttemptStart) || c.epochAtAttemptStart < 1 ||
    !Number.isSafeInteger(c.objectiveRevisionAtAttemptStart) || c.objectiveRevisionAtAttemptStart < 1 ||
    !Number.isSafeInteger(c.consentRevisionAtAttemptStart) || c.consentRevisionAtAttemptStart < 1 ||
    !bounds(c.execution.ownerID, 256) ||
    !Number.isSafeInteger(c.execution.generation) || c.execution.generation < 1 ||
    !Number.isSafeInteger(c.sequence) || c.sequence < 1 ||
    !Number.isSafeInteger(c.expectedLatestHumanSeq) || c.expectedLatestHumanSeq < 0 ||
    !hex.test(c.finalContentDigest))
    return "invalid_physical_completion_identity"
  if (!c.completeEvidence || !c.evidenceRefs.length || c.evidenceRefs.length > 8 ||
    new Set(c.evidenceRefs).size !== c.evidenceRefs.length ||
    c.evidenceRefs.some((ref) => !bounds(ref, 256)))
    return "completion_evidence_incomplete"
  return null
}

const samePhysicalCompletion = (a: HostCompletionCandidate, b: HostCompletionCandidate) =>
  a.explicitReviewOptIn === b.explicitReviewOptIn &&
  a.objective === b.objective &&
  equals(a.acceptanceCriteria, b.acceptanceCriteria) &&
  a.userState === b.userState && a.goalFocus === b.goalFocus &&
  a.goalAuditReserved === b.goalAuditReserved &&
  a.epochAtAttemptStart === b.epochAtAttemptStart &&
  a.objectiveRevisionAtAttemptStart === b.objectiveRevisionAtAttemptStart &&
  a.consentRevisionAtAttemptStart === b.consentRevisionAtAttemptStart &&
  a.workerRootMessageID === b.workerRootMessageID &&
  a.assistantMessageID === b.assistantMessageID && a.attemptID === b.attemptID &&
  a.execution.ownerID === b.execution.ownerID && a.execution.generation === b.execution.generation &&
  a.sequence === b.sequence &&
  a.expectedLatestHumanSeq === b.expectedLatestHumanSeq &&
  a.finishReason === b.finishReason && a.processorResult === b.processorResult &&
  a.hasError === b.hasError && a.hasPendingHostToolCalls === b.hasPendingHostToolCalls &&
  a.finalContentDigest === b.finalContentDigest &&
  equals(a.evidenceRefs, b.evidenceRefs) && a.completeEvidence === b.completeEvidence

/**
 * A model can only choose "observe" or "object_completion" from the
 * host-bounded offer. Persist the read-only verdict for inspection, never
 * convert it to an automatic worker turn. The identical physical candidate
 * has a deterministic decision ID, so restarts/re-invocations do not create
 * duplicate receipts or repeated auditor inference.
 */
export function reviewCompletionCandidate(input: {
  readonly scope: Supervision.Scope
  readonly repository: Pick<Repository, "current" | "receipt" | "reserveCompletionReview" | "recordDecision" | "currentCompletionConsent"> &
    Partial<Pick<Repository, "recordCompletionFailure">>
  readonly executionOwner: Pick<SessionExecutionOwner.Interface, "snapshot">
  readonly readHost: () => Effect.Effect<HostCompletionCandidate, unknown>
  /** V1 terminal evidence must be checked atomically at reservation/settlement. */
  readonly canonicalAddress?: CompletionEvidenceAddress
  readonly review: (offer: CompletionOffer) => Effect.Effect<unknown, unknown>
}): Effect.Effect<CompletionResult> {
  const current = () => Effect.gen(function* () {
    const [pair, owner, candidate] = yield* Effect.all([
      input.repository.current(input.scope),
      input.executionOwner.snapshot(SessionID.make(input.scope.workerSessionID)),
      input.readHost(),
    ])
    if (!pair?.enabled || pair.policy.tier !== "guidance" ||
      !pair.auditorSessionID || pair.auditorSessionID === input.scope.workerSessionID)
      return { ok: false as const, reason: "no_eligible_supervision_pair" }
    const issue = validCandidate(candidate)
    if (issue) return { ok: false as const, reason: issue }
    if (input.canonicalAddress &&
      (input.canonicalAddress.workerSessionID !== input.scope.workerSessionID ||
        input.canonicalAddress.assistantMessageID !== candidate.assistantMessageID ||
        !equals(candidate.evidenceRefs, ["csm_final_" + candidate.finalContentDigest])))
      return { ok: false as const, reason: "canonical_completion_witness_mismatch" }
    if (candidate.epochAtAttemptStart !== pair.key.epoch ||
      candidate.objectiveRevisionAtAttemptStart !== pair.objectiveRevision)
      return { ok: false as const, reason: "completion_candidate_stale_epoch_or_objective" }
    if (!owner.ownerID || owner.ownerID !== candidate.execution.ownerID ||
      owner.generation !== candidate.execution.generation ||
      owner.interruptGeneration !== undefined || owner.recoveryOwnerID !== undefined)
      return { ok: false as const, reason: "worker_execution_owner_stale_or_stopped" }
    const consent = yield* input.repository.currentCompletionConsent(
      input.scope,
      candidate.workerRootMessageID as Supervision.Frontier["workerRootMessageID"],
    )
    if (!consent)
      return { ok: false as const, reason: "completion_consent_missing_or_stale" }
    if (consent.grantRevision !== candidate.consentRevisionAtAttemptStart ||
      consent.grantRevision > pair.revision)
      return { ok: false as const, reason: "completion_consent_revision_changed" }
    if (consent.epoch !== pair.key.epoch || consent.objectiveRevision !== pair.objectiveRevision ||
      consent.humanAdmittedSeq !== candidate.expectedLatestHumanSeq ||
      consent.objective !== candidate.objective || !equals(consent.acceptanceCriteria, candidate.acceptanceCriteria))
      return { ok: false as const, reason: "completion_consent_witness_mismatch" }
    return { ok: true as const, value: { pair, candidate } }
  })
  return Effect.gen(function* () {
    const firstExit = yield* Effect.exit(current())
    if (!Exit.isSuccess(firstExit)) return { kind: "unavailable", reason: "host_completion_state_unavailable" } as const
    if (!firstExit.value.ok) return { kind: "blocked", reason: firstExit.value.reason } as const
    const initial: Snapshot = firstExit.value.value
    const c = initial.candidate
    const frontier: Supervision.Frontier = {
      ...initial.pair.key,
      objectiveRevision: initial.pair.objectiveRevision,
      workerRootMessageID: c.workerRootMessageID as Supervision.Frontier["workerRootMessageID"],
      executionGeneration: c.execution.generation, attemptID: c.attemptID, sequence: c.sequence,
    }
    // Candidate key excludes model output, uses canonical host facts only. A
    // restart cannot generate a new objection to the same physical finalization.
    const digest = createHash("sha256").update(JSON.stringify({
      pair: initial.pair.key, revision: initial.pair.objectiveRevision,
      capturedEpoch: c.epochAtAttemptStart,
      capturedObjectiveRevision: c.objectiveRevisionAtAttemptStart,
      owner: c.execution, root: c.workerRootMessageID,
      assistant: c.assistantMessageID, attempt: c.attemptID,
      seq: c.sequence, userSeq: c.expectedLatestHumanSeq,
      digest: c.finalContentDigest, objective: c.objective,
      acceptance: c.acceptanceCriteria, finish: c.finishReason,
      processorResult: c.processorResult, hasError: c.hasError,
      pendingHostTools: c.hasPendingHostToolCalls,
      evidenceRefs: c.evidenceRefs, completeEvidence: c.completeEvidence,
    })).digest("hex")
    const decisionID = Supervision.DecisionID.make("csd_" + digest.slice(0, 32))
    const prior = yield* Effect.exit(input.repository.receipt(input.scope, decisionID))
    if (!Exit.isSuccess(prior)) return { kind: "unavailable", reason: "existing_completion_receipt_unavailable" } as const
    if (prior.value) return { kind: "already_reviewed", decisionID } as const

    // The receipt alone does NOT serialize concurrent model inference. Reserve
    // the single remote review right durably BEFORE calling the auditor.
    // A lost COMMIT response, process crash or overlapping invocation must
    // NEVER cause a second model request for the same candidate identity.
    const candidateKey = "csm_completion_" + digest.slice(0, 32)
    const reserved = yield* input.repository.reserveCompletionReview({
      scope: input.scope, key: initial.pair.key,
      objectiveRevision: initial.pair.objectiveRevision,
      expectedRevision: initial.pair.revision,
      consentRevisionAtAttemptStart: c.consentRevisionAtAttemptStart,
      ...(input.canonicalAddress ? { canonicalEvidence: { ...input.canonicalAddress, digest: c.finalContentDigest } } : {}),
      candidateKey, decisionID, execution: c.execution, anchor: frontier,
    }).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
      Effect.catchDefect(() => Effect.succeed(false)),
    )
    if (!reserved) {
      // The other caller may already have settled its receipt. Check once,
      // but never turn an unconfirmed claim into replay authority.
      const existing = yield* Effect.exit(input.repository.receipt(input.scope, decisionID))
      if (Exit.isSuccess(existing) && existing.value)
        return { kind: "already_reviewed", decisionID } as const
      return { kind: "unavailable", reason: "completion_review_reserved_or_unknown" } as const
    }
    // Only the caller that successfully reserved can settle a known failure.
    // Never turn an ambiguous reservation/receipt acknowledgment into a
    // known failure. Unknown durable outcomes remain non-replayable.
    const markFailure = (reason: Parameters<Repository["recordCompletionFailure"]>[0]["reason"]) =>
      input.repository.recordCompletionFailure
        ? Effect.exit(input.repository.recordCompletionFailure({
            scope: input.scope, decisionID, candidateKey, reason,
            execution: c.execution, expectedRevision: initial.pair.revision,
          })).pipe(Effect.asVoid)
        : Effect.void
    // A durable claim authorizes at most one request, not stale consent.
    // The reservation may have completed after host/Goal/owner state changed.
    const beforeReview = yield* Effect.exit(current())
    if (!Exit.isSuccess(beforeReview)) return { kind: "unavailable", reason: "host_completion_state_unavailable" } as const
    if (!beforeReview.value.ok || !samePair(beforeReview.value.value.pair.key, initial.pair.key) ||
      beforeReview.value.value.pair.revision !== initial.pair.revision ||
      beforeReview.value.value.pair.objectiveRevision !== initial.pair.objectiveRevision ||
      !samePhysicalCompletion(beforeReview.value.value.candidate, c)) {
      yield* markFailure("completion_superseded")
      return { kind: "blocked", reason: "completion_superseded_before_review" } as const
    }
    const offer: CompletionOffer = {
      candidateID: candidateKey,
      objective: c.objective, acceptanceCriteria: c.acceptanceCriteria,
      assistantMessageID: c.assistantMessageID,
      finalContentDigest: c.finalContentDigest,
      evidenceRefs: c.evidenceRefs, frontier,
    }
    const report = yield* Effect.exit(Effect.suspend(() => input.review(offer)).pipe(Effect.timeout("3 seconds")))
    if (!Exit.isSuccess(report)) {
      yield* markFailure("completion_auditor_unavailable")
      return { kind: "unavailable", reason: "completion_auditor_unavailable" } as const
    }
    const materialized = materializeDecision(report.value, {
      anchor: frontier, evidenceRefs: c.evidenceRefs, offeredActions: [],
      allowed: ["observe", "object_completion"],
    }, Date.now(), decisionID)
    if (!materialized.ok) {
      yield* markFailure("completion_verdict_invalid")
      return { kind: "blocked", reason: materialized.reason } as const
    }

    const finalExit = yield* Effect.exit(current())
    if (!Exit.isSuccess(finalExit)) return { kind: "unavailable", reason: "host_completion_state_unavailable" } as const
    if (!finalExit.value.ok || !samePair(finalExit.value.value.pair.key, initial.pair.key) ||
      finalExit.value.value.pair.revision !== initial.pair.revision ||
      finalExit.value.value.pair.objectiveRevision !== initial.pair.objectiveRevision ||
      !samePhysicalCompletion(finalExit.value.value.candidate, c)) {
      yield* markFailure("completion_superseded")
      return { kind: "blocked", reason: "completion_superseded_during_review" } as const
    }
    const recorded = yield* Effect.exit(input.repository.recordDecision(
      input.scope, materialized.value,
      { execution: c.execution, expectedRevision: initial.pair.revision, candidateKey },
    ))
    if (!Exit.isSuccess(recorded)) return { kind: "unavailable", reason: "completion_receipt_unknown" } as const
    return {
      kind: "reviewed", objection: materialized.value.kind === "object_completion",
      decisionID,
    } as const
  })
}
