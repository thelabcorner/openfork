import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { Goal } from "@opencode-ai/schema/goal"
import type { ModelV2 } from "../model"
import { ProjectTable } from "../project/sql"
import { WorkspaceTable } from "../control-plane/workspace.sql"
import { SessionTable } from "../session/sql"

/**
 * Historical-only status shape for archived Goal step rows. Active Goal
 * contracts no longer expose steps; this physical column remains so old rows
 * stay readable and losslessly preserved.
 */
export type HistoricalStepStatus = "pending" | "active" | "blocked" | "completed" | "cancelled"

export const GoalTable = sqliteTable(
  "goal",
  {
    id: text().$type<Goal.ID>().primaryKey(),
    project_id: text()
      .$type<typeof ProjectTable.$inferSelect.id>()
      .notNull()
      .references(() => ProjectTable.id, { onDelete: "cascade" }),
    workspace_id: text()
      .$type<typeof WorkspaceTable.$inferSelect.id>()
      .references(() => WorkspaceTable.id, { onDelete: "set null" }),
    title: text().notNull(),
    objective: text().notNull(),
    constraints: text({ mode: "json" }).$type<string[]>().notNull().default([]),
    status: text().$type<Goal.Status>().notNull().default("draft"),
    revision: integer().notNull().default(0),
    auditor_runs: integer().notNull().default(0),
    auditor_policy: text({ mode: "json" }).$type<Goal.AuditorPolicy>().notNull().default({}),
    blocker: text(),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
    time_updated: integer()
      .notNull()
      .$default(() => Date.now()),
    time_completed: integer(),
    time_active_ms: integer().notNull().default(0),
    time_active_since: integer(),
  },
  (table) => [
    index("goal_project_status_updated_idx").on(table.project_id, table.status, table.time_updated),
    index("goal_workspace_status_updated_idx").on(table.workspace_id, table.status, table.time_updated),
  ],
)

export const GoalCriterionTable = sqliteTable(
  "goal_criterion",
  {
    id: text().$type<Goal.CriterionID>().primaryKey(),
    goal_id: text()
      .$type<Goal.ID>()
      .notNull()
      .references(() => GoalTable.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    description: text().notNull(),
    status: text().$type<Goal.CriterionStatus>().notNull().default("pending"),
  },
  (table) => [
    uniqueIndex("goal_criterion_goal_position_idx").on(table.goal_id, table.position),
    index("goal_criterion_goal_status_idx").on(table.goal_id, table.status),
  ],
)

export const GoalStepTable = sqliteTable(
  "goal_step",
  {
    id: text().$type<Goal.StepID>().primaryKey(),
    goal_id: text()
      .$type<Goal.ID>()
      .notNull()
      .references(() => GoalTable.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    title: text().notNull(),
    description: text().notNull(),
    status: text().$type<HistoricalStepStatus>().notNull().default("pending"),
    assigned_session_id: text()
      .$type<typeof SessionTable.$inferSelect.id>()
      .references(() => SessionTable.id, { onDelete: "set null" }),
    attempts: integer().notNull().default(0),
    time_started: integer(),
    time_completed: integer(),
  },
  (table) => [
    uniqueIndex("goal_step_goal_position_idx").on(table.goal_id, table.position),
    index("goal_step_goal_status_idx").on(table.goal_id, table.status),
    index("goal_step_session_idx").on(table.assigned_session_id),
  ],
)

/** One focused Goal per Session; one Goal may be focused by many Sessions. */
export const GoalFocusTable = sqliteTable(
  "goal_focus",
  {
    session_id: text()
      .$type<typeof SessionTable.$inferSelect.id>()
      .primaryKey()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    goal_id: text()
      .$type<Goal.ID>()
      .notNull()
      .references(() => GoalTable.id, { onDelete: "cascade" }),
    role: text().$type<Goal.FocusRole>().notNull().default("owner"),
    focused_at: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [index("goal_focus_goal_idx").on(table.goal_id)],
)

/**
 * Stable host-owned auditor Session for one parent Session working one Goal.
 * A parent can work many Goals over time, but each (parent, Goal) pair reuses
 * exactly one auditor transcript. Auditor Sessions are children for navigation,
 * not Goal focus owners.
 */
export const GoalAuditorSessionTable = sqliteTable(
  "goal_auditor_session",
  {
    parent_session_id: text()
      .$type<typeof SessionTable.$inferSelect.id>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    goal_id: text()
      .$type<Goal.ID>()
      .notNull()
      .references(() => GoalTable.id, { onDelete: "cascade" }),
    auditor_session_id: text()
      .$type<typeof SessionTable.$inferSelect.id>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [
    primaryKey({ columns: [table.parent_session_id, table.goal_id] }),
    uniqueIndex("goal_auditor_session_session_idx").on(table.auditor_session_id),
    index("goal_auditor_session_goal_idx").on(table.goal_id),
  ],
)

/**
 * Durable continuation cursor for Goal Mode.
 *
 * A reservation is written after a completed provider cycle and claimed before
 * the next autonomous cycle begins. Keeping the operational cursor separate
 * from Goal specification state means a process crash cannot manufacture Goal
 * progress, and user-owned Goal revisions remain independent from runner
 * bookkeeping.
 */
export const GoalAutomationTable = sqliteTable(
  "goal_automation",
  {
    session_id: text()
      .$type<typeof SessionTable.$inferSelect.id>()
      .primaryKey()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    goal_id: text()
      .$type<Goal.ID>()
      .notNull()
      .references(() => GoalTable.id, { onDelete: "cascade" }),
    audit_requested_at: integer(),
    /** Number of consecutive retryable auditor infrastructure failures, not
     * worker cycles or Goal-progress attempts. Never a termination ceiling. */
    audit_retry_count: integer().notNull().default(0),
    auditing_at: integer(),
    auditor_session_id: text().$type<typeof SessionTable.$inferSelect.id>(),
    runtime_error: text(),
    reservation_id: text(),
    reservation_owner: text(),
    reservation_created_at: integer(),
    continuation_source_message_id: text(),
    /**
     * Frozen semantic-User admission sequence observed when this continuation
     * was authorized. SessionInput admission compares against this exact value;
     * it is never refreshed at materialization time.
     */
    continuation_expected_user_seq: integer(),
    continuation_prompt: text(),
    /** A validated auditor decision awaiting Goal reconciliation. Retain it
     * across interrupted settlement and process restart so recovery does not
     * regenerate an expensive and potentially different model verdict. */
    staged_audit: text({ mode: "json" }).$type<{
      readonly attemptID: string
      readonly auditorSessionID: string
      readonly goalRevision: number
      readonly verdict: Goal.AuditorVerdict
      readonly model?: ModelV2.Ref
      readonly origin: "user" | "automatic"
      readonly reservationID?: string
      readonly sourceMessageID: string
      readonly expectedLatestUserSeq?: number
    }>(),
    time_updated: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [
    index("goal_automation_goal_idx").on(table.goal_id),
    uniqueIndex("goal_automation_reservation_idx").on(table.reservation_id),
  ],
)

/**
 * Evidence deliberately keeps external references as scalar IDs instead of
 * foreign keys. Session/checkpoint/message cleanup must not erase the fact that
 * evidence existed when the Goal was verified.
 */
export const GoalEvidenceTable = sqliteTable(
  "goal_evidence",
  {
    id: text().$type<Goal.EvidenceID>().primaryKey(),
    goal_id: text()
      .$type<Goal.ID>()
      .notNull()
      .references(() => GoalTable.id, { onDelete: "cascade" }),
    criterion_id: text().$type<Goal.CriterionID>(),
    step_id: text().$type<Goal.StepID>(),
    type: text().notNull(),
    session_id: text(),
    message_id: text(),
    checkpoint_id: text(),
    path: text(),
    commit_sha: text(),
    summary: text().notNull(),
    verdict: text(),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [
    index("goal_evidence_goal_created_idx").on(table.goal_id, table.time_created),
    index("goal_evidence_criterion_idx").on(table.criterion_id),
    index("goal_evidence_step_idx").on(table.step_id),
  ],
)

/** Append-only Goal-domain audit history, separate from transient UI events. */
export const GoalEventTable = sqliteTable(
  "goal_event",
  {
    id: text().$type<Goal.AuditEventID>().primaryKey(),
    goal_id: text()
      .$type<Goal.ID>()
      .notNull()
      .references(() => GoalTable.id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    type: text().$type<Goal.AuditEventType>().notNull(),
    actor: text().$type<Goal.AuditActor>().notNull(),
    payload: text({ mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [
    uniqueIndex("goal_event_goal_seq_idx").on(table.goal_id, table.seq),
    index("goal_event_goal_created_idx").on(table.goal_id, table.time_created),
  ],
)
