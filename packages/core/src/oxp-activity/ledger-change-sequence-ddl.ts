/** P6.5 reviewed PRIVATE original OXP SQLite change-sequence DDL only.
 * Pure leaf with NO Effect layer, Database, ledger-domain or native runtime.
 * Mandatory supplemental schema for signed offline P5 candidates only.
 */
export * as OxpLedgerChangeSequenceDDL from "./ledger-change-sequence-ddl"
import { OxpLedgerChangeJournalDDL } from "./ledger-change-journal-ddl"

export const TABLE = "oxp_ledger_change_sequence"
// A JS-safe SQLite signed-integer bound so HTTP cursors never round/truncate.
export const MAX_REVISION = 9_007_199_254_740_990

export const MIGRATION_DDL = `CREATE TABLE "${TABLE}" (
  id INTEGER NOT NULL PRIMARY KEY CHECK(id = 1),
  event_revision INTEGER NOT NULL DEFAULT 0
    CHECK(event_revision >= 0 AND event_revision <= ${MAX_REVISION}),
  projection_revision INTEGER NOT NULL DEFAULT 0
    CHECK(projection_revision >= 0 AND projection_revision <= ${MAX_REVISION})
)`

// Strict monotonicity is enforced on every writer connection, including one
// opening SQLite directly. The initial row is lazily created by the first
// committed AFTER mutation; direct DELETE/REPLACE cannot reset it.
const GUARDS = Object.freeze([
  {
    kind: "trigger" as const, name:"oxp_change_sequence_no_delete",
    sql:`CREATE TRIGGER oxp_change_sequence_no_delete
  BEFORE DELETE ON "${TABLE}"
  BEGIN SELECT RAISE(ABORT,'OXP private change sequence cannot be deleted'); END`,
  },
  {
    kind: "trigger" as const, name:"oxp_change_sequence_no_reset",
    sql:`CREATE TRIGGER oxp_change_sequence_no_reset
  BEFORE UPDATE ON "${TABLE}"
  WHEN NEW.event_revision < OLD.event_revision
    OR NEW.projection_revision < OLD.projection_revision
  BEGIN SELECT RAISE(ABORT,'OXP private change sequence cannot regress'); END`,
  },
  {
    kind: "trigger" as const, name:"oxp_change_sequence_no_replace",
    sql:`CREATE TRIGGER oxp_change_sequence_no_replace
  BEFORE INSERT ON "${TABLE}"
  WHEN EXISTS(SELECT 1 FROM "${TABLE}" WHERE id=1)
  BEGIN SELECT RAISE(ABORT,'OXP private change sequence cannot be replaced'); END`,
  },
])

/**
 * SQLite UPSERT always executes BEFORE INSERT triggers, even when it resolves
 * an existing row via DO UPDATE; therefore the no_replace trigger above
 * would reject legitimate increments. Instead use UPDATE-then-INSERT when
 * absent in one trigger with an immediate UNIQUE constraint.
 *
 * This never permits replacing the old row. On first mutation the UPDATE is
 * a no-op and the INSERT is allowed; all subsequent mutations only UPDATE.
 */
const increment = (column: "event_revision" | "projection_revision") => `UPDATE "${TABLE}"
  SET ${column}=${column}+1
  WHERE id=1;
  INSERT INTO "${TABLE}" (id,event_revision,projection_revision)
    SELECT 1,${column==="event_revision"?"1":"0"},${column==="projection_revision"?"1":"0"}
    WHERE NOT EXISTS(SELECT 1 FROM "${TABLE}" WHERE id=1);`

/**
 * Source schema is the pinned 19-table native OXP/EventV2 snapshot. Only
 * ORIGINAL private semantic tables receive watermarks. Event staging chunks,
 * sealed CDB cold storage and native Session entries are NOT user-facing
 * canonical activity changes and are deliberately excluded.
 */
export const PROJECTION_TABLES = Object.freeze([
  "oxp_parent_activity",
  "oxp_invocation",
  "oxp_correlation_ref",
  "oxp_history_payload",
  "oxp_history_payload_snapshot",
  "oxp_invocation_detail",
  "oxp_invocation_link",
  "oxp_history_outbox",
  "oxp_ledger_dispatch_claim",
  "oxp_ledger_retired_invocation",
] as const)

/** A refreshed canonical Core migration adding an OXP table MUST expand the
 * private change trigger list first, before its signed offline schema can be
 * reviewed or admitted. Otherwise new original projections would escape the
 * durable invalidation watermark and falsely appear unchanged. */
export function assertCoverage(canonicalTables:readonly string[]) {
  const watched = new Set<string>(PROJECTION_TABLES)
  const missing = canonicalTables.filter(name=>name.startsWith("oxp_") && !watched.has(name))
  if(missing.length>0) throw new Error(
    "Original OXP private change sequence lacks SQL triggers for: "+missing.join(","),
  )
}

const CHANGES = Object.freeze([
  { table:"event", column:"event_revision" },
  ...PROJECTION_TABLES.map(table=>({table,column:"projection_revision"} as const)),
] as const)
const operations = ["INSERT","UPDATE","DELETE"] as const
export const REVIEWED_DDL = Object.freeze([
  { kind:"table" as const, name:TABLE, sql:MIGRATION_DDL },
  ...OxpLedgerChangeJournalDDL.REVIEWED_DDL,
  ...GUARDS,
  ...CHANGES.flatMap(({table,column}) =>
    operations.map(operation=>({
      kind:"trigger" as const,
      name:`oxp_change_${table}_${operation.toLowerCase()}`,
      sql:`CREATE TRIGGER oxp_change_${table}_${operation.toLowerCase()}
  AFTER ${operation} ON "${table}"
  BEGIN ${increment(column)} ${OxpLedgerChangeJournalDDL.appendSql(table,column==="event_revision"?"event":"projection",operation)} END`,
    }))
  ),
])

