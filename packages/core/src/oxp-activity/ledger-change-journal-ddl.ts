/**
 * P6.6 SOURCE-ONLY, purely SQL original-private change journal.
 *
 * Each committed original event/projection mutation creates ONE ordered
 * category-only record in the SAME SQL transaction as P6.5 counters. No OXP
 * activity/invocation/event IDs, titles, roots, args, original payload, hash
 * of an identifier, timestamps, or per-actor fields are retained. Deleting
 * private history therefore never leaves a personal identifier in this
 * journal. Records are bounded by the physical SQLite writer itself.
 *
 * NOT a semantic activity-specific replay stream, not a native DB migration.
 */
export * as OxpLedgerChangeJournalDDL from "./ledger-change-journal-ddl"

export const TABLE = "oxp_ledger_change_journal"
export const CAPACITY = 2048
export const MAX_CURSOR = 9_007_199_254_740_990

export const MIGRATION_DDL = `CREATE TABLE "${TABLE}" (
  seq INTEGER NOT NULL PRIMARY KEY CHECK(seq BETWEEN 1 AND ${MAX_CURSOR}),
  source TEXT NOT NULL CHECK(source IN ('event','projection')),
  operation TEXT NOT NULL CHECK(operation IN ('insert','update','delete')),
  object_type TEXT NOT NULL CHECK(length(object_type) BETWEEN 1 AND 64
    AND object_type NOT GLOB '*[^a-z0-9_]*')
)`

export const REVIEWED_DDL = Object.freeze([
  {kind:"table" as const,name:TABLE,sql:MIGRATION_DDL},
  {kind:"trigger" as const,name:"oxp_change_journal_no_update",sql:`CREATE TRIGGER oxp_change_journal_no_update
  BEFORE UPDATE ON "${TABLE}"
  BEGIN SELECT RAISE(ABORT,'OXP private change journal entries are immutable'); END`},
  {kind:"trigger" as const,name:"oxp_change_journal_no_live_delete",sql:`CREATE TRIGGER oxp_change_journal_no_live_delete
  BEFORE DELETE ON "${TABLE}"
  WHEN OLD.seq > (SELECT ifnull(max(seq),0) FROM "${TABLE}")-${CAPACITY}
  BEGIN SELECT RAISE(ABORT,'OXP private change journal cannot erase a retained entry'); END`},
  {kind:"trigger" as const,name:"oxp_change_journal_no_reuse",sql:`CREATE TRIGGER oxp_change_journal_no_reuse
  BEFORE INSERT ON "${TABLE}"
  WHEN EXISTS(SELECT 1 FROM "${TABLE}" WHERE seq=NEW.seq)
  BEGIN SELECT RAISE(ABORT,'OXP private change journal sequence reuse rejected'); END`},
])

/**
 * The P6.5 scalar counters must have been incremented just before this SQL
 * in the SAME outer transaction. Their sum is the durable, never-reused
 * global sequence; the row CHECK fails the whole original write if it would
 * leave the JavaScript-safe integer range. Bounded pruning is an ordinary
 * delete of old journal rows and never changes those scalar counters.
 *
 * No per-activity identity enters this SQL, even temporarily.
 */
export function appendSql(table: string, source: "event" | "projection", operation: "INSERT"|"UPDATE"|"DELETE") {
  if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new Error("Invalid reviewed original SQL table")
  const op=operation.toLowerCase()
  return `INSERT INTO "${TABLE}" (seq,source,operation,object_type)
    SELECT event_revision+projection_revision,'${source}','${op}','${table}'
      FROM oxp_ledger_change_sequence WHERE id=1;
  DELETE FROM "${TABLE}"
    WHERE seq <= (SELECT max(seq) FROM "${TABLE}")-${CAPACITY};`
}
