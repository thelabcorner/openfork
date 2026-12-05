import { blob, check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { sql } from "drizzle-orm"
import type { OxpActivitySchema } from "./schema"

export const OxpParentActivityTable = sqliteTable(
  "oxp_parent_activity",
  {
    id: text().$type<OxpActivitySchema.ActivityID>().primaryKey(),
    title: text(),
    title_user_set: integer({ mode: "boolean" }).notNull().default(false),
    first_seen_at: integer().notNull(),
    last_seen_at: integer().notNull(),
    call_count: integer().notNull().default(0),
    failure_count: integer().notNull().default(0),
    augmentation_calls: integer().notNull().default(0),
    supervision_calls: integer().notNull().default(0),
    delegation_calls: integer().notNull().default(0),
    observed_epoch_count: integer().notNull().default(0),
    last_tool: text(),
    last_root_alias: text(),
    time_archived: integer(),
  },
  (table) => [index("oxp_parent_activity_last_seen_idx").on(table.time_archived, table.last_seen_at, table.id)],
)
export const OxpCorrelationRefTable = sqliteTable(
  "oxp_correlation_ref",
  {
    scheme: text().notNull(),
    digest: text().notNull(),
    activity_id: text()
      .$type<OxpActivitySchema.ActivityID>()
      .notNull()
      .references(() => OxpParentActivityTable.id, { onDelete: "cascade" }),
    scope: text().$type<OxpActivitySchema.CorrelationScope>().notNull(),
    first_seen_at: integer().notNull(),
    last_seen_at: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scheme, table.digest] }),
    index("oxp_correlation_ref_activity_idx").on(table.activity_id),
  ],
)

export const OxpInvocationTable = sqliteTable(
  "oxp_invocation",
  {
    id: text().$type<OxpActivitySchema.InvocationID>().primaryKey(),
    activity_id: text()
      .$type<OxpActivitySchema.ActivityID>()
      .notNull()
      .references(() => OxpParentActivityTable.id, { onDelete: "cascade" }),
    host_run_id: text().notNull(),
    observed_epoch: integer(),
    plane: text().$type<OxpActivitySchema.Plane>().notNull(),
    tool: text().notNull(),
    action: text(),
    root_id: text(),
    root_alias: text(),
    status: text().$type<OxpActivitySchema.Status>().notNull().default("running"),
    error_code: text(),
    mutation_attempted: integer({ mode: "boolean" }).notNull().default(false),
    mutation_committed: integer({ mode: "boolean" }).notNull().default(false),
    safe_summary: text({ mode: "json" }).$type<OxpActivitySchema.SafeSummary>(),
    context_request_chars: integer(),
    context_request_source: text().$type<OxpActivitySchema.ContextExactSource>(),
    context_request_schema: text().$type<OxpActivitySchema.ContextSchema>(),
    context_result_chars: integer(),
    context_result_source: text().$type<OxpActivitySchema.ContextExactSource>(),
    context_result_schema: text().$type<OxpActivitySchema.ContextSchema>(),
    time_started: integer().notNull(),
    time_completed: integer(),
  },
  (table) => [
    index("oxp_invocation_activity_started_idx").on(table.activity_id, table.time_started, table.id),
    index("oxp_invocation_activity_status_started_idx").on(table.activity_id, table.status, table.time_started),
    index("oxp_invocation_activity_host_epoch_idx").on(table.activity_id, table.host_run_id, table.observed_epoch),
    index("oxp_invocation_status_host_idx").on(table.status, table.host_run_id),
    index("oxp_invocation_started_idx").on(table.time_started),
  ],
)

export const OxpInvocationDetailTable = sqliteTable("oxp_invocation_detail", {
  invocation_id: text()
    .$type<OxpActivitySchema.InvocationID>()
    .primaryKey()
    .references(() => OxpInvocationTable.id, { onDelete: "cascade" }),
  request: text({ mode: "json" }).$type<OxpActivitySchema.InvocationDetail>(),
  outcome: text({ mode: "json" }).$type<OxpActivitySchema.InvocationDetail>(),
})

export const OxpHistoryPayloadTable = sqliteTable(
  "oxp_history_payload",
  {
    invocation_id: text()
      .$type<OxpActivitySchema.InvocationID>()
      .primaryKey()
      .references(() => OxpInvocationTable.id, { onDelete: "cascade" }),
    activity_id: text().$type<OxpActivitySchema.ActivityID>().notNull(),
    admitted_seq: integer(),
    settled_seq: integer(),
    request_provenance: text()
      .$type<OxpActivitySchema.HistoryProvenance>()
      .notNull()
      .default("original"),
    outcome_provenance: text()
      .$type<OxpActivitySchema.HistoryProvenance>()
      .notNull()
      .default("original"),
    request_state: text()
      .$type<OxpActivitySchema.HistoryPayloadState>()
      .notNull()
      .default("inline"),
    outcome_state: text()
      .$type<OxpActivitySchema.HistoryPayloadState>()
      .notNull()
      .default("inline"),
    truncated: integer({ mode: "boolean" }).notNull().default(false),
    redacted: integer({ mode: "boolean" }).notNull().default(false),
    media_omitted: integer({ mode: "boolean" }).notNull().default(false),
    migrated_from: text(),
  },
  (table) => [index("oxp_history_payload_activity_idx").on(table.activity_id)],
)

export const OxpInvocationLinkTable = sqliteTable(
  "oxp_invocation_link",
  {
    invocation_id: text()
      .$type<OxpActivitySchema.InvocationID>()
      .notNull()
      .references(() => OxpInvocationTable.id, { onDelete: "cascade" }),
    kind: text().$type<OxpActivitySchema.LinkKind>().notNull(),
    ref: text().notNull(),
    label: text(),
    relation: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.invocation_id, table.kind, table.ref, table.relation],
    }),
    index("oxp_invocation_link_ref_idx").on(table.kind, table.ref),
  ],
)

/**
 * S1a.3 named immutable canonical-byte snapshot owner.
 *
 * `payload_id` is `sha256:` plus the 64 lowercase hex characters of the exact
 * stored `payload` bytes. `payload_bytes` is the exact BLOB length. `refs` is
 * advisory; the outbox `payload_ref` FK is authoritative for lifetime. FK
 * alone cannot prove byte/SHA equality, so the migration trigger supplement
 * rejects identity mutation and content-addressed outbox rows whose stored
 * byte length does not match the snapshot. The future producer/drainer must
 * still verify the full SHA at insert/read and quarantine mismatches; that
 * runtime owner is not enabled here.
 */
export const OxpHistoryPayloadSnapshotTable = sqliteTable(
  "oxp_history_payload_snapshot",
  {
    payload_id: text().primaryKey(),
    payload_bytes: integer().notNull(),
    payload: blob().notNull(),
    refs: integer().notNull().default(0),
    created_at: integer().notNull(),
    retired_at: integer(),
    last_failure_code: text(),
  },
  (table) => [
    index("oxp_history_payload_snapshot_refs_retired_idx").on(table.refs, table.retired_at),
    check(
      "oxp_history_payload_snapshot_id_check",
      sql`length(${table.payload_id}) = 71 AND substr(${table.payload_id}, 1, 7) = 'sha256:' AND substr(${table.payload_id}, 8) NOT GLOB '*[^0-9a-f]*'`,
    ),
    check(
      "oxp_history_payload_snapshot_bytes_check",
      sql`${table.payload_bytes} > 65536 AND ${table.payload_bytes} <= 1048576`,
    ),
    check("oxp_history_payload_snapshot_blob_check", sql`typeof(${table.payload}) = 'blob'`),
    check(
      "oxp_history_payload_snapshot_length_check",
      sql`length(${table.payload}) = ${table.payload_bytes}`,
    ),
    check("oxp_history_payload_snapshot_refs_check", sql`${table.refs} >= 0`),
    check(
      "oxp_history_payload_snapshot_retired_check",
      sql`${table.retired_at} IS NULL OR ${table.refs} = 0`,
    ),
    check("oxp_history_payload_snapshot_created_check", sql`${table.created_at} > 0`),
    check(
      "oxp_history_payload_snapshot_failure_code_check",
      sql`${table.last_failure_code} IS NULL OR (length(${table.last_failure_code}) BETWEEN 1 AND 64 AND ${table.last_failure_code} NOT GLOB '*[^A-Za-z0-9_.:-]*')`,
    ),
  ],
)

/**
 * S1a.3 dormant OXP history-projection outbox schema.
 *
 * The payload is the exact immutable S0 canonical EventV2 envelope bytes or a
 * content-addressed reference to an immutable snapshot. It is NEVER a mutable
 * OxpInvocationDetail pointer: the current history request/outcome payload is
 * not the activity detail projection. Large transcript strings use the
 * content-addressed form; only small exact payloads are inlined. No S1a code
 * writes or drains this table; activity/recorder behavior is unchanged.
 *
 * `payload_inline` is an exact BLOB, never TEXT/JSON-coerced. The status state
 * machine is explicit: a first pending attempt is attempts=0, code NULL,
 * next=0; a transient retry is attempts>0, a bounded typed code, next>0;
 * published rows have published_at/event_seq and no failure code (attempts and
 * next may remain as last-attempt diagnostics); quarantined rows have
 * quarantined_at and a bounded typed code. Both activity and invocation FKs
 * are ON DELETE RESTRICT so retention cannot orphan a pending row. The unique
 * event id and per-activity sequence indexes make duplicate exact events and
 * per-activity FIFO explicit. FK alone does not prove the immutable SHA, so the
 * migration trigger supplement and the future owner-only producer/drainer
 * verification are required; neither runtime owner is enabled here.
 */
export const OxpHistoryOutboxTable = sqliteTable(
  "oxp_history_outbox",
  {
    seq: integer().primaryKey({ autoIncrement: true }),
    activity_id: text()
      .$type<OxpActivitySchema.ActivityID>()
      .notNull()
      .references(() => OxpParentActivityTable.id, { onDelete: "restrict" }),
    invocation_id: text()
      .$type<OxpActivitySchema.InvocationID>()
      .notNull()
      .references(() => OxpInvocationTable.id, { onDelete: "restrict" }),
    kind: text().$type<"admitted" | "settled">().notNull(),
    event_id: text().notNull(),
    event_type: text().notNull(),
    event_version: integer().notNull(),
    canonical_version: integer().notNull().default(1),
    digest_algorithm: text().notNull().default("sha256"),
    payload_digest: text().notNull(),
    payload_bytes: integer().notNull(),
    payload_storage: text().$type<"inline" | "content_addressed">().notNull(),
    payload_inline: blob(),
    payload_ref: text().references(() => OxpHistoryPayloadSnapshotTable.payload_id, { onDelete: "restrict" }),
    status: text().$type<"pending" | "published" | "quarantined">().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    next_attempt_at: integer().notNull().default(0),
    created_at: integer().notNull(),
    published_at: integer(),
    event_seq: integer(),
    quarantined_at: integer(),
    last_failure_code: text(),
  },
  (table) => [
    uniqueIndex("oxp_history_outbox_canonical_event_id_idx").on(table.event_id),
    uniqueIndex("oxp_history_outbox_canonical_invocation_kind_idx").on(table.invocation_id, table.kind),
    index("oxp_history_outbox_canonical_pending_due_idx")
      .on(table.next_attempt_at, table.seq)
      .where(sql`${table.status} = 'pending'`),
    index("oxp_history_outbox_canonical_pending_activity_idx")
      .on(table.activity_id, table.seq)
      .where(sql`${table.status} = 'pending'`),
    index("oxp_history_outbox_canonical_payload_ref_idx").on(table.payload_ref),
    index("oxp_history_outbox_canonical_quarantined_idx")
      .on(table.quarantined_at, table.seq)
      .where(sql`${table.status} = 'quarantined'`),
    index("oxp_history_outbox_canonical_status_published_idx").on(table.status, table.published_at),
    check(
      "oxp_history_outbox_identity_check",
      sql`length(${table.event_id}) > 0 AND length(${table.event_type}) > 0`,
    ),
    check("oxp_history_outbox_kind_check", sql`${table.kind} IN ('admitted', 'settled')`),
    check(
      "oxp_history_outbox_status_check",
      sql`${table.status} IN ('pending', 'published', 'quarantined')`,
    ),
    check("oxp_history_outbox_algorithm_check", sql`${table.digest_algorithm} = 'sha256'`),
    check(
      "oxp_history_outbox_storage_enum_check",
      sql`${table.payload_storage} IN ('inline', 'content_addressed')`,
    ),
    check(
      "oxp_history_outbox_versions_check",
      sql`${table.event_version} > 0 AND ${table.canonical_version} > 0`,
    ),
    check(
      "oxp_history_outbox_attempts_check",
      sql`${table.attempts} >= 0 AND ${table.next_attempt_at} >= 0`,
    ),
    check("oxp_history_outbox_created_check", sql`${table.created_at} > 0`),
    check(
      "oxp_history_outbox_digest_check",
      sql`length(${table.payload_digest}) = 64 AND ${table.payload_digest} NOT GLOB '*[^0-9a-f]*'`,
    ),
    check(
      "oxp_history_outbox_storage_check",
      sql`(${table.payload_storage} = 'inline' AND ${table.payload_inline} IS NOT NULL AND ${table.payload_ref} IS NULL) OR (${table.payload_storage} = 'content_addressed' AND ${table.payload_ref} IS NOT NULL AND ${table.payload_inline} IS NULL)`,
    ),
    check(
      "oxp_history_outbox_inline_check",
      sql`${table.payload_inline} IS NULL OR (typeof(${table.payload_inline}) = 'blob' AND ${table.payload_bytes} = length(${table.payload_inline}) AND ${table.payload_bytes} BETWEEN 1 AND 65536)`,
    ),
    check(
      "oxp_history_outbox_content_check",
      sql`${table.payload_storage} <> 'content_addressed' OR (${table.payload_bytes} > 65536 AND ${table.payload_bytes} <= 1048576 AND ${table.payload_ref} = 'sha256:' || ${table.payload_digest})`,
    ),
    check(
      "oxp_history_outbox_status_timestamp_check",
      sql`(
        (${table.status} = 'pending' AND ${table.published_at} IS NULL AND ${table.event_seq} IS NULL AND ${table.quarantined_at} IS NULL AND (
          (${table.attempts} = 0 AND ${table.last_failure_code} IS NULL AND ${table.next_attempt_at} = 0) OR
          (${table.attempts} > 0 AND ${table.last_failure_code} IS NOT NULL AND ${table.next_attempt_at} > 0)
        ))
        OR (${table.status} = 'published' AND ${table.published_at} IS NOT NULL AND ${table.event_seq} IS NOT NULL AND ${table.quarantined_at} IS NULL AND ${table.last_failure_code} IS NULL)
        OR (${table.status} = 'quarantined' AND ${table.quarantined_at} IS NOT NULL AND ${table.last_failure_code} IS NOT NULL AND ${table.published_at} IS NULL AND ${table.event_seq} IS NULL)
      )`,
    ),
    check(
      "oxp_history_outbox_failure_code_check",
      sql`${table.last_failure_code} IS NULL OR (length(${table.last_failure_code}) BETWEEN 1 AND 64 AND ${table.last_failure_code} NOT GLOB '*[^A-Za-z0-9_.:-]*')`,
    ),
  ],
)
