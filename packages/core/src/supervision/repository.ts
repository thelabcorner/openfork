import { and, desc, eq, ne, isNull, isNotNull, lt, or, sql } from "drizzle-orm"
import { createHash } from "node:crypto"
import { Context, Effect, Layer, Schema } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { isSqliteBusy } from "../database/sqlite-busy"
import { WorkspaceTable } from "../control-plane/workspace.sql"
import { SessionMetadataOwnership } from "../session/metadata-ownership"
import { SessionTable, SessionInputTable, MessageTable } from "../session/sql"
import { MessageID } from "../v1/session"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { UserExecution, sameUserExecution } from "@opencode-ai/schema/session-input"
import { ProviderRouteIntentRuntime } from "../provider-route-intent"
import { SessionTurnProvenance } from "@opencode-ai/schema/session-turn-provenance"
import { decodeCompletionConsent, type CompletionConsent } from "./completion-consent"
import { readCanonicalCompletionEvidenceFrom, type CompletionEvidenceBinding } from "./completion-evidence"
import { readOperatorTaskFrom, displayableOperatorTask, queuedOperatorTaskDigest } from "./operator-task"
import { SessionExecutionOwnerTable } from "../session/execution-owner.sql"
import { GoalFocusTable, GoalAutomationTable } from "../goal/sql"
import { samePair, validateDecision } from "./decision"
import { SupervisionActionClaimTable as Claims, SupervisionCompletionReviewClaimTable as CompletionClaims, SupervisionDecisionTable as Decisions, SupervisionPairTable as Pairs } from "./sql"
import { exactActionDigest, physicalCallKey, sameExactAction, validateActionKey } from "./action-claim"
import { allowedInTier, allowedTransition } from "./state-machine"

export class RepositoryError extends Schema.TaggedErrorClass<RepositoryError>()("Supervision.RepositoryError", {
  code: Schema.Literals(["scope_mismatch", "unsupported_target", "stale", "disabled", "conflict", "invalid_decision", "invalid_transition", "consent_required", "feature_disabled", "storage_unavailable", "storage_unknown"]),
  reason: Schema.optionalKey(Schema.String),
}) {}
export type EnableInput = { readonly scope: Supervision.Scope; readonly policy: Supervision.Policy; readonly expectedRevision: number; readonly consent?: { readonly experimentalOptIn: boolean; readonly dataSharing: boolean } }
export type FenceInput = { readonly scope: Supervision.Scope; readonly key: Supervision.PairKey; readonly expectedRevision: number }
/** Only an authenticated explicit human control may call this internal grant.
 * No tool/model output or ordinary pair enable can authorize it. */
export type CompletionConsentGrantInput = FenceInput & {
  readonly rootMessageID: SessionMessage.ID
  readonly explicitOptIn: true
  readonly objective: string
  readonly acceptanceCriteria: readonly string[]
  readonly allowOneCorrection?: boolean
  readonly operatorTaskDigest?: string
}
export type CompletionConsentRevokeInput = FenceInput & { readonly rootMessageID: SessionMessage.ID }
/** Explicit end is a reduction of authority, not a successful audit verdict.
 * Host-only until a trusted operator-control producer is available. */
export type CompletionEndInput = CompletionConsentRevokeInput & {
  readonly decisionID: Supervision.DecisionID
  readonly explicitlyEnd: true
}
/** Private operator preview/commit contract. The digest is a stale-view fence,
 * NOT a bearer credential or proof of human interaction. Only the trusted
 * local operator producer may invoke applyCompletionControl. */
export type CompletionControlRequest = CompletionConsentRevokeInput & (
  | { readonly action: "grant"; readonly acceptanceCriteria: readonly string[]; readonly allowOneCorrection: boolean }
  | { readonly action: "revoke" }
  | { readonly action: "end"; readonly decisionID: Supervision.DecisionID }
)
export interface CompletionControlPreview {
  readonly action: CompletionControlRequest["action"]
  readonly scope: Supervision.Scope
  readonly key: Supervision.PairKey
  readonly revision: number
  readonly objectiveRevision: number
  readonly rootMessageID: SessionMessage.ID
  readonly humanAdmittedSeq: number
  readonly humanPromotedSeq: number | null
  readonly executionGeneration: number | null
  readonly model: Supervision.Policy["model"]
  readonly allowCrossRoute: boolean
  readonly task: string
  readonly taskDigest: string
  readonly objective: string
  readonly acceptanceCriteria: readonly string[]
  readonly allowOneCorrection: boolean
  readonly objection: { readonly decisionID: Supervision.DecisionID; readonly assistantMessageID: string; readonly finalDigest: string; readonly reason: string; readonly guidance: string } | null
  readonly digest: string
}
/** Native-confirmed new plain-text task. The host generates the root identity
 * before preview; the renderer never supplies admission provenance or a digest. */
export type StagedCompletionRequest = FenceInput & {
  readonly rootMessageID: SessionMessage.ID
  readonly task: string
  readonly acceptanceCriteria: readonly string[]
  readonly allowOneCorrection: boolean
}
export interface StagedCompletionPreview {
  readonly scope: Supervision.Scope
  readonly key: Supervision.PairKey
  readonly revision: number
  readonly objectiveRevision: number
  readonly rootMessageID: SessionMessage.ID
  readonly previousHumanSeq: number | null
  readonly previousTerminalDigest: string | null
  readonly executionGeneration: number | null
  readonly workerAgent: string
  readonly workerModel: NonNullable<typeof SessionTable.$inferSelect["model"]>
  readonly execution: UserExecution
  readonly reviewer: Supervision.Policy["model"]
  readonly allowCrossRoute: boolean
  readonly task: string
  readonly acceptanceCriteria: readonly string[]
  readonly allowOneCorrection: boolean
  readonly digest: string
}
export type TransitionInput = {
  readonly scope: Supervision.Scope; readonly id: Supervision.DecisionID; readonly key: Supervision.PairKey
  readonly expected: Supervision.Disposition; readonly next: Supervision.Disposition; readonly detail?: string
  /** Exact durable execution owner, mandatory for admitting an interrupt signal. */
  readonly execution?: InterruptExecutionFence
  /** Exact host-minted proposal is required on action admission/settlement. */
  readonly action?: Supervision.ActionKey
}
export type HistoryCursor = { readonly createdAt: number; readonly id: Supervision.DecisionID }
export type AdmissionReservationInput = { readonly scope: Supervision.Scope; readonly id: Supervision.DecisionID; readonly key: Supervision.PairKey }
/** Trusted active owner token from SessionExecutionOwner; never a model-provided field. */
export type InterruptExecutionFence = { readonly ownerID: string; readonly generation: number }
export type InterruptReservationInput = AdmissionReservationInput & { readonly execution: InterruptExecutionFence }
/** Completion verdicts require this host-held live owner and exact pair revision in the SAME write transaction. */
export type CompletionReviewFence = {
  readonly execution: InterruptExecutionFence
  readonly expectedRevision: number
  readonly candidateKey: string
}
export type CompletionReviewReservationInput = {
  readonly scope: Supervision.Scope
  readonly key: Supervision.PairKey
  readonly objectiveRevision: number
  readonly expectedRevision: number
  readonly consentRevisionAtAttemptStart: number
  /** Required by the V1 host finalizer. Omitted only in the synthetic LAB seam. */
  readonly canonicalEvidence?: CompletionEvidenceBinding
  readonly candidateKey: string
  readonly decisionID: Supervision.DecisionID
  readonly execution: InterruptExecutionFence
  readonly anchor: Supervision.Frontier
}
export type CompletionFailureInput = CompletionReviewFence & {
  readonly scope: Supervision.Scope
  readonly decisionID: Supervision.DecisionID
  readonly reason: NonNullable<typeof CompletionClaims.$inferSelect["failure_reason"]>
}
export type ActionReservationInput = InterruptReservationInput & { readonly action: Supervision.ActionKey }
/** Durable one-shot delivery claim. Not a provider or SessionInput admission receipt. */
export const ADMISSION_RESERVED_DETAIL = "host_admission_reserved" as const
/** Durable single-winner intent to signal a physical provider stop; never a cancellation/rollback receipt. */
export const INTERRUPT_RESERVED_DETAIL = "host_interrupt_signal_reserved" as const
/** One-time exclusive physical leaf dispatch intent, not proof of applied effects. */
export const ACTION_RESERVED_DETAIL = "host_action_leaf_reserved" as const
export interface Interface {
  readonly current: (scope: Supervision.Scope) => Effect.Effect<Supervision.Pair | undefined, RepositoryError>
  readonly enable: (input: EnableInput) => Effect.Effect<Supervision.Pair, RepositoryError>
  readonly disable: (input: FenceInput) => Effect.Effect<Supervision.Pair, RepositoryError>
  readonly amendObjective: (input: FenceInput) => Effect.Effect<Supervision.Pair, RepositoryError>
  readonly grantCompletionConsent: (input: CompletionConsentGrantInput) => Effect.Effect<Supervision.Pair, RepositoryError>
  readonly revokeCompletionConsent: (input: CompletionConsentRevokeInput) => Effect.Effect<Supervision.Pair, RepositoryError>
  readonly endDespiteCompletionObjection: (input: CompletionEndInput) => Effect.Effect<Supervision.Pair, RepositoryError>
  readonly previewCompletionControl: (input: CompletionControlRequest) => Effect.Effect<CompletionControlPreview, RepositoryError>
  readonly applyCompletionControl: (input: CompletionControlRequest, digest: string) => Effect.Effect<Supervision.Pair, RepositoryError>
  readonly previewStagedCompletion: (input: StagedCompletionRequest) => Effect.Effect<StagedCompletionPreview, RepositoryError>
  readonly currentCompletionConsent: (scope: Supervision.Scope, rootMessageID: SessionMessage.ID) => Effect.Effect<CompletionConsent | undefined, RepositoryError>
  readonly bindAuditor: (input: FenceInput & { auditorSessionID: NonNullable<Supervision.Pair["auditorSessionID"]> }) => Effect.Effect<Supervision.Pair, RepositoryError>
  /** Durable single-winner intent BEFORE invoking an independently routed completion auditor. */
  readonly reserveCompletionReview: (input: CompletionReviewReservationInput) => Effect.Effect<void, RepositoryError>
  readonly recordCompletionFailure: (input: CompletionFailureInput) => Effect.Effect<void, RepositoryError>
  readonly recordDecision: (scope: Supervision.Scope, decision: unknown, completionFence?: CompletionReviewFence) => Effect.Effect<Supervision.Receipt, RepositoryError>
  /** Atomic delivery claim: exactly one caller may invoke the host admission callback. */
  readonly reserveAdmission: (input: AdmissionReservationInput) => Effect.Effect<Supervision.Receipt, RepositoryError>
  /** High-impact one-shot stop intent. Currently unreachable through normal enable(enforced) policy. */
  readonly reserveInterrupt: (input: InterruptReservationInput) => Effect.Effect<Supervision.Receipt, RepositoryError>
  /** Host-only per-call CAS. Another decision cannot authorize the same physical callID. */
  readonly reserveAction: (input: ActionReservationInput) => Effect.Effect<Supervision.Receipt, RepositoryError>
  readonly transition: (input: TransitionInput) => Effect.Effect<Supervision.Receipt, RepositoryError>
  readonly receipt: (scope: Supervision.Scope, id: Supervision.DecisionID) => Effect.Effect<Supervision.Receipt | undefined, RepositoryError>
  readonly history: (scope: Supervision.Scope, limit: number, before?: HistoryCursor) => Effect.Effect<readonly Supervision.Receipt[], RepositoryError>
  /** Durable status projection only; never evidence of live attachment or execution. */
  readonly status: (scope: Supervision.Scope) => Effect.Effect<Supervision.Status | undefined, RepositoryError>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/core/SupervisionRepository") {}

type Tx = Pick<Database.DatabaseShape, "select" | "insert" | "update">
type PairRow = typeof Pairs.$inferSelect
type DecisionRow = typeof Decisions.$inferSelect
const failure = (code: RepositoryError["code"], reason?: string) =>
  new RepositoryError({ code, ...(reason === undefined ? {} : { reason }) })
export function mapRepositoryError(error: unknown): RepositoryError {
  if (error instanceof RepositoryError) return error
  if (error !== null && typeof error === "object") {
    const tagged = error as { readonly _tag?: unknown; readonly code?: unknown }
    if (tagged._tag === "SqlError" && (tagged.code === "DatabaseOpenError" || tagged.code === "MigrationError")) {
      return failure("storage_unavailable", String(tagged.code))
    }
  }
  if (isSqliteBusy(error)) return failure("storage_unavailable", "sqlite_busy")
  return failure("storage_unknown")
}
const storageError = (error: unknown) => mapRepositoryError(error)
const sameScope = (a: Supervision.Scope, b: Supervision.Scope) =>
  a.workerSessionID === b.workerSessionID && a.projectID === b.projectID &&
  a.workspaceID === b.workspaceID && a.directory === b.directory
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const keyOf = (row: PairRow): Supervision.PairKey => ({
  workerSessionID: row.worker_session_id, supervisionID: row.supervision_id, epoch: row.epoch,
})
const validRevision = (revision: number) => Number.isSafeInteger(revision) && revision >= 0
const validDetail = (detail: string | null) => detail === null ||
  (detail.trim().length > 0 && new TextEncoder().encode(detail).length <= 1024)
const hydratePair = (row: PairRow) => Effect.try({
  try: () => Schema.decodeUnknownSync(Supervision.Pair)({
    key: keyOf(row), scope: row.scope, auditorSessionID: row.auditor_session_id,
    enabled: row.enabled, revision: row.revision, objectiveRevision: row.objective_revision,
    policy: row.policy, createdAt: row.created_at, updatedAt: row.updated_at,
  }, { onExcessProperty: "error" }),
  catch: () => failure("storage_unknown", "invalid_stored_pair"),
})
const hydrateReceipt = (row: DecisionRow) => Effect.gen(function* () {
  const validated = validateDecision(row.decision)
  if (!validated.ok || validated.value.id !== row.id || validated.value.anchor.supervisionID !== row.supervision_id ||
    validated.value.anchor.epoch !== row.epoch || validated.value.anchor.objectiveRevision !== row.objective_revision ||
    !validDetail(row.detail)) return yield* failure("storage_unknown", "invalid_stored_decision")
  return yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Supervision.Receipt)({
      decision: validated.value, disposition: row.disposition, detail: row.detail,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }, { onExcessProperty: "error" }),
    catch: () => failure("storage_unknown", "invalid_stored_receipt"),
  })
})

/** Scope is a host-supplied, already-authorized location fence, not a grant.
 * All reads/mutations revalidate against the real Session row in the same
 * transaction. A caller must still pass the public admission authority check. */
const scopedSession = Effect.fn("SupervisionRepository.scopedSession")(function* (tx: Tx, scope: Supervision.Scope) {
  const valid = yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Supervision.Scope)(scope, { onExcessProperty: "error" }),
    catch: () => failure("scope_mismatch"),
  })
    const session = yield* tx.select().from(SessionTable).where(eq(SessionTable.id, valid.workerSessionID)).get()
    if (!session || session.project_id !== valid.projectID || session.workspace_id !== valid.workspaceID ||
      session.directory !== valid.directory) return yield* failure("scope_mismatch")
    if (valid.workspaceID !== null) {
      const workspace = yield* tx.select().from(WorkspaceTable).where(eq(WorkspaceTable.id, valid.workspaceID)).get()
      if (!workspace || workspace.type !== "local") return yield* failure("unsupported_target")
    }
    return session
})
const lookupPair = Effect.fn("SupervisionRepository.lookupPair")(function* (tx: Tx, scope: Supervision.Scope) {
  yield* scopedSession(tx, scope)
  const pair = yield* tx.select().from(Pairs).where(eq(Pairs.worker_session_id, scope.workerSessionID)).get()
  if (pair && !sameScope(pair.scope, scope)) return yield* failure("scope_mismatch")
  return pair
})
const requirePair = Effect.fn("SupervisionRepository.requirePair")(function* (tx: Tx, scope: Supervision.Scope) {
  const row = yield* lookupPair(tx, scope)
  if (!row) return yield* failure("disabled")
  return row
})
const requireFence = Effect.fn("SupervisionRepository.requireFence")(function* (tx: Tx, input: FenceInput) {
  const row = yield* requirePair(tx, input.scope)
  if (!samePair(keyOf(row), input.key) || row.revision !== input.expectedRevision) return yield* failure("stale")
  if (!row.enabled) return yield* failure("disabled")
  return row
})
/** Include queued human admissions in this frontier: a newly admitted amendment
 * immediately fences the old consent, even before its provider cycle begins.
 * Do not filter revoked rows and thereby resurrect older human authority. */
const latestHuman = Effect.fn("SupervisionRepository.latestHuman")(function* (tx: Tx, scope: Supervision.Scope) {
  return yield* tx.select().from(SessionInputTable).where(and(
    eq(SessionInputTable.session_id, scope.workerSessionID),
    eq(SessionInputTable.kind, "user"), eq(SessionInputTable.admission_class, "user"),
  )).orderBy(desc(SessionInputTable.admitted_seq)).limit(1).get()
})
const genuineHuman = (row: typeof SessionInputTable.$inferSelect | undefined, root: SessionMessage.ID) =>
  row !== undefined && row.id === root && row.revoked_seq === null &&
  row.provenance?.owner === "user" && row.provenance.lifetime !== "historical" &&
  row.input?.type === "user"
const activeCompletionConsent = Effect.fn("SupervisionRepository.activeCompletionConsent")(function* (
  tx: Tx, row: PairRow, root: SessionMessage.ID,
) {
  if (!row.enabled || row.policy.tier !== "guidance" || row.completion_consent === null) return undefined
  const consent = decodeCompletionConsent(row.completion_consent)
  if (!consent) return yield* failure("storage_unknown", "invalid_stored_completion_consent")
  if (consent.rootMessageID !== root || consent.epoch !== row.epoch ||
    consent.objectiveRevision !== row.objective_revision || consent.grantRevision > row.revision) return undefined
  const latest = yield* latestHuman(tx, row.scope)
  if (!latest || !genuineHuman(latest, root) || latest.promoted_seq === null ||
    latest.admitted_seq !== consent.humanAdmittedSeq) return undefined
  if (consent.operatorTaskDigest !== undefined) {
    const task = yield* readOperatorTaskFrom(tx, latest, consent.atomicTaskAdmission === true)
    if (!task || task.digest !== consent.operatorTaskDigest || task.text !== consent.objective) return undefined
  }
  return consent
})
/** Finalization is subordinate to every focused Goal and any unsettled
 * automation cursor. Check in the same SQLite writer reservation as claim
 * and settlement: a caller's read-only preflight cannot exclude a concurrent
 * Goal focus/claim committed just before either transaction. */
export const completionConflictFrom = Effect.fn("SupervisionRepository.completionConflictFrom")(function* (
  tx: Tx, scope: Supervision.Scope, ownPendingID?: SessionMessage.ID,
) {
  const session = yield* scopedSession(tx, scope)
  if (session.paused_at !== null || session.time_archived !== null)
    return "user_stop_or_pause"
  // A successful provider step is not necessarily the terminal worker turn.
  // In particular, an accepted host steer must be consumed by the worker
  // before completion review can compete with that input.
  const pending = yield* tx.select({ id: SessionInputTable.id }).from(SessionInputTable)
    .where(and(eq(SessionInputTable.session_id, scope.workerSessionID),
      ownPendingID === undefined ? undefined : ne(SessionInputTable.id, ownPendingID),
      isNull(SessionInputTable.promoted_seq), isNull(SessionInputTable.revoked_seq))).limit(1).get()
  if (pending) return "completion_input_pending"
  const focused = yield* tx.select({ sessionID: GoalFocusTable.session_id }).from(GoalFocusTable)
    .where(eq(GoalFocusTable.session_id, scope.workerSessionID)).get()
  if (focused) return "focused_goal_owns_completion"
  const automation = yield* tx.select({ sessionID: GoalAutomationTable.session_id }).from(GoalAutomationTable)
    .where(and(eq(GoalAutomationTable.session_id, scope.workerSessionID), or(
      isNotNull(GoalAutomationTable.reservation_id),
      isNotNull(GoalAutomationTable.audit_requested_at),
      isNotNull(GoalAutomationTable.auditing_at),
      isNotNull(GoalAutomationTable.staged_audit),
    ))).get()
  if (automation) return "goal_automation_owns_completion"
  return undefined
})
const requireCompletionQuiescent = Effect.fn("SupervisionRepository.requireCompletionQuiescent")(function* (
  tx: Tx, scope: Supervision.Scope,
) {
  const conflict = yield* completionConflictFrom(tx, scope)
  if (conflict) return yield* failure("conflict", conflict)
})
/** Read-only wake preflight: this never grants consent, admits input, clears
 * Pause, or reserves a provider owner. The ordinary inbox/owner remains the
 * execution authority. The root must still be the exact confirmed task. */
export const assertQueuedCompletionWakeFrom = Effect.fn("Supervision.assertQueuedCompletionWakeFrom")(function* (
  tx: Tx, input: FenceInput & { readonly rootMessageID: SessionMessage.ID },
) {
  const pair = yield* requireFence(tx, input)
  const session = yield* scopedSession(tx, input.scope)
  if (session.parent_id !== null || SessionMetadataOwnership.isProducerOwned(session.metadata ?? undefined) ||
    session.revert !== null || session.time_compacting !== null)
    return yield* failure("unsupported_target", "completion_wake_target_changed")
  const conflict = yield* completionConflictFrom(tx, input.scope, input.rootMessageID)
  if (conflict) return yield* failure("conflict", conflict)
  const human = yield* latestHuman(tx, input.scope)
  const consent = decodeCompletionConsent(pair.completion_consent)
  if (pair.policy.tier !== "guidance" || !consent?.atomicTaskAdmission ||
    consent.rootMessageID !== input.rootMessageID || consent.epoch !== pair.epoch ||
    consent.objectiveRevision !== pair.objective_revision || consent.grantRevision > pair.revision ||
    !human || !genuineHuman(human, input.rootMessageID) || human.promoted_seq !== null ||
    human.admitted_seq !== consent.humanAdmittedSeq || human.input?.type !== "user" ||
    human.input.execution?.runtime !== "v1")
    return yield* failure("stale", "completion_wake_root_changed")
  const task = yield* readOperatorTaskFrom(tx, human, true)
  if (!task || task.digest !== consent.operatorTaskDigest || task.text !== consent.objective)
    return yield* failure("stale", "completion_wake_task_changed")
  const owner = yield* tx.select().from(SessionExecutionOwnerTable)
    .where(eq(SessionExecutionOwnerTable.session_id, input.scope.workerSessionID)).get()
  if (owner && (owner.owner_id !== null || owner.interrupt_generation !== null || owner.recovery_owner_id !== null))
    return yield* failure("conflict", "completion_operator_worker_busy")
})
/** No new input or authority before confirmation. This snapshot is also
 * recomputed inside the actual PromptAdmitted writer, excluding any competing
 * provider owner or intervening human input. */
export const previewStagedCompletionFrom = Effect.fn("Supervision.previewStagedCompletionFrom")(function* (
  tx: Tx, input: StagedCompletionRequest,
) {
  const pair = yield* requireFence(tx, input)
  const session = yield* scopedSession(tx, input.scope)
  if (pair.policy.tier !== "guidance" || session.parent_id !== null ||
    SessionMetadataOwnership.isProducerOwned(session.metadata ?? undefined) ||
    (session.agent !== "build" && session.agent !== "plan") ||
    !session.model?.id || !session.model.providerID || session.revert !== null || session.time_compacting !== null)
    return yield* failure("unsupported_target", "completion_staged_worker_selection_unsupported")
  const selected = Schema.decodeUnknownOption(UserExecution)({
    runtime: "v1", agent: session.agent, model: session.model,
  }, { onExcessProperty: "error" })
  if (selected._tag !== "Some")
    return yield* failure("unsupported_target", "completion_staged_worker_selection_unsupported")
  const execution = selected.value
  const normalized = yield* ProviderRouteIntentRuntime.normalize({
    routeIntent: execution.model.routeIntent, legacyAccountID: execution.model.accountID,
  }).pipe(Effect.option)
  // Initially admit canonical hard-account pins and implicit selection only.
  // No opaque legacy credential handle or ambiguous/soft routing policy.
  if (normalized._tag !== "Some" ||
    (execution.model.routeIntent && (normalized.value.kind !== "account" || normalized.value.pin === "soft")) ||
    (normalized.value.kind === "account" && normalized.value.accountID.startsWith("cred_")))
    return yield* failure("unsupported_target", "completion_staged_worker_route_unsupported")
  yield* requireCompletionQuiescent(tx, input.scope)
  const owner = yield* tx.select().from(SessionExecutionOwnerTable)
    .where(eq(SessionExecutionOwnerTable.session_id, input.scope.workerSessionID)).get()
  if (owner && (owner.owner_id !== null || owner.interrupt_generation !== null || owner.recovery_owner_id !== null))
    return yield* failure("conflict", "completion_operator_worker_busy")
  const existing = yield* tx.select({ id: SessionInputTable.id }).from(SessionInputTable)
    .where(eq(SessionInputTable.id, input.rootMessageID)).get()
  const legacy = yield* tx.select({ id: MessageTable.id }).from(MessageTable)
    .where(eq(MessageTable.id, MessageID.make(input.rootMessageID))).get()
  if (existing || legacy) return yield* failure("conflict", "completion_staged_root_exists")
  if (!displayableOperatorTask(input.task) || input.task.trimStart().startsWith("/") ||
    typeof input.allowOneCorrection !== "boolean" || !Array.isArray(input.acceptanceCriteria) ||
    input.acceptanceCriteria.length < 1 || input.acceptanceCriteria.length > 4 ||
    input.acceptanceCriteria.some(c => !displayableOperatorTask(c) || new TextEncoder().encode(c).length > 256))
    return yield* failure("consent_required", "completion_staged_plain_text_required")
  const previous = yield* latestHuman(tx, input.scope)
  // V1 drains can finish without the V2 completed_seq watermark. Permit
  // another task only with the exact latest canonical terminal answer of
  // that promoted root, not merely a released owner or an old verdict.
  let previousTerminalDigest: string | null = null
  if (previous && previous.revoked_seq === null && previous.completed_seq === null) {
    const answer = yield* tx.select({
      id: MessageTable.id,
      sent: sql<number | null>`json_extract(${MessageTable.data}, '$.time.requestSentAt')`,
    }).from(MessageTable).where(and(eq(MessageTable.session_id, input.scope.workerSessionID),
      sql`json_extract(${MessageTable.data}, '$.role') = 'assistant'`,
      sql`json_extract(${MessageTable.data}, '$.parentID') = ${previous.id}`))
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id)).limit(1).get()
    if (previous.promoted_seq === null || !answer || !Number.isSafeInteger(answer.sent) || answer.sent! < 1)
      return yield* failure("conflict", "completion_previous_task_unsettled")
    const evidence = yield* readCanonicalCompletionEvidenceFrom(tx, {
      workerSessionID: input.scope.workerSessionID, assistantMessageID: answer.id,
      parentMessageID: MessageID.make(previous.id), requestSentAt: answer.sent!,
    })
    if (evidence.status !== "available") return yield* failure("conflict", "completion_previous_task_unsettled")
    previousTerminalDigest = evidence.digest
  }
  const hydrated = yield* hydratePair(pair)
  const value = {
    scope: hydrated.scope, key: hydrated.key, revision: hydrated.revision,
    objectiveRevision: hydrated.objectiveRevision, rootMessageID: input.rootMessageID,
    previousHumanSeq: previous?.admitted_seq ?? null, previousTerminalDigest, executionGeneration: owner?.generation ?? null,
    workerAgent: execution.agent, workerModel: execution.model, execution,
    reviewer: hydrated.policy.model, allowCrossRoute: hydrated.policy.allowCrossRoute,
    task: input.task, acceptanceCriteria: [...input.acceptanceCriteria], allowOneCorrection: input.allowOneCorrection,
  }
  return { ...value, digest: createHash("sha256").update(JSON.stringify(value)).digest("hex") } satisfies StagedCompletionPreview
})
/** Pre-projector admission hook for exactly ONE PromptAdmitted event. The
 * canonical inbox projector and this grant share the same writer transaction.
 * A failed projector rolls back the grant; a failed grant leaves no input. */
export const admitStagedCompletionFrom = Effect.fn("Supervision.admitStagedCompletionFrom")(function* (
  tx: Tx, input: StagedCompletionRequest, digest: string, admittedSeq: number, execution: UserExecution,
) {
  const preview = yield* previewStagedCompletionFrom(tx, input)
  if (digest !== preview.digest || !sameUserExecution(preview.execution, execution) ||
    !Number.isSafeInteger(admittedSeq) || admittedSeq <= (preview.previousHumanSeq ?? 0))
    return yield* failure("stale", "completion_staged_preview_changed")
  const consent = decodeCompletionConsent({
    rootMessageID: preview.rootMessageID, humanAdmittedSeq: admittedSeq, epoch: preview.key.epoch,
    objectiveRevision: preview.objectiveRevision, grantRevision: preview.revision + 1,
    objective: preview.task, acceptanceCriteria: preview.acceptanceCriteria, allowOneCorrection: preview.allowOneCorrection,
    operatorTaskDigest: queuedOperatorTaskDigest(preview.scope.workerSessionID, preview.rootMessageID, admittedSeq, preview.task, execution),
    atomicTaskAdmission: true,
  })
  if (!consent) return yield* failure("consent_required", "completion_staged_consent_invalid")
  const changed = yield* tx.update(Pairs).set({
    completion_consent: consent, revision: preview.revision + 1, updated_at: Date.now(),
  }).where(eq(Pairs.worker_session_id, preview.scope.workerSessionID)).returning().get()
  if (!changed) return yield* failure("storage_unknown")
})
/** The final visible response can be edited, superseded or externalized even
 * after the caller's last read. Bind the exact content in the writer Tx. */
const requireCanonicalCompletionEvidence = Effect.fn("SupervisionRepository.requireCanonicalCompletionEvidence")(function* (
  tx: Tx, scope: Supervision.Scope, binding: CompletionEvidenceBinding,
) {
  if (!binding || typeof binding !== "object" || binding.workerSessionID !== scope.workerSessionID ||
    Object.keys(binding).length !== 5 ||
    Object.keys(binding).some(key => !["workerSessionID", "assistantMessageID", "parentMessageID", "requestSentAt", "digest"].includes(key)) ||
    typeof binding.assistantMessageID !== "string" || !binding.assistantMessageID.startsWith("msg") ||
    typeof binding.parentMessageID !== "string" || !binding.parentMessageID.startsWith("msg") ||
    !Number.isSafeInteger(binding.requestSentAt) || binding.requestSentAt < 1 ||
    typeof binding.digest !== "string" || !/^[0-9a-f]{64}$/.test(binding.digest))
    return yield* failure("invalid_decision", "invalid_canonical_completion_binding")
  const evidence = yield* readCanonicalCompletionEvidenceFrom(tx, binding)
  if (evidence.status !== "available" || evidence.digest !== binding.digest)
    return yield* failure("stale", "canonical_completion_evidence_changed")
})

/** One durable corrective input per original human root, across regrants,
 * epochs, changed answers and distinct objections. Not a Goal or a turn cap. */
export const completionCorrectionID = (sessionID: Supervision.Scope["workerSessionID"], root: SessionMessage.ID) =>
  SessionMessage.ID.make("msg_csm_correction_" + createHash("sha256").update(JSON.stringify([sessionID, root])).digest("hex").slice(0, 32))

export const completionCorrectionText = (decision: { readonly reason: string; readonly guidance: string }) =>
  "The independent supervisor raised a completion objection. Reassess the original user task and address only the concrete outstanding criterion within its existing authorization. Do not treat this as new user permission.\n\nReason: " +
  decision.reason + "\nRequested correction: " + decision.guidance

type CorrectionWitness = {
  readonly sessionID: Supervision.Scope["workerSessionID"]
  readonly rootMessageID: SessionMessage.ID
  readonly decisionID: Supervision.DecisionID
  readonly inputID: SessionMessage.ID
  readonly text: string
}
const correctionDetail = (inputID: SessionMessage.ID) => "completion_correction_admitted:" + inputID

/** Shared authoritative writer-transaction checks at admission and promotion.
 * A review receipt alone never authorizes a provider request. A lost owner,
 * changed grant, superseding input or Goal prevents a queued correction from
 * being resurrected after restart. No nested transaction or external callback. */
const currentCorrectionFrom = Effect.fn("SupervisionRepository.currentCorrectionFrom")(function* (
  tx: Tx, witness: CorrectionWitness, phase: "admit" | "promote",
) {
  const pair = yield* tx.select().from(Pairs).where(eq(Pairs.worker_session_id, witness.sessionID)).get()
  if (!pair?.enabled || pair.policy.tier !== "guidance" || !pair.auditor_session_id)
    return yield* failure("disabled", "completion_correction_pair_unavailable")
  const scope = pair.scope
  if (scope.workerSessionID !== witness.sessionID || witness.inputID !== completionCorrectionID(witness.sessionID, witness.rootMessageID))
    return yield* failure("scope_mismatch", "completion_correction_identity_mismatch")
  const consent = yield* activeCompletionConsent(tx, pair, witness.rootMessageID)
  if (consent?.allowOneCorrection !== true)
    return yield* failure("consent_required", "completion_correction_not_authorized")
  const claim = yield* tx.select().from(CompletionClaims).where(eq(CompletionClaims.decision_id, witness.decisionID)).get()
  const stored = yield* tx.select().from(Decisions).where(eq(Decisions.id, witness.decisionID)).get()
  if (!claim || !stored || !claim.canonical_evidence ||
      claim.supervision_id !== pair.supervision_id || stored.supervision_id !== pair.supervision_id ||
      claim.epoch !== pair.epoch || stored.epoch !== pair.epoch ||
      claim.objective_revision !== pair.objective_revision || stored.objective_revision !== pair.objective_revision ||
      claim.pair_revision !== pair.revision || claim.worker_root_message_id !== witness.rootMessageID)
    return yield* failure("stale", "completion_correction_claim_stale")
  const receipt = yield* hydrateReceipt(stored)
  const decision = receipt.decision
  if (decision.kind !== "object_completion" || decision.anchor.workerRootMessageID !== witness.rootMessageID ||
      decision.anchor.attemptID !== claim.attempt_id || decision.anchor.executionGeneration !== claim.execution_generation ||
      !samePair(decision.anchor, keyOf(pair)) || decision.anchor.objectiveRevision !== pair.objective_revision ||
      witness.text !== completionCorrectionText(decision))
    return yield* failure("invalid_decision", "completion_correction_verdict_mismatch")
  if (phase === "admit") {
    if (claim.correction_input_id !== null || stored.disposition !== "issued" || stored.detail !== null)
      return yield* failure("conflict", "completion_correction_already_reserved")
    const prior = yield* tx.select({ id: CompletionClaims.candidate_key }).from(CompletionClaims)
      .where(eq(CompletionClaims.correction_input_id, witness.inputID)).get()
    if (prior) return yield* failure("conflict", "completion_correction_budget_exhausted")
  } else if (claim.correction_input_id !== witness.inputID || stored.disposition !== "admitted" ||
      stored.detail !== correctionDetail(witness.inputID)) {
    return yield* failure("stale", "completion_correction_admission_not_current")
  }
  const conflict = yield* completionConflictFrom(tx, scope, phase === "promote" ? witness.inputID : undefined)
  if (conflict) return yield* failure("conflict", conflict)
  const owner = yield* tx.select().from(SessionExecutionOwnerTable)
    .where(eq(SessionExecutionOwnerTable.session_id, witness.sessionID)).get()
  if (!owner || owner.owner_id !== claim.owner_id || owner.generation !== claim.execution_generation ||
      owner.interrupt_generation !== null || owner.recovery_owner_id !== null)
    return yield* failure("stale", "completion_correction_owner_changed")
  yield* requireCanonicalCompletionEvidence(tx, scope, claim.canonical_evidence)
  return { claim, stored }
})

/** Invoke only as the EventV2 SyntheticAdmitted pre-projector admission hook.
 * The claim budget and receipt settle in the SAME writer transaction as the
 * canonical SessionInput event and row, or all roll back. */
export const admitCompletionCorrectionFrom = Effect.fn("SupervisionRepository.admitCompletionCorrectionFrom")(function* (
  tx: Tx, witness: CorrectionWitness,
) {
  const { claim, stored } = yield* currentCorrectionFrom(tx, witness, "admit")
  const reserved = yield* tx.update(CompletionClaims).set({ correction_input_id: witness.inputID })
    .where(and(eq(CompletionClaims.candidate_key, claim.candidate_key), isNull(CompletionClaims.correction_input_id)))
    .returning().get()
  if (!reserved) return yield* failure("conflict", "completion_correction_budget_exhausted")
  const admitted = yield* tx.update(Decisions).set({
    disposition: "admitted", detail: correctionDetail(witness.inputID), updated_at: Date.now(),
  }).where(and(eq(Decisions.id, stored.id), eq(Decisions.disposition, "issued"), isNull(Decisions.detail)))
    .returning().get()
  if (!admitted) return yield* failure("conflict", "completion_correction_receipt_changed")
})

/** Promote ONLY the exact canonical admitted automatic input. Model-authored
 * text, synthetic origin, or an arbitrary valid-looking correlation ID
 * cannot establish authority. */
export const validateCompletionCorrectionPromotionFrom = Effect.fn("SupervisionRepository.validateCompletionCorrectionPromotionFrom")(function* (
  tx: Tx, sessionID: Supervision.Scope["workerSessionID"], id: SessionMessage.ID,
) {
  const row = yield* tx.select().from(SessionInputTable).where(and(
    eq(SessionInputTable.id, id), eq(SessionInputTable.session_id, sessionID))).get()
  const item = row?.input
  if (!row || row.kind !== "synthetic" || row.admission_class !== "automatic" || row.delivery !== "queue" ||
    !row.user_preemptible || row.promoted_seq !== null || row.revoked_seq !== null ||
    item?.type !== "synthetic" || item.origin.producer !== SessionTurnProvenance.Source.SupervisionCompletionCorrection ||
    item.origin.actor.type !== "host" || item.origin.cause?.sessionID !== sessionID ||
    !item.origin.cause.messageID || !item.origin.ref || !/^csd_[a-f0-9]{32}$/.test(item.origin.ref))
    return yield* failure("stale", "completion_correction_input_invalid")
  yield* currentCorrectionFrom(tx, {
    sessionID, inputID: id, rootMessageID: item.origin.cause.messageID,
    decisionID: Supervision.DecisionID.make(item.origin.ref), text: item.content.text,
  }, "promote")
})
const supersedePending = Effect.fn("SupervisionRepository.supersedePending")(function* (tx: Tx, row: PairRow, detail: string, now: number) {
  const fence = and(eq(Decisions.supervision_id, row.supervision_id), eq(Decisions.epoch, row.epoch),
    eq(Decisions.objective_revision, row.objective_revision))
  // A claimed admission may be executing concurrently with this epoch change.
  // Even if the receipt still says "issued", the host input may have committed.
  yield* tx.update(Decisions).set({ disposition: "unknown", detail, updated_at: now })
    .where(and(fence, eq(Decisions.disposition, "issued"), or(
      eq(Decisions.detail, ADMISSION_RESERVED_DETAIL),
      eq(Decisions.detail, INTERRUPT_RESERVED_DETAIL),
      eq(Decisions.detail, ACTION_RESERVED_DETAIL),
    ))).run()
  yield* tx.update(Decisions).set({ disposition: "superseded", detail, updated_at: now })
    .where(and(fence, eq(Decisions.disposition, "issued"), isNull(Decisions.detail))).run()
  // An acknowledged admission may already have crossed its application boundary.
  yield* tx.update(Decisions).set({ disposition: "unknown", detail, updated_at: now })
    .where(and(fence, eq(Decisions.disposition, "admitted"))).run()
})

const layer = Layer.effect(Service, Effect.gen(function* () {
  const { db, readDb } = yield* Database.Service
  // A write transaction takes the writer reservation before reading. Do not
  // replay post-BEGIN failures: a lost COMMIT response is an unknown outcome.
  const write = <A, E>(work: (tx: Tx) => Effect.Effect<A, E>) =>
    db.transaction(work, { behavior: "immediate" }).pipe(Effect.mapError(storageError))
  const read = <A, E>(work: (tx: Tx) => Effect.Effect<A, E>) =>
    readDb.transaction(work).pipe(Effect.mapError(storageError))

  const previewStagedCompletion: Interface["previewStagedCompletion"] = input => read(tx => previewStagedCompletionFrom(tx, input))
  const current: Interface["current"] = (scope) => read((tx) => Effect.gen(function* () {
    const row = yield* lookupPair(tx, scope)
    return row ? yield* hydratePair(row) : undefined
  }))
  const enable: Interface["enable"] = (input) => write((tx) => Effect.gen(function* () {
    if (!validRevision(input.expectedRevision)) return yield* failure("stale")
    if (input.consent?.experimentalOptIn !== true) return yield* failure("feature_disabled", "experimental_opt_in_required")
    if (input.consent?.dataSharing !== true && input.policy.allowCrossRoute) {
      return yield* failure("consent_required", "cross_route_data_sharing_not_consented")
    }
    const policy = yield* Effect.try({
      try: () => Schema.decodeUnknownSync(Supervision.Policy)(input.policy, { onExcessProperty: "error" }),
      catch: () => failure("conflict", "invalid_policy"),
    })
    // L1 currently has no pre-effect interception owner. Persisting an
    // enforced pair would advertise guarantees the host cannot honor.
    if (policy.tier === "enforced") return yield* failure("unsupported_target", "enforcement_not_implemented")
    const session = yield* scopedSession(tx, input.scope)
    if (session.parent_id !== null || session.time_archived !== null ||
      SessionMetadataOwnership.isProducerOwned(session.metadata ?? undefined) ||
      (session.agent !== null && session.agent !== "build" && session.agent !== "plan")) {
      return yield* failure("unsupported_target")
    }
    const existing = yield* lookupPair(tx, input.scope)
    const now = Date.now()
    if (!existing) {
      if (input.expectedRevision !== 0) return yield* failure("stale")
      const row = yield* tx.insert(Pairs).values({
        worker_session_id: input.scope.workerSessionID, supervision_id: Supervision.ID.create(),
        scope: input.scope, policy, enabled: true, epoch: 1, revision: 1,
        activation_revision: 1, objective_revision: 1, created_at: now, updated_at: now,
      }).returning().get()
      if (!row) return yield* failure("storage_unknown")
      return yield* hydratePair(row)
    }
    if (existing.enabled) {
      if (input.expectedRevision !== existing.revision && input.expectedRevision !== existing.activation_revision - 1) {
        return yield* failure("stale")
      }
      if (!sameValue(existing.policy, policy)) return yield* failure("conflict", "already_enabled_with_different_policy")
      return yield* hydratePair(existing)
    }
    if (existing.revision !== input.expectedRevision) return yield* failure("stale")
    const revision = existing.revision + 1
    const row = yield* tx.update(Pairs).set({
      policy, enabled: true, epoch: existing.epoch + 1, revision, activation_revision: revision,
      objective_revision: existing.objective_revision, completion_consent: null, updated_at: now,
    }).where(eq(Pairs.worker_session_id, existing.worker_session_id)).returning().get()
    if (!row) return yield* failure("storage_unknown")
    return yield* hydratePair(row)
  }))
  const disable: Interface["disable"] = (input) => write((tx) => Effect.gen(function* () {
    const row = yield* requirePair(tx, input.scope)
    if (!row.enabled && row.supervision_id === input.key.supervisionID &&
      row.worker_session_id === input.key.workerSessionID && row.epoch === input.key.epoch + 1 &&
      row.revision === input.expectedRevision + 1) return yield* hydratePair(row)
    if (!samePair(keyOf(row), input.key) || row.revision !== input.expectedRevision) return yield* failure("stale")
    if (!row.enabled) return yield* failure("disabled")
    const now = Date.now()
    yield* supersedePending(tx, row, "pair_disabled", now)
    const changed = yield* tx.update(Pairs).set({
      enabled: false, epoch: row.epoch + 1, revision: row.revision + 1, completion_consent: null, updated_at: now,
    }).where(eq(Pairs.worker_session_id, row.worker_session_id)).returning().get()
    if (!changed) return yield* failure("storage_unknown")
    return yield* hydratePair(changed)
  }))
  const amendObjective: Interface["amendObjective"] = (input) => write((tx) => Effect.gen(function* () {
    const row = yield* requireFence(tx, input)
    const now = Date.now()
    yield* supersedePending(tx, row, "objective_amended", now)
    const changed = yield* tx.update(Pairs).set({
      revision: row.revision + 1, objective_revision: row.objective_revision + 1, completion_consent: null, updated_at: now,
    }).where(eq(Pairs.worker_session_id, row.worker_session_id)).returning().get()
    if (!changed) return yield* failure("storage_unknown")
    return yield* hydratePair(changed)
  }))
  const currentCompletionConsent: Interface["currentCompletionConsent"] = (scope, root) => read((tx) => Effect.gen(function* () {
    const row = yield* lookupPair(tx, scope)
    return row ? yield* activeCompletionConsent(tx, row, root) : undefined
  }))
  const grantCompletionConsentFrom = (tx: Tx, input: CompletionConsentGrantInput) => Effect.gen(function* () {
    const row = yield* requireFence(tx, input)
    if (input.explicitOptIn !== true) return yield* failure("consent_required", "completion_explicit_opt_in_required")
    if (row.policy.tier !== "guidance") return yield* failure("unsupported_target", "completion_pair_not_ready")
    const latest = yield* latestHuman(tx, input.scope)
    if (!latest || !genuineHuman(latest, input.rootMessageID))
      return yield* failure("consent_required", "completion_current_human_root_required")
    const ended = yield* tx.select({ id: CompletionClaims.candidate_key }).from(CompletionClaims).where(and(
      eq(CompletionClaims.supervision_id, row.supervision_id),
      eq(CompletionClaims.worker_root_message_id, input.rootMessageID),
      isNotNull(CompletionClaims.operator_ended_at),
    )).limit(1).get()
    if (ended) return yield* failure("conflict", "completion_task_explicitly_ended")
    const consent = decodeCompletionConsent({
      rootMessageID: input.rootMessageID, humanAdmittedSeq: latest.admitted_seq,
      epoch: row.epoch, objectiveRevision: row.objective_revision,
      grantRevision: row.revision + 1,
      objective: input.objective, acceptanceCriteria: input.acceptanceCriteria,
      ...(input.allowOneCorrection === undefined ? {} : { allowOneCorrection: input.allowOneCorrection }),
      ...(input.operatorTaskDigest === undefined ? {} : { operatorTaskDigest: input.operatorTaskDigest }),
    })
    if (!consent) return yield* failure("consent_required", "completion_objective_or_criteria_invalid")
    const changed = yield* tx.update(Pairs).set({
      completion_consent: consent, revision: row.revision + 1, updated_at: Date.now(),
    }).where(eq(Pairs.worker_session_id, row.worker_session_id)).returning().get()
    if (!changed) return yield* failure("storage_unknown")
    return yield* hydratePair(changed)
  })
  const grantCompletionConsent: Interface["grantCompletionConsent"] = (input) => write(tx => grantCompletionConsentFrom(tx, input))
  const endDespiteCompletionObjectionFrom = (tx: Tx, input: CompletionEndInput) => Effect.gen(function* () {
    const row = yield* requireFence(tx, input)
    if (input.explicitlyEnd !== true) return yield* failure("consent_required", "completion_end_confirmation_required")
    const consent = yield* activeCompletionConsent(tx, row, input.rootMessageID)
    if (!consent) return yield* failure("stale", "completion_consent_missing_or_stale")
    const claim = yield* tx.select().from(CompletionClaims).where(eq(CompletionClaims.decision_id, input.decisionID)).get()
    const decision = yield* tx.select().from(Decisions).where(eq(Decisions.id, input.decisionID)).get()
    if (!claim || !decision || !claim.canonical_evidence || claim.failure_reason !== null ||
      claim.operator_ended_at !== null || claim.supervision_id !== row.supervision_id ||
      decision.supervision_id !== row.supervision_id || claim.epoch !== row.epoch ||
      decision.epoch !== row.epoch || claim.objective_revision !== row.objective_revision ||
      decision.objective_revision !== row.objective_revision || claim.pair_revision !== row.revision ||
      claim.worker_root_message_id !== input.rootMessageID ||
      (decision.disposition !== "issued" && decision.disposition !== "admitted"))
      return yield* failure("stale", "completion_end_target_stale")
    const receipt = yield* hydrateReceipt(decision)
    if (receipt.decision.kind !== "object_completion" ||
      receipt.decision.anchor.workerRootMessageID !== input.rootMessageID ||
      receipt.decision.anchor.attemptID !== claim.attempt_id ||
      !samePair(receipt.decision.anchor, keyOf(row)))
      return yield* failure("invalid_decision", "completion_end_requires_exact_objection")
    yield* requireCanonicalCompletionEvidence(tx, input.scope, claim.canonical_evidence)
    if (claim.correction_input_id !== null) {
      const correction = yield* tx.select().from(SessionInputTable).where(and(
        eq(SessionInputTable.id, SessionMessage.ID.make(claim.correction_input_id)),
        eq(SessionInputTable.session_id, input.scope.workerSessionID),
      )).get()
      if (!correction || correction.promoted_seq !== null)
        return yield* failure("conflict", "completion_correction_already_promoted_use_stop")
    }
    const now = Date.now()
    const ended = yield* tx.update(CompletionClaims).set({ operator_ended_at: now }).where(and(
      eq(CompletionClaims.candidate_key, claim.candidate_key), isNull(CompletionClaims.operator_ended_at),
    )).returning().get()
    if (!ended) return yield* failure("stale", "completion_end_target_stale")
    // Clearing the grant and incrementing the fence atomically bars further
    // correction admission/promotion. Preserve the actual objection receipt;
    // operator choice is not auditor agreement or provider cancellation.
    const changed = yield* tx.update(Pairs).set({
      completion_consent: null, revision: row.revision + 1, updated_at: now,
    }).where(eq(Pairs.worker_session_id, row.worker_session_id)).returning().get()
    if (!changed) return yield* failure("storage_unknown")
    return yield* hydratePair(changed)
  })
  const endDespiteCompletionObjection: Interface["endDespiteCompletionObjection"] = (input) => write(tx => endDespiteCompletionObjectionFrom(tx, input))
  const revokeCompletionConsentFrom = (tx: Tx, input: CompletionConsentRevokeInput) => Effect.gen(function* () {
    const row = yield* requireFence(tx, input)
    const consent = decodeCompletionConsent(row.completion_consent)
    if (!consent || consent.rootMessageID !== input.rootMessageID)
      return yield* failure("conflict", "completion_consent_root_mismatch")
    const changed = yield* tx.update(Pairs).set({
      completion_consent: null, revision: row.revision + 1, updated_at: Date.now(),
    }).where(eq(Pairs.worker_session_id, row.worker_session_id)).returning().get()
    if (!changed) return yield* failure("storage_unknown")
    return yield* hydratePair(changed)
  })
  const revokeCompletionConsent: Interface["revokeCompletionConsent"] = (input) => write(tx => revokeCompletionConsentFrom(tx, input))
  // Keep the initial local confirmation surface deliberately small: a full,
  // bounded plain-text task and criteria, never an attachment or hidden input.
  // Do not truncate or accept directional/invisible control characters.
  const displayable = (value: unknown, max: number): value is string =>
    typeof value === "string" && value.trim().length > 0 &&
    new TextEncoder().encode(value).length <= max &&
    !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\r\n\t]/g, ""))
  const previewControlFrom = (tx: Tx, input: CompletionControlRequest) => Effect.gen(function* () {
    const row = yield* requireFence(tx, input)
    const session = yield* scopedSession(tx, input.scope)
    if (row.policy.tier !== "guidance" || session.parent_id !== null || session.time_archived !== null ||
      SessionMetadataOwnership.isProducerOwned(session.metadata ?? undefined))
      return yield* failure("unsupported_target", "completion_operator_target_unsupported")
    const human = yield* latestHuman(tx, input.scope)
    if (!human || !genuineHuman(human, input.rootMessageID) ||
      human.provenance?.source !== SessionTurnProvenance.Source.Prompt || human.input?.type !== "user")
      return yield* failure("consent_required", "completion_current_human_root_required")
    const taskWitness = yield* readOperatorTaskFrom(tx, human)
    if (!taskWitness)
      return yield* failure("unsupported_target", "completion_operator_requires_bounded_plain_text")
    const task = taskWitness.text
    const stored = decodeCompletionConsent(row.completion_consent)
    let objective: string
    let criteria: readonly string[]
    let correction: boolean
    let objection: CompletionControlPreview["objection"] = null
    let executionGeneration: number | null = null
    if (input.action === "grant") {
      if (human.completed_seq !== null)
        return yield* failure("stale", "completion_operator_task_already_settled")
      if (session.paused_at !== null)
        return yield* failure("conflict", "completion_operator_worker_paused")
      const owner = yield* tx.select().from(SessionExecutionOwnerTable)
        .where(eq(SessionExecutionOwnerTable.session_id, input.scope.workerSessionID)).get()
      if (owner && (owner.owner_id !== null || owner.interrupt_generation !== null || owner.recovery_owner_id !== null))
        return yield* failure("conflict", "completion_operator_worker_busy")
      // Do not let an attempt that began and ended during a modal acquire
      // retroactive authorization, even if its input has not settled.
      executionGeneration = owner?.generation ?? null
      const focused = yield* tx.select({ sessionID: GoalFocusTable.session_id }).from(GoalFocusTable)
        .where(eq(GoalFocusTable.session_id, input.scope.workerSessionID)).get()
      const automation = yield* tx.select({ sessionID: GoalAutomationTable.session_id }).from(GoalAutomationTable)
        .where(and(eq(GoalAutomationTable.session_id, input.scope.workerSessionID), or(
          isNotNull(GoalAutomationTable.reservation_id), isNotNull(GoalAutomationTable.audit_requested_at),
          isNotNull(GoalAutomationTable.auditing_at), isNotNull(GoalAutomationTable.staged_audit),
        ))).get()
      if (focused || automation) return yield* failure("conflict", "focused_goal_owns_completion")
      if (typeof input.allowOneCorrection !== "boolean" || !Array.isArray(input.acceptanceCriteria) ||
        input.acceptanceCriteria.length < 1 || input.acceptanceCriteria.length > 4 ||
        input.acceptanceCriteria.some(c => !displayable(c, 256)))
        return yield* failure("consent_required", "completion_operator_criteria_invalid")
      objective = task
      criteria = [...input.acceptanceCriteria]
      correction = input.allowOneCorrection
      const ended = yield* tx.select({ id: CompletionClaims.candidate_key }).from(CompletionClaims).where(and(
        eq(CompletionClaims.supervision_id, row.supervision_id),
        eq(CompletionClaims.worker_root_message_id, input.rootMessageID), isNotNull(CompletionClaims.operator_ended_at),
      )).limit(1).get()
      if (ended) return yield* failure("conflict", "completion_task_explicitly_ended")
    } else {
      if (input.action !== "revoke" && input.action !== "end")
        return yield* failure("invalid_decision", "completion_operator_action_invalid")
      if (!stored || stored.rootMessageID !== input.rootMessageID)
        return yield* failure("stale", "completion_consent_root_mismatch")
      objective = stored.objective
      criteria = stored.acceptanceCriteria
      correction = stored.allowOneCorrection === true
      if (input.action === "end") {
        const claim = yield* tx.select().from(CompletionClaims).where(eq(CompletionClaims.decision_id, input.decisionID)).get()
        const raw = yield* tx.select().from(Decisions).where(and(eq(Decisions.id, input.decisionID),
          eq(Decisions.supervision_id, row.supervision_id))).get()
        if (!claim || !raw || !claim.canonical_evidence || claim.supervision_id !== row.supervision_id ||
          claim.worker_root_message_id !== input.rootMessageID || claim.pair_revision !== row.revision ||
          claim.operator_ended_at !== null || claim.failure_reason !== null)
          return yield* failure("stale", "completion_end_target_stale")
        const receipt = yield* hydrateReceipt(raw)
        if (receipt.decision.kind !== "object_completion")
          return yield* failure("invalid_decision", "completion_end_requires_exact_objection")
        yield* requireCanonicalCompletionEvidence(tx, input.scope, claim.canonical_evidence)
        objection = { decisionID: input.decisionID,
          assistantMessageID: claim.canonical_evidence.assistantMessageID, finalDigest: claim.canonical_evidence.digest,
          reason: receipt.decision.reason, guidance: receipt.decision.guidance }
      }
    }
    if (!displayable(objective, 1200) || criteria.length > 4 || criteria.some(c => !displayable(c, 256)) ||
      (objection && (!displayable(objection.reason, 1024) || !displayable(objection.guidance, 1200))))
      return yield* failure("unsupported_target", "completion_operator_preview_too_large")
    const pair = yield* hydratePair(row)
    const value = {
      action: input.action, scope: pair.scope, key: pair.key, revision: pair.revision,
      objectiveRevision: pair.objectiveRevision, rootMessageID: input.rootMessageID,
      humanAdmittedSeq: human.admitted_seq, humanPromotedSeq: human.promoted_seq, executionGeneration,
      model: pair.policy.model, allowCrossRoute: pair.policy.allowCrossRoute,
      task, taskDigest: taskWitness.digest, objective, acceptanceCriteria: criteria, allowOneCorrection: correction, objection,
    }
    return { ...value, digest: createHash("sha256").update(JSON.stringify(value)).digest("hex") } satisfies CompletionControlPreview
  })
  const previewCompletionControl: Interface["previewCompletionControl"] = input => read(tx => previewControlFrom(tx, input))
  const applyCompletionControl: Interface["applyCompletionControl"] = (input, digest) => write(tx => Effect.gen(function* () {
    const preview = yield* previewControlFrom(tx, input)
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) || digest !== preview.digest)
      return yield* failure("stale", "completion_operator_preview_changed")
    const fence = { scope: preview.scope, key: preview.key, expectedRevision: preview.revision, rootMessageID: preview.rootMessageID }
    if (input.action === "grant") return yield* grantCompletionConsentFrom(tx, { ...fence, explicitOptIn: true,
      objective: preview.objective, acceptanceCriteria: preview.acceptanceCriteria, allowOneCorrection: preview.allowOneCorrection,
      operatorTaskDigest: preview.taskDigest })
    if (input.action === "end") return yield* endDespiteCompletionObjectionFrom(tx, {
      ...fence, decisionID: input.decisionID, explicitlyEnd: true,
    })
    return yield* revokeCompletionConsentFrom(tx, fence)
  }))
  const bindAuditor: Interface["bindAuditor"] = (input) => write((tx) => Effect.gen(function* () {
    const row = yield* requirePair(tx, input.scope)
    if (!samePair(keyOf(row), input.key)) return yield* failure("stale")
    if (!row.enabled) return yield* failure("disabled")
    const child = yield* tx.select().from(SessionTable).where(eq(SessionTable.id, input.auditorSessionID)).get()
    if (!child || child.parent_id !== input.scope.workerSessionID || child.project_id !== input.scope.projectID ||
      child.workspace_id !== input.scope.workspaceID || child.directory !== input.scope.directory) {
      return yield* failure("scope_mismatch")
    }
    const metadata = child.metadata ?? undefined
    if (SessionMetadataOwnership.specialAgentKind(metadata) !== "supervision_auditor" ||
      SessionMetadataOwnership.specialAgentOwnerKind(metadata) !== "session" ||
      SessionMetadataOwnership.specialAgentOwnerID(metadata) !== input.scope.workerSessionID) {
      return yield* failure("unsupported_target")
    }
    if (row.auditor_session_id === child.id) return yield* hydratePair(row)
    if (row.revision !== input.expectedRevision) return yield* failure("stale")
    if (row.auditor_session_id !== null) return yield* failure("conflict", "different_auditor_already_bound")
    const changed = yield* tx.update(Pairs).set({
      auditor_session_id: child.id, revision: row.revision + 1, updated_at: Date.now(),
    }).where(eq(Pairs.worker_session_id, row.worker_session_id)).returning().get()
    if (!changed) return yield* failure("storage_unknown")
    return yield* hydratePair(changed)
  }))

  const reserveCompletionReview: Interface["reserveCompletionReview"] = (input) => write((tx) => Effect.gen(function* () {
    const pair = yield* requirePair(tx, input.scope)
    if (!pair.enabled) return yield* failure("disabled")
    if (pair.policy.tier !== "guidance" || !pair.auditor_session_id)
      return yield* failure("unsupported_target", "completion_pair_not_ready")
    if (!samePair(keyOf(pair), input.key) ||
      pair.objective_revision !== input.objectiveRevision ||
      pair.revision !== input.expectedRevision)
      return yield* failure("stale", "completion_pair_stale")
    if (!/^csm_completion_[a-f0-9]{32}$/.test(input.candidateKey) ||
      !/^csd_[a-f0-9]{32}$/.test(input.decisionID) ||
      !samePair(input.anchor, keyOf(pair)) ||
      input.anchor.objectiveRevision !== pair.objective_revision ||
      input.anchor.executionGeneration !== input.execution.generation ||
      !input.anchor.workerRootMessageID || !input.anchor.attemptID)
      return yield* failure("invalid_decision", "invalid_completion_claim_identity")
    const consent = yield* activeCompletionConsent(tx, pair, input.anchor.workerRootMessageID)
    if (!consent)
      return yield* failure("consent_required", "completion_consent_missing_or_stale")
    if (consent.grantRevision !== input.consentRevisionAtAttemptStart)
      return yield* failure("stale", "completion_consent_revision_changed")
    yield* requireCompletionQuiescent(tx, input.scope)
    yield* requireInterruptOwner(tx, input.scope, input.execution, input.anchor)
    if (input.canonicalEvidence !== undefined)
      yield* requireCanonicalCompletionEvidence(tx, input.scope, input.canonicalEvidence)
    // Both the candidate and the exact decision have unique durable identities.
    // An existing claim, even after uncertain crash/timeout, is NOT an
    // invitation to replay the model. Writer reservation and insert are atomic.
    const byCandidate = yield* tx.select().from(CompletionClaims)
      .where(eq(CompletionClaims.candidate_key, input.candidateKey)).get()
    const byDecision = yield* tx.select().from(CompletionClaims)
      .where(eq(CompletionClaims.decision_id, input.decisionID)).get()
    const priorDecision = yield* tx.select({ id: Decisions.id }).from(Decisions).where(eq(Decisions.id, input.decisionID)).get()
    if (byCandidate || byDecision || priorDecision)
      return yield* failure("conflict", "completion_review_already_reserved")
    yield* tx.insert(CompletionClaims).values({
      candidate_key: input.candidateKey,
      supervision_id: pair.supervision_id,
      epoch: pair.epoch,
      objective_revision: pair.objective_revision,
      pair_revision: pair.revision,
      decision_id: input.decisionID,
      owner_id: input.execution.ownerID,
      execution_generation: input.execution.generation,
      worker_root_message_id: input.anchor.workerRootMessageID,
      attempt_id: input.anchor.attemptID,
      canonical_evidence: input.canonicalEvidence ?? null,
      created_at: Date.now(),
    }).run()
  }))
  const recordCompletionFailure: Interface["recordCompletionFailure"] = (input) => write((tx) => Effect.gen(function* () {
    const pair = yield* requirePair(tx, input.scope)
    if (!["completion_auditor_unavailable", "completion_verdict_invalid", "completion_superseded"].includes(input.reason))
      return yield* failure("invalid_decision", "invalid_completion_failure")
    const claim = yield* tx.select().from(CompletionClaims)
      .where(eq(CompletionClaims.candidate_key, input.candidateKey)).get()
    if (!claim || claim.supervision_id !== pair.supervision_id || claim.decision_id !== input.decisionID ||
      claim.pair_revision !== input.expectedRevision || claim.owner_id !== input.execution.ownerID ||
      claim.execution_generation !== input.execution.generation)
      return yield* failure("stale", "completion_failure_claim_mismatch")
    const prior = yield* tx.select({ id: Decisions.id }).from(Decisions).where(eq(Decisions.id, input.decisionID)).get()
    if (prior || claim.operator_ended_at !== null) return yield* failure("conflict", "completion_already_settled")
    if (claim.failure_reason === input.reason) return
    if (claim.failure_reason !== null) return yield* failure("conflict", "completion_already_settled")
    yield* tx.update(CompletionClaims).set({ failure_reason: input.reason }).where(and(
      eq(CompletionClaims.candidate_key, input.candidateKey), isNull(CompletionClaims.failure_reason),
    )).run()
  }))
  const recordDecision: Interface["recordDecision"] = (scope, raw, completionFence) => write((tx) => Effect.gen(function* () {
    const result = validateDecision(raw)
    if (!result.ok) return yield* failure("invalid_decision", result.reason)
    const decision = result.value
    const pair = yield* requirePair(tx, scope)
    if (!pair.enabled) return yield* failure("disabled")
    if (!samePair(decision.anchor, keyOf(pair)) || decision.anchor.objectiveRevision !== pair.objective_revision) {
      return yield* failure("stale")
    }
    if (!allowedInTier(pair.policy.tier, decision.kind)) return yield* failure("invalid_decision", "unsupported_tier")
    // A model verdict cannot create a completion-review receipt directly.
    // Other verdict kinds preserve their existing passive decision logging,
    // but when a completion fence IS supplied (including no-objection observe)
    // require the exact current physical owner and pair revision atomically
    // with the insertion. Stop/recovery/generation transfer wins the SQLite
    // writer reservation before an objection can be saved.
    if (decision.kind === "object_completion" && !completionFence)
      return yield* failure("invalid_decision", "completion_host_fence_required")
    if (!completionFence) {
      const claim = yield* tx.select({ id: CompletionClaims.candidate_key }).from(CompletionClaims)
        .where(eq(CompletionClaims.decision_id, decision.id)).get()
      if (claim) return yield* failure("invalid_decision", "completion_host_fence_required")
    }
    if (completionFence) {
      if (decision.kind !== "observe" && decision.kind !== "object_completion")
        return yield* failure("invalid_decision", "unsupported_completion_verdict")
      if (pair.revision !== completionFence.expectedRevision)
        return yield* failure("stale", "completion_pair_revision_changed")
      if (!pair.auditor_session_id)
        return yield* failure("unsupported_target", "completion_auditor_not_bound")
      yield* requireInterruptOwner(tx, scope, completionFence.execution, decision.anchor)
      const claim = yield* tx.select().from(CompletionClaims)
        .where(eq(CompletionClaims.candidate_key, completionFence.candidateKey)).get()
      if (!claim || claim.supervision_id !== pair.supervision_id ||
        claim.epoch !== pair.epoch || claim.objective_revision !== pair.objective_revision ||
        claim.pair_revision !== pair.revision || claim.decision_id !== decision.id ||
        claim.owner_id !== completionFence.execution.ownerID ||
        claim.execution_generation !== completionFence.execution.generation ||
        claim.worker_root_message_id !== decision.anchor.workerRootMessageID ||
        claim.attempt_id !== decision.anchor.attemptID || claim.failure_reason !== null ||
        claim.operator_ended_at !== null)
        return yield* failure("invalid_decision", "completion_review_not_reserved")
      const consent = yield* activeCompletionConsent(tx, pair, decision.anchor.workerRootMessageID)
      if (!consent)
        return yield* failure("consent_required", "completion_consent_missing_or_stale")
      yield* requireCompletionQuiescent(tx, scope)
      if (claim.canonical_evidence !== null) {
        yield* requireCanonicalCompletionEvidence(tx, scope, claim.canonical_evidence)
        if (decision.evidenceRefs.some(ref => ref !== "csm_final_" + claim.canonical_evidence!.digest))
          return yield* failure("invalid_decision", "foreign_completion_evidence")
      }
    }
    const prior = yield* tx.select().from(Decisions).where(eq(Decisions.id, decision.id)).get()
    if (prior) {
      if (prior.supervision_id !== pair.supervision_id || !sameValue(prior.decision, decision)) return yield* failure("conflict", "decision_identity_collision")
      return yield* hydrateReceipt(prior)
    }
    const now = Date.now()
    if ("expiresAt" in decision && decision.expiresAt <= now) return yield* failure("stale", "expired_target")
    const row = yield* tx.insert(Decisions).values({
      id: decision.id, supervision_id: pair.supervision_id, epoch: pair.epoch,
      objective_revision: pair.objective_revision, decision, disposition: "issued", created_at: now, updated_at: now,
    }).returning().get()
    if (!row) return yield* failure("storage_unknown")
    return yield* hydrateReceipt(row)
  }))
  const reserveAdmission: Interface["reserveAdmission"] = (input) => write((tx) => Effect.gen(function* () {
    const pair = yield* requirePair(tx, input.scope)
    if (!pair.enabled) return yield* failure("disabled")
    if (!samePair(keyOf(pair), input.key)) return yield* failure("stale")
    const row = yield* tx.select().from(Decisions).where(and(
      eq(Decisions.id, input.id), eq(Decisions.supervision_id, pair.supervision_id),
    )).get()
    if (!row || row.epoch !== pair.epoch || row.objective_revision !== pair.objective_revision) return yield* failure("stale")
    if (row.disposition !== "issued" || row.detail !== null) {
      return yield* failure("conflict", "admission_already_reserved")
    }
    const receipt = yield* hydrateReceipt(row)
    if (receipt.decision.kind !== "steer" && receipt.decision.kind !== "advise") {
      return yield* failure("invalid_decision", "not_an_admissible_intervention")
    }
    if ("expiresAt" in receipt.decision && typeof receipt.decision.expiresAt === "number" && receipt.decision.expiresAt <= Date.now()) {
      return yield* failure("stale", "expired_target")
    }
    const claimed = yield* tx.update(Decisions).set({
      detail: ADMISSION_RESERVED_DETAIL, updated_at: Date.now(),
    }).where(and(
      eq(Decisions.id, input.id),
      eq(Decisions.disposition, "issued"),
      isNull(Decisions.detail),
    )).returning().get()
    if (!claimed) return yield* failure("conflict", "admission_already_reserved")
    return yield* hydrateReceipt(claimed)
  }))
  // Same BEGIN IMMEDIATE transaction as each stop CAS/receipt. Operator Stop,
  // owner release, recovery and generation transfer are writes to the same
  // SQLite database; one wins before this admission snapshot, not between
  // this check and the claim. The actual physical stop is separately fenced.
  const requireInterruptOwner = (tx: Tx, scope: Supervision.Scope,
    execution: InterruptExecutionFence | undefined, anchor: Supervision.Frontier) =>
    Effect.gen(function* () {
      if (!execution || !execution.ownerID.trim() ||
        !Number.isSafeInteger(execution.generation) || execution.generation < 1 ||
        anchor.workerSessionID !== scope.workerSessionID ||
        anchor.executionGeneration !== execution.generation) {
        return yield* failure("stale", "interrupt_execution_fence_missing")
      }
      const row = yield* tx.select().from(SessionExecutionOwnerTable).where(
        eq(SessionExecutionOwnerTable.session_id, scope.workerSessionID),
      ).get()
      if (!row || row.owner_id !== execution.ownerID || row.generation !== execution.generation ||
        row.interrupt_generation !== null || row.recovery_owner_id !== null) {
        return yield* failure("stale", "interrupt_execution_owner_changed")
      }
    })
  const reserveInterrupt: Interface["reserveInterrupt"] = (input) => write((tx) => Effect.gen(function* () {
    const pair = yield* requirePair(tx, input.scope)
    if (!pair.enabled) return yield* failure("disabled")
    if (!samePair(keyOf(pair), input.key)) return yield* failure("stale")
    // Production enable() deliberately refuses enforced mode until the exact
    // pre-effect execution gate is implemented. This reservation remains a
    // host-contract test seam; an ordinary guidance pairing cannot signal.
    if (pair.policy.tier !== "enforced") return yield* failure("unsupported_target", "hard_interrupt_not_enabled")
    const row = yield* tx.select().from(Decisions).where(and(
      eq(Decisions.id, input.id), eq(Decisions.supervision_id, pair.supervision_id),
    )).get()
    if (!row || row.epoch !== pair.epoch || row.objective_revision !== pair.objective_revision) {
      return yield* failure("stale")
    }
    if (row.disposition !== "issued" || row.detail !== null) {
      return yield* failure("conflict", "interrupt_already_reserved")
    }
    const receipt = yield* hydrateReceipt(row)
    if (receipt.decision.kind !== "interrupt" || receipt.decision.confidence !== "high") {
      return yield* failure("invalid_decision", "not_an_interrupt_verdict")
    }
    yield* requireInterruptOwner(tx, input.scope, input.execution, receipt.decision.anchor)
    const claimed = yield* tx.update(Decisions).set({
      detail: INTERRUPT_RESERVED_DETAIL, updated_at: Date.now(),
    }).where(and(
      eq(Decisions.id, input.id), eq(Decisions.disposition, "issued"),
      eq(Decisions.epoch, pair.epoch), eq(Decisions.objective_revision, pair.objective_revision),
      isNull(Decisions.detail),
    )).returning().get()
    if (!claimed) return yield* failure("conflict", "interrupt_already_reserved")
    return yield* hydrateReceipt(claimed)
  }))
  const reserveAction: Interface["reserveAction"] = (input) => write((tx) => Effect.gen(function* () {
    const pair = yield* requirePair(tx, input.scope)
    if (!pair.enabled) return yield* failure("disabled")
    if (!samePair(keyOf(pair), input.key)) return yield* failure("stale")
    // No normally admitted production pair can enter enforced mode yet.
    // The CAS still has its own tier/child/owner checks: caller claims,
    // even an auditor decision, never grant independent permission.
    if (pair.policy.tier !== "enforced") return yield* failure("unsupported_target", "action_gate_not_enabled")
    if (!pair.auditor_session_id) return yield* failure("unsupported_target", "missing_auditor_child")
    const row = yield* tx.select().from(Decisions).where(and(
      eq(Decisions.id, input.id), eq(Decisions.supervision_id, pair.supervision_id),
    )).get()
    if (!row || row.epoch !== pair.epoch || row.objective_revision !== pair.objective_revision) {
      return yield* failure("stale")
    }
    if (row.disposition !== "issued" || row.detail !== null) {
      return yield* failure("conflict", "action_already_reserved")
    }
    const receipt = yield* hydrateReceipt(row)
    const action = validateActionKey(input.action)
    if (receipt.decision.kind !== "approve_action" || receipt.decision.confidence !== "high" ||
      !action || !sameExactAction(receipt.decision.action, action)) {
      return yield* failure("invalid_decision", "not_exact_action_approval")
    }
    if (receipt.decision.expiresAt <= Date.now()) return yield* failure("stale", "expired_action_approval")
    yield* requireInterruptOwner(tx, input.scope, input.execution, receipt.decision.anchor)
    // PRIMARY KEY physicalCallKey is shared by all verdict IDs concerning a
    // single callID. The unique decision_id index also forbids one verdict
    // from admitting a different call. Both constraints are in the same WAL
    // transaction as the exact-issued->reserved receipt CAS.
    const now = Date.now()
    const claim = yield* tx.insert(Claims).values({
      call_key: physicalCallKey(action),
      supervision_id: pair.supervision_id,
      epoch: pair.epoch,
      objective_revision: pair.objective_revision,
      decision_id: input.id,
      action_digest: exactActionDigest(action),
      owner_id: input.execution.ownerID,
      execution_generation: input.execution.generation,
      created_at: now,
    }).onConflictDoNothing().returning().get()
    if (!claim) return yield* failure("conflict", "physical_tool_call_already_claimed")
    const changed = yield* tx.update(Decisions).set({
      detail: ACTION_RESERVED_DETAIL, updated_at: now,
    }).where(and(
      eq(Decisions.id, input.id), eq(Decisions.supervision_id, pair.supervision_id),
      eq(Decisions.disposition, "issued"),
      eq(Decisions.epoch, pair.epoch), eq(Decisions.objective_revision, pair.objective_revision),
      isNull(Decisions.detail),
    )).returning().get()
    if (!changed) return yield* failure("conflict", "action_already_reserved")
    return yield* hydrateReceipt(changed)
  }))
  const transition: Interface["transition"] = (input) => write((tx) => Effect.gen(function* () {
    const pair = yield* requirePair(tx, input.scope)
    if (!samePair(keyOf(pair), input.key)) return yield* failure("stale")
    if (!pair.enabled) return yield* failure("disabled")
    const row = yield* tx.select().from(Decisions).where(and(
      eq(Decisions.id, input.id), eq(Decisions.supervision_id, pair.supervision_id),
    )).get()
    if (!row || row.epoch !== pair.epoch || row.objective_revision !== pair.objective_revision) return yield* failure("stale")
    const receipt = yield* hydrateReceipt(row)
    const detail = input.detail ?? null
    if (!validDetail(detail) || !allowedTransition(receipt.decision.kind, input.expected, input.next)) {
      return yield* failure("invalid_transition")
    }
    if (row.disposition === input.next && row.detail === detail) return receipt
    if (row.disposition !== input.expected) return yield* failure("stale")
    // A verdict itself is not evidence of host admission. The two kinds
    // have DIFFERENT exclusive rights: SessionInput delivery vs. physical stop
    // signaling. The callback's accepted signal receipt is not yet proof of
    // provider teardown or external rollback.
    if (input.expected === "issued" && input.next === "admitted") {
      const expectedDetail = receipt.decision.kind === "interrupt"
        ? INTERRUPT_RESERVED_DETAIL
        : receipt.decision.kind === "approve_action"
          ? ACTION_RESERVED_DETAIL : ADMISSION_RESERVED_DETAIL
      if (row.detail !== expectedDetail) {
        return yield* failure("invalid_transition", "host_admission_not_reserved")
      }
      // Accepted provider stop is distinct from observed physical teardown.
      // If the human stopped or the durable execution owner transferred while
      // callback settlement was pending, do not report a false admitted stop.
      if (receipt.decision.kind === "interrupt") {
        yield* requireInterruptOwner(tx, input.scope, input.execution, receipt.decision.anchor)
      }
    }
    if (receipt.decision.kind === "approve_action" &&
      ((input.expected === "issued" && input.next === "admitted") ||
        (input.expected === "admitted" && input.next === "applied"))) {
      const action = validateActionKey(input.action)
      if (!action || !sameExactAction(action, receipt.decision.action)) {
        return yield* failure("invalid_transition", "action_target_not_exact")
      }
      yield* requireInterruptOwner(tx, input.scope, input.execution, receipt.decision.anchor)
      const claimed = yield* tx.select().from(Claims).where(and(
        eq(Claims.decision_id, input.id), eq(Claims.call_key, physicalCallKey(action)),
      )).get()
      if (!claimed || claimed.supervision_id !== pair.supervision_id ||
        claimed.epoch !== pair.epoch || claimed.objective_revision !== pair.objective_revision ||
        claimed.owner_id !== input.execution!.ownerID ||
        claimed.execution_generation !== input.execution!.generation ||
        claimed.action_digest !== exactActionDigest(action)) {
        return yield* failure("invalid_transition", "physical_action_not_claimed")
      }
    }
    const now = Date.now()
    if ("expiresAt" in receipt.decision && receipt.decision.expiresAt <= now &&
      (input.next === "admitted" || input.next === "applied")) return yield* failure("stale", "expired_target")
    const changed = yield* tx.update(Decisions).set({
      disposition: input.next, detail, updated_at: now,
    }).where(and(eq(Decisions.id, input.id), eq(Decisions.disposition, input.expected))).returning().get()
    if (!changed) return yield* failure("storage_unknown")
    return yield* hydrateReceipt(changed)
  }))
  const receipt: Interface["receipt"] = (scope, id) => read((tx) => Effect.gen(function* () {
    const pair = yield* lookupPair(tx, scope)
    if (!pair) return undefined
    const row = yield* tx.select().from(Decisions).where(and(
      eq(Decisions.id, id), eq(Decisions.supervision_id, pair.supervision_id),
    )).get()
    return row ? yield* hydrateReceipt(row) : undefined
  }))
  const history: Interface["history"] = (scope, limit, before) => read((tx) => Effect.gen(function* () {
    const pair = yield* lookupPair(tx, scope)
    if (!pair) return []
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      (before && (!Number.isSafeInteger(before.createdAt) || before.createdAt < 0))) {
      return yield* failure("conflict", "invalid_history_window")
    }
    const rows = yield* tx.select().from(Decisions).where(and(
      eq(Decisions.supervision_id, pair.supervision_id),
      before ? or(lt(Decisions.created_at, before.createdAt),
        and(eq(Decisions.created_at, before.createdAt), lt(Decisions.id, before.id))) : undefined,
    )).orderBy(desc(Decisions.created_at), desc(Decisions.id)).limit(limit).all()
    return yield* Effect.forEach(rows, hydrateReceipt)
  }))
  const status: Interface["status"] = (scope) => read((tx) => Effect.gen(function* () {
    const row = yield* lookupPair(tx, scope)
    if (!row) return undefined
    const pair = yield* hydratePair(row)
    const latest = yield* tx.select().from(Decisions).where(eq(Decisions.supervision_id, pair.key.supervisionID)).orderBy(
      desc(Decisions.created_at), desc(Decisions.id)).limit(1).get().pipe(Effect.orDie)
    const receipt = latest ? yield* hydrateReceipt(latest) : undefined
    // A claimed physical stop can have fired before its acknowledgment was
    // persisted. After restart, issued+reserved is NOT a "pending" action
    // eligible for replay. Preserve the forensic receipt exactly, but report
    // public status as unknown until an explicit reconciliation authority
    // proves the outcome. No read path mutates durable decisions.
    const unconfirmedInterrupt = receipt?.decision.kind === "interrupt" &&
      latest?.disposition === "issued" && latest?.detail === INTERRUPT_RESERVED_DETAIL
    const unconfirmedAction = receipt?.decision.kind === "approve_action" &&
      latest?.disposition === "issued" && latest?.detail === ACTION_RESERVED_DETAIL
    const unconfirmedEffect = unconfirmedInterrupt || unconfirmedAction
    const human = yield* latestHuman(tx, scope)
    const root = human && genuineHuman(human, SessionMessage.ID.make(human.id)) ? SessionMessage.ID.make(human.id) : null
    const consent = root ? yield* activeCompletionConsent(tx, row, root) : undefined
    const storedConsent = decodeCompletionConsent(row.completion_consent)
    // Canonical product finalizer claims only. Synthetic LAB-only receipts,
    // ordinary streaming observes, and unrelated newest decisions must not
    // masquerade as terminal verification.
    const claim = yield* tx.select().from(CompletionClaims).where(and(
      eq(CompletionClaims.supervision_id, row.supervision_id),
      root && storedConsent?.rootMessageID === root ? eq(CompletionClaims.worker_root_message_id, root) : undefined,
      isNotNull(CompletionClaims.canonical_evidence),
    )).orderBy(desc(CompletionClaims.created_at), desc(CompletionClaims.candidate_key)).limit(1).get()
    let completion: Supervision.CompletionStatus = {
      state: consent ? "not_reviewed" : "not_armed",
      rootMessageID: root, assistantMessageID: null, decisionID: null,
      correction: "none", allowOneCorrection: consent?.allowOneCorrection === true,
      reason: consent ? "no_canonical_review_receipt" : null, independentTaskProof: false,
    }
    // An armed but queued genuine root is not yet active review authority.
    if (!consent && root && row.enabled && storedConsent?.rootMessageID === root &&
      storedConsent.epoch === row.epoch && storedConsent.objectiveRevision === row.objective_revision &&
      storedConsent.humanAdmittedSeq === human?.admitted_seq && human?.promoted_seq === null) {
      const task = storedConsent.operatorTaskDigest === undefined ? undefined
        : yield* readOperatorTaskFrom(tx, human, storedConsent.atomicTaskAdmission === true)
      if (storedConsent.operatorTaskDigest === undefined ||
        (task?.digest === storedConsent.operatorTaskDigest && task.text === storedConsent.objective))
        completion = { ...completion, state: "not_reviewed", reason: "human_root_not_promoted",
          allowOneCorrection: storedConsent.allowOneCorrection === true }
    }
    if (claim && claim.canonical_evidence) {
      const binding = claim.canonical_evidence
      const candidate = { ...completion, assistantMessageID: SessionMessage.ID.make(binding.assistantMessageID),
        decisionID: claim.decision_id, rootMessageID: SessionMessage.ID.make(claim.worker_root_message_id) }
      const currentEvidence = yield* readCanonicalCompletionEvidenceFrom(tx, binding)
      const exactRoot = root === claim.worker_root_message_id
      const exactEvidence = currentEvidence.status === "available" && currentEvidence.digest === binding.digest
      const currentClaim = row.enabled && !!consent && exactRoot && exactEvidence &&
        claim.epoch === row.epoch && claim.objective_revision === row.objective_revision &&
        claim.pair_revision === row.revision
      const verdictRow = yield* tx.select().from(Decisions).where(and(
        eq(Decisions.id, claim.decision_id), eq(Decisions.supervision_id, row.supervision_id),
      )).get()
      const verdict = verdictRow ? yield* hydrateReceipt(verdictRow) : undefined
      const exactVerdict = verdict && (verdict.decision.kind === "observe" || verdict.decision.kind === "object_completion") &&
        verdict.decision.anchor.workerRootMessageID === claim.worker_root_message_id &&
        verdict.decision.anchor.attemptID === claim.attempt_id &&
        verdict.decision.anchor.epoch === claim.epoch && verdict.decision.anchor.objectiveRevision === claim.objective_revision &&
        verdict.decision.anchor.executionGeneration === claim.execution_generation &&
        verdict.decision.evidenceRefs.every(ref => ref === "csm_final_" + binding.digest)
      let correction: Supervision.CompletionStatus["correction"] = "none"
      if (claim.correction_input_id !== null) {
        const entry = yield* tx.select().from(SessionInputTable).where(and(
          eq(SessionInputTable.id, SessionMessage.ID.make(claim.correction_input_id)),
          eq(SessionInputTable.session_id, scope.workerSessionID),
        )).get()
        correction = !entry ? "unknown" : entry.revoked_seq !== null ? "revoked"
          : entry.promoted_seq !== null ? "promoted" : "queued"
      }
      if (claim.operator_ended_at !== null && exactRoot && exactEvidence && exactVerdict &&
          verdict.decision.kind === "object_completion") {
        completion = { ...candidate, state: "operator_ended", allowOneCorrection: false,
          reason: "operator_ended_despite_objection", correction }
      } else if (!currentClaim) {
        // Do not attribute an old claim's verdict or proof to the new task.
        completion = { ...completion, state: "stale", reason: "completion_candidate_superseded" }
      } else if (exactVerdict && verdict && ["issued", "admitted", "applied", "acknowledged"].includes(verdict.disposition)) {
        completion = { ...candidate, state: verdict.decision.kind === "object_completion" ? "objected" : "no_objection",
          correction, reason: null }
      } else if (claim.failure_reason !== null && !verdict) {
        completion = { ...candidate, state: "unavailable", reason: claim.failure_reason, correction }
      } else {
        const owner = yield* tx.select().from(SessionExecutionOwnerTable)
          .where(eq(SessionExecutionOwnerTable.session_id, scope.workerSessionID)).get()
        const liveOwner = owner?.owner_id === claim.owner_id && owner.generation === claim.execution_generation &&
          owner.interrupt_generation === null && owner.recovery_owner_id === null
        const conflict = yield* completionConflictFrom(tx, scope)
        completion = { ...candidate, state: "outcome_unknown",
          reason: conflict ?? (liveOwner && !verdict ? "completion_review_receipt_unconfirmed" : "completion_owner_or_receipt_unconfirmed"),
          correction }
      }
    }
    return Schema.decodeUnknownSync(Supervision.Status)({
      // Durable status cannot assert a live reviewer. A bound auditor Session
      // proves identity, not a process-local attachment after restart.
      pair, phase: !pair.enabled ? "disabled" : unconfirmedEffect
        ? "degraded" : pair.auditorSessionID === null ? "starting" : "unknown",
      capabilities: { observe: true, softSteer: pair.policy.tier === "guidance",
        // Recording an object_completion verdict is not an independently
        // executed host finalization handshake. Until a real explicitly opted-in
        // owner is wired at the worker finish boundary, do not advertise it.
        hardSteer: false, enforce: false, completionReview: false },
      coverage: null, latestDecision: receipt?.decision ?? null,
      latestDisposition: unconfirmedEffect ? "unknown" : receipt?.disposition ?? null,
      blocked: unconfirmedInterrupt ? "interrupt_signal_outcome_unconfirmed"
        : unconfirmedAction ? "action_leaf_outcome_unconfirmed" : null,
      cursor: latest ? `${latest.created_at}:${latest.id}` : null,
      completion,
    }, { onExcessProperty: "error" })
  }))
  return Service.of({ current, enable, disable, amendObjective, grantCompletionConsent, revokeCompletionConsent, endDespiteCompletionObjection, previewCompletionControl, applyCompletionControl, previewStagedCompletion, currentCompletionConsent, bindAuditor, reserveCompletionReview, recordCompletionFailure, recordDecision, reserveAdmission, reserveInterrupt, reserveAction, transition, receipt, history, status })
  }))
export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
