import { sql } from "drizzle-orm"
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { Supervision } from "@opencode-ai/schema/supervision"
import { SessionTable } from "../session/sql"
import type { CompletionConsent } from "./completion-consent"
import type { CompletionEvidenceBinding } from "./completion-evidence"

/** Durable desired state only; never a claim of live attachment or execution. */
export const SupervisionPairTable = sqliteTable("supervision_pair", {
  worker_session_id: text().$type<Supervision.PairKey["workerSessionID"]>().primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  supervision_id: text().$type<Supervision.ID>().notNull().unique(),
  auditor_session_id: text().$type<Supervision.Pair["auditorSessionID"] & string>()
    .references(() => SessionTable.id, { onDelete: "set null" }),
  scope: text({ mode: "json" }).$type<Supervision.Scope>().notNull(),
  policy: text({ mode: "json" }).$type<Supervision.Policy>().notNull(),
  enabled: integer({ mode: "boolean" }).notNull(),
  epoch: integer().notNull(),
  revision: integer().notNull(),
  activation_revision: integer().notNull(),
  objective_revision: integer().notNull(),
  completion_consent: text({ mode: "json" }).$type<CompletionConsent>(),
  created_at: integer().notNull(),
  updated_at: integer().notNull(),
}, (t) => [
  uniqueIndex("supervision_pair_auditor_idx").on(t.auditor_session_id),
  check("supervision_pair_revision_check", sql`${t.epoch} > 0 and ${t.revision} >= ${t.activation_revision} and ${t.activation_revision} > 0 and ${t.objective_revision} > 0`),
])

/**
 * One physical tool call may be authorized once, regardless of distinct
 * auditor verdict IDs, changed digests or reissued proposal nonces.
 * call_key is a host-derived SHA-256 of pair + objective + physical attempt
 * + callID. A reserved claim is intent, NOT proof an effect was committed.
 */
export const SupervisionActionClaimTable = sqliteTable("supervision_action_claim", {
  call_key: text().primaryKey(),
  supervision_id: text().$type<Supervision.ID>().notNull()
    .references(() => SupervisionPairTable.supervision_id, { onDelete: "cascade" }),
  epoch: integer().notNull(),
  objective_revision: integer().notNull(),
  decision_id: text().$type<Supervision.DecisionID>().notNull()
    .references(() => SupervisionDecisionTable.id, { onDelete: "cascade" }),
  action_digest: text().notNull(),
  owner_id: text().notNull(),
  execution_generation: integer().notNull(),
  created_at: integer().notNull(),
}, (t) => [
  uniqueIndex("supervision_action_claim_decision_idx").on(t.decision_id),
  index("supervision_action_claim_pair_idx").on(t.supervision_id, t.epoch, t.objective_revision),
])

/**
 * One durable right to issue ONE model review for an exact host-minted
 * completion candidate. Reservation is deliberately NOT a verdict or proof
 * the remote auditor ran or settled; a crashed/uncertain reservation cannot
 * cause an automatic replay. New evidence has a distinct candidate key.
 */
export const SupervisionCompletionReviewClaimTable = sqliteTable("supervision_completion_review_claim", {
  candidate_key: text().primaryKey(),
  supervision_id: text().$type<Supervision.ID>().notNull()
    .references(() => SupervisionPairTable.supervision_id, { onDelete: "cascade" }),
  epoch: integer().notNull(),
  objective_revision: integer().notNull(),
  pair_revision: integer().notNull(),
  decision_id: text().$type<Supervision.DecisionID>().notNull(),
  owner_id: text().notNull(),
  execution_generation: integer().notNull(),
  worker_root_message_id: text().notNull(),
  attempt_id: text().notNull(),
  canonical_evidence: text({ mode: "json" }).$type<CompletionEvidenceBinding>(),
  correction_input_id: text(),
  failure_reason: text().$type<"completion_auditor_unavailable" | "completion_verdict_invalid" | "completion_superseded">(),
  operator_ended_at: integer(),
  created_at: integer().notNull(),
}, (t) => [
  uniqueIndex("supervision_completion_review_claim_decision_idx").on(t.decision_id),
  uniqueIndex("supervision_completion_correction_input_idx").on(t.correction_input_id),
  index("supervision_completion_review_claim_pair_idx").on(t.supervision_id, t.epoch, t.objective_revision),
])

/** A bounded semantic decision, not a second raw model-output history. */
export const SupervisionDecisionTable = sqliteTable("supervision_decision", {
  id: text().$type<Supervision.DecisionID>().primaryKey(),
  supervision_id: text().$type<Supervision.ID>().notNull()
    .references(() => SupervisionPairTable.supervision_id, { onDelete: "cascade" }),
  epoch: integer().notNull(),
  objective_revision: integer().notNull(),
  decision: text({ mode: "json" }).$type<Supervision.Decision>().notNull(),
  disposition: text().$type<Supervision.Disposition>().notNull(),
  detail: text(),
  created_at: integer().notNull(),
  updated_at: integer().notNull(),
}, (t) => [
  index("supervision_decision_history_idx").on(t.supervision_id, t.created_at, t.id),
  index("supervision_decision_pending_idx").on(t.supervision_id, t.epoch, t.objective_revision, t.disposition),
  check("supervision_decision_disposition_check", sql`${t.disposition} in ('issued','admitted','applied','acknowledged','superseded','rejected','expired','unknown')`),
])