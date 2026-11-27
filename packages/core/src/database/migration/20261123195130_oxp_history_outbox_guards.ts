import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

type Transaction = Parameters<DatabaseMigration.Migration["up"]>[0]

/**
 * Durable defense for the dormant S1a.3 OXP history outbox and snapshot store.
 *
 * Drizzle declarations cannot express SQLite triggers, so this is a manual,
 * idempotent `reconcile` supplement in the same pattern as the directory-guard
 * and FTS trigger migrations. The generated table migrations are never edited.
 *
 * The triggers make the schema's identity/lifetime invariants true even for raw
 * SQL:
 *
 * - snapshot canonical bytes, byte length, id, and created_at are immutable;
 * - a retired snapshot must clear retired_at before refs can increase;
 * - a snapshot referenced by an outbox row cannot be deleted (the FK is also
 *   RESTRICT; the trigger gives a bounded typed error);
 * - outbox identity columns are immutable while lifecycle fields remain
 *   mutable;
 * - a content-addressed outbox row must reference a snapshot whose stored byte
 *   length equals the outbox payload_bytes.
 *
 * The SHA-256 itself is not SQL-verifiable here. The future owner-only producer
 * must verify the exact bytes/SHA at insert, and the future drainer must verify
 * again at read and quarantine mismatches. Neither runtime owner is enabled by
 * this migration.
 */

const triggers: ReadonlyArray<{ readonly name: string; readonly sql: string }> = [
  {
    name: "oxp_history_payload_snapshot_immutable_update",
    sql: `CREATE TRIGGER oxp_history_payload_snapshot_immutable_update
BEFORE UPDATE OF payload_id, payload_bytes, payload, created_at ON oxp_history_payload_snapshot
FOR EACH ROW
WHEN NEW.payload_id IS NOT OLD.payload_id
  OR NEW.payload_bytes IS NOT OLD.payload_bytes
  OR NEW.payload IS NOT OLD.payload
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'oxp_history_payload_snapshot CHECK identity columns are immutable');
END`,
  },
  {
    name: "oxp_history_payload_snapshot_retired_reuse",
    sql: `CREATE TRIGGER oxp_history_payload_snapshot_retired_reuse
BEFORE UPDATE OF refs, retired_at ON oxp_history_payload_snapshot
FOR EACH ROW
WHEN OLD.retired_at IS NOT NULL AND NEW.refs > OLD.refs AND NEW.retired_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'oxp_history_payload_snapshot CHECK clear retired_at before incrementing refs');
END`,
  },
  {
    name: "oxp_history_payload_snapshot_no_delete_referenced",
    sql: `CREATE TRIGGER oxp_history_payload_snapshot_no_delete_referenced
BEFORE DELETE ON oxp_history_payload_snapshot
FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM oxp_history_outbox WHERE payload_ref = OLD.payload_id)
BEGIN
  SELECT RAISE(ABORT, 'oxp_history_payload_snapshot CHECK referenced snapshot cannot be deleted');
END`,
  },
  {
    name: "oxp_history_outbox_identity_immutable",
    sql: `CREATE TRIGGER oxp_history_outbox_identity_immutable
BEFORE UPDATE OF activity_id, invocation_id, kind, event_id, event_type, event_version, canonical_version, digest_algorithm, payload_digest, payload_bytes, payload_storage, payload_inline, payload_ref, created_at ON oxp_history_outbox
FOR EACH ROW
WHEN NEW.activity_id IS NOT OLD.activity_id
  OR NEW.invocation_id IS NOT OLD.invocation_id
  OR NEW.kind IS NOT OLD.kind
  OR NEW.event_id IS NOT OLD.event_id
  OR NEW.event_type IS NOT OLD.event_type
  OR NEW.event_version IS NOT OLD.event_version
  OR NEW.canonical_version IS NOT OLD.canonical_version
  OR NEW.digest_algorithm IS NOT OLD.digest_algorithm
  OR NEW.payload_digest IS NOT OLD.payload_digest
  OR NEW.payload_bytes IS NOT OLD.payload_bytes
  OR NEW.payload_storage IS NOT OLD.payload_storage
  OR NEW.payload_inline IS NOT OLD.payload_inline
  OR NEW.payload_ref IS NOT OLD.payload_ref
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'oxp_history_outbox CHECK identity columns are immutable');
END`,
  },
  {
    name: "oxp_history_outbox_content_bytes_insert",
    sql: `CREATE TRIGGER oxp_history_outbox_content_bytes_insert
BEFORE INSERT ON oxp_history_outbox
FOR EACH ROW
WHEN NEW.payload_storage = 'content_addressed'
  AND NOT EXISTS (
    SELECT 1 FROM oxp_history_payload_snapshot
    WHERE payload_id = NEW.payload_ref AND payload_bytes = NEW.payload_bytes
  )
BEGIN
  SELECT RAISE(ABORT, 'oxp_history_outbox CHECK content byte length must match the snapshot');
END`,
  },
]

/**
 * Definition-aware reconcile: comparing the stored sqlite_master source keeps
 * healthy opens read-only while converging every database on the canonical
 * definitions above. `up` runs once for existing databases; `reconcile` also
 * covers fresh databases built from schema.gen.ts and repairs an earlier
 * weakened definition without editing journaled history.
 */
const reconcile = (tx: Transaction) =>
  Effect.gen(function* () {
    const existing = yield* tx.all<{ name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('oxp_history_outbox','oxp_history_payload_snapshot')",
    )
    const stored = new Map(existing.map((row) => [row.name, row.sql]))
    for (const trigger of triggers) {
      if (stored.get(trigger.name) === trigger.sql) continue
      yield* tx.run(`DROP TRIGGER IF EXISTS ${trigger.name}`)
      yield* tx.run(trigger.sql)
    }
  })

export default {
  id: "20261123195130_oxp_history_outbox_guards",
  up(tx) {
    return reconcile(tx)
  },
  reconcile,
} satisfies DatabaseMigration.Migration
