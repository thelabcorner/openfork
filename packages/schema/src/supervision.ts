export * as Supervision from "./supervision"

import { Schema } from "effect"
import { ascending } from "./identifier"
import { Model } from "./model"
import { ProjectID } from "./project-id"
import { NonNegativeInt, PositiveInt, statics } from "./schema"
import { SessionID } from "./session-id"
import { SessionMessage } from "./session-message"
import { WorkspaceID } from "./workspace-id"

export const ID = Schema.String.check(Schema.isStartsWith("csm_"), Schema.isMaxLength(80)).pipe(
  Schema.brand("Supervision.ID"),
  statics((schema) => ({ create: () => schema.make("csm_" + ascending()) })),
)
export type ID = typeof ID.Type
export const DecisionID = Schema.String.check(Schema.isStartsWith("csd_"), Schema.isMaxLength(80)).pipe(
  Schema.brand("Supervision.DecisionID"),
  statics((schema) => ({ create: () => schema.make("csd_" + ascending()) })),
)
export type DecisionID = typeof DecisionID.Type

const bounded = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))
const opaque = bounded(256)
const reason = bounded(1024)
const guidance = bounded(4096)
const evidenceRefs = Schema.Array(opaque)
export const Tier = Schema.Literals(["guidance", "enforced"]).annotate({ identifier: "Supervision.Tier" })
export type Tier = typeof Tier.Type
/** Desired policy, NOT evidence of route availability, consent or live ownership. */
export const Policy = Schema.Struct({
  tier: Tier,
  model: Model.Ref,
  allowCrossRoute: Schema.Boolean,
})
export type Policy = typeof Policy.Type
export const Scope = Schema.Struct({
  workerSessionID: SessionID,
  projectID: ProjectID,
  workspaceID: Schema.NullOr(WorkspaceID),
  directory: bounded(4096),
}).annotate({ identifier: "Supervision.Scope" })
export type Scope = typeof Scope.Type
export const PairKey = Schema.Struct({
  workerSessionID: SessionID,
  supervisionID: ID,
  epoch: PositiveInt,
}).annotate({ identifier: "Supervision.PairKey" })
export type PairKey = typeof PairKey.Type
export const Frontier = Schema.Struct({
  ...PairKey.fields,
  objectiveRevision: PositiveInt,
  workerRootMessageID: SessionMessage.ID,
  executionGeneration: PositiveInt,
  attemptID: opaque,
  sequence: PositiveInt,
}).annotate({ identifier: "Supervision.Frontier" })
export type Frontier = typeof Frontier.Type
export const Coverage = Schema.Struct({
  producedThrough: NonNegativeInt,
  relayedThrough: NonNegativeInt,
  observedThrough: NonNegativeInt,
  reviewedThrough: NonNegativeInt,
  gap: Schema.optionalKey(Schema.Struct({ from: PositiveInt, to: PositiveInt })),
  availableReasoning: Schema.Literals(["exposed", "summary", "unavailable"]),
  bytes: NonNegativeInt,
}).annotate({ identifier: "Supervision.Coverage" })
export type Coverage = typeof Coverage.Type

export function validateCoverage(raw: unknown): boolean {
  const decoded = Schema.decodeUnknownOption(Coverage)(raw, { onExcessProperty: "error" })
  if (decoded._tag !== "Some") return false
  const coverage = decoded.value
  return coverage.producedThrough >= coverage.relayedThrough &&
    coverage.relayedThrough >= coverage.observedThrough &&
    coverage.observedThrough >= coverage.reviewedThrough &&
    (!coverage.gap || coverage.gap.from <= coverage.gap.to)
}
export const ActionKey = Schema.Struct({
  ...Frontier.fields,
  callID: opaque,
  leaf: opaque,
  argsDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  proposalNonce: opaque,
}).annotate({ identifier: "Supervision.ActionKey" })
export type ActionKey = typeof ActionKey.Type

export const Confidence = Schema.Literals(["low", "medium", "high"]).annotate({ identifier: "Supervision.Confidence" })
export type Confidence = typeof Confidence.Type
const Report = { confidence: Confidence, reason, evidenceRefs }
const DecisionBase = { id: DecisionID, anchor: Frontier, ...Report }
const proposal = {
  targetID: opaque,
}
export const ModelDecision = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("observe"), ...Report }),
  Schema.Struct({ kind: Schema.Literals(["advise", "steer", "interrupt", "object_completion", "escalate"]), ...Report, guidance }),
  Schema.Struct({ kind: Schema.Literals(["approve_action", "veto"]), ...Report, ...proposal }),
]).annotate({ identifier: "Supervision.ModelDecision" })
export type ModelDecision = typeof ModelDecision.Type

/** Host materializes the anchor and action, never the model. */
export const Decision = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("observe"), ...DecisionBase }),
  Schema.Struct({ kind: Schema.Literals(["advise", "steer", "interrupt", "object_completion", "escalate"]), ...DecisionBase, guidance }),
  Schema.Struct({ kind: Schema.Literals(["approve_action", "veto"]), ...DecisionBase, action: ActionKey, expiresAt: PositiveInt }),
]).annotate({ identifier: "Supervision.Decision" })
export type Decision = typeof Decision.Type

export const Disposition = Schema.Literals([
  "issued", "admitted", "applied", "acknowledged", "superseded", "rejected", "expired", "unknown",
]).annotate({ identifier: "Supervision.Disposition" })
export type Disposition = typeof Disposition.Type
export const Pair = Schema.Struct({
  key: PairKey,
  scope: Scope,
  auditorSessionID: Schema.NullOr(SessionID),
  enabled: Schema.Boolean,
  revision: PositiveInt,
  objectiveRevision: PositiveInt,
  policy: Policy,
  createdAt: NonNegativeInt,
  updatedAt: NonNegativeInt,
}).annotate({ identifier: "Supervision.Pair" })
export type Pair = typeof Pair.Type
export const Receipt = Schema.Struct({
  decision: Decision,
  disposition: Disposition,
  detail: Schema.NullOr(reason),
  createdAt: NonNegativeInt,
  updatedAt: NonNegativeInt,
}).annotate({ identifier: "Supervision.Receipt" })
export type Receipt = typeof Receipt.Type

export const StatusPhase = Schema.Literals(["disabled", "starting", "observing", "reviewing", "degraded", "intervention_pending", "held", "paused", "recovery", "unknown"]).annotate({ identifier: "Supervision.StatusPhase" })
export type StatusPhase = typeof StatusPhase.Type
export const DecisionDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(Schema.brand("Supervision.DecisionDigest"))
export type DecisionDigest = typeof DecisionDigest.Type
export const ReviewKey = Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(512)).pipe(Schema.brand("Supervision.ReviewKey"))
export type ReviewKey = typeof ReviewKey.Type
/** Exact candidate-scoped review evidence, NOT a certificate of task success.
 * A reserved claim without a receipt never proves a live auditor or completion. */
export const CompletionStatus = Schema.Struct({
  state: Schema.Literals(["not_armed", "not_reviewed", "stale", "review_pending", "outcome_unknown", "unavailable",
    "no_objection", "objected", "operator_ended"]),
  rootMessageID: Schema.NullOr(SessionMessage.ID),
  assistantMessageID: Schema.NullOr(SessionMessage.ID),
  decisionID: Schema.NullOr(DecisionID),
  correction: Schema.Literals(["none", "queued", "promoted", "revoked", "unknown"]),
  allowOneCorrection: Schema.Boolean,
  reason: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  independentTaskProof: Schema.Literal(false),
}).annotate({ identifier: "Supervision.CompletionStatus" })
export type CompletionStatus = typeof CompletionStatus.Type
export const Status = Schema.Struct({
  pair: Pair,
  phase: StatusPhase,
  capabilities: Schema.Struct({ observe: Schema.Boolean, softSteer: Schema.Boolean, hardSteer: Schema.Boolean, enforce: Schema.Boolean, completionReview: Schema.Boolean }),
  coverage: Schema.NullOr(Coverage),
  latestDecision: Schema.NullOr(Decision),
  latestDisposition: Schema.NullOr(Disposition),
  blocked: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  cursor: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  completion: Schema.optionalKey(CompletionStatus),
}).annotate({ identifier: "Supervision.Status" })
export type Status = typeof Status.Type