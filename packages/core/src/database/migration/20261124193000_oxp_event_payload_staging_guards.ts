import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

type Transaction = Parameters<DatabaseMigration.Migration["up"]>[0]

/**
 * S1 generation-fenced jumbo-payload schema guards.
 *
 * The additive generated migration owns the columns/indexes/contract table.
 * This manual supplement owns the disabled contract row and the definition-aware
 * triggers that cannot be expressed by drizzle-kit.
 *
 * Activation is deliberately opt-in: every v3 enforcement trigger is inert while
 * `event_payload_contract.enabled = 0`. Missing/unknown contract rows are
 * fail-closed (`coalesce(..., 1) = 1`), so the migration must insert the row
 * before creating triggers. S2 installs the runtime and enables the contract
 * only after the migration/writer barrier; S1 alone makes no v3 enforcement or
 * normal-publish compatibility claim.
 */
const GATE = "coalesce((SELECT enabled FROM event_payload_contract WHERE id = 1), 1) = 1"

const triggers: ReadonlyArray<{ readonly name: string; readonly sql: string }> = [
  {
    name: "event_payload_contract_no_delete",
    sql: `CREATE TRIGGER event_payload_contract_no_delete
BEFORE DELETE ON event_payload_contract
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'event_payload_contract rows are never deletable');
END`,
  },
  {
    name: "event_payload_contract_no_replace",
    sql: `CREATE TRIGGER event_payload_contract_no_replace
BEFORE INSERT ON event_payload_contract
FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM event_payload_contract WHERE id = NEW.id)
  OR NEW.id IS NOT 1
  OR NEW.enabled IS NOT 0
  OR NEW.activated_at IS NOT NULL
  OR NEW.contract_version IS NOT 3
BEGIN
  SELECT RAISE(ABORT, 'event_payload_contract CHECK existing row is not replaceable');
END`,
  },
  {
    name: "event_payload_contract_activation_guard",
    sql: `CREATE TRIGGER event_payload_contract_activation_guard
BEFORE UPDATE ON event_payload_contract
FOR EACH ROW
WHEN NEW.id IS NOT OLD.id
  OR NEW.contract_version IS NOT OLD.contract_version
  OR (OLD.enabled = 1 AND NEW.enabled = 0)
  OR (NEW.enabled = 0 AND NEW.activated_at IS NOT NULL)
  OR (NEW.enabled = 1 AND NEW.activated_at IS NULL)
  OR (OLD.enabled = 1 AND NEW.enabled = 1 AND NEW.activated_at IS NOT OLD.activated_at)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_contract activation is one-shot and irreversible');
END`,
  },
  {
    name: "event_payload_meta_insert_guard",
    sql: `CREATE TRIGGER event_payload_meta_insert_guard
BEFORE INSERT ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND (
  EXISTS (SELECT 1 FROM event_payload_meta WHERE payload_id = NEW.payload_id)
  OR NEW.state IS NOT 'staging'
  OR NEW.chunk_count <= 0
  OR NEW.refs IS NOT 0
  OR NEW.stage_token IS NULL
  OR NEW.stage_generation < 1
  OR NEW.stage_expires_at IS NULL
  OR NEW.pin_token IS NOT NULL OR NEW.pin_generation IS NOT NULL OR NEW.pin_expires_at IS NOT NULL
  OR NEW.reclaim_token IS NOT NULL OR NEW.reclaim_expires_at IS NOT NULL
  OR NEW.content_sha256 IS NOT NULL OR NEW.content_bytes IS NOT NULL OR NEW.ready_at IS NOT NULL OR NEW.ready_origin IS NOT NULL
  OR NEW.last_claim_token IS NOT NULL OR NEW.last_decrement_token IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK new rows must be staging refs=0 with token');
END`,
  },
  {
    name: "event_payload_meta_state_values",
    sql: `CREATE TRIGGER event_payload_meta_state_values
BEFORE UPDATE OF state ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NEW.state NOT IN (
  'legacy', 'staging', 'ready', 'staging_corrupt', 'legacy_corrupt', 'quarantined', 'reclaiming'
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK invalid state');
END`,
  },
  {
    name: "event_payload_meta_transition_guard",
    sql: `CREATE TRIGGER event_payload_meta_transition_guard
BEFORE UPDATE OF state ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NEW.state IS NOT OLD.state AND NOT (
  (OLD.state = 'legacy' AND NEW.state IN ('ready', 'staging', 'legacy_corrupt', 'quarantined', 'reclaiming'))
  OR (OLD.state = 'staging' AND NEW.state IN ('ready', 'staging', 'staging_corrupt', 'quarantined', 'reclaiming'))
  OR (OLD.state = 'ready' AND NEW.state = 'reclaiming')
  OR (OLD.state = 'legacy_corrupt' AND NEW.state = 'quarantined')
  OR (OLD.state IN ('staging_corrupt', 'legacy_corrupt', 'quarantined') AND NEW.state = 'reclaiming')
  OR (OLD.state = 'reclaiming' AND NEW.state = 'reclaiming')
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK invalid state transition');
END`,
  },
  {
    name: "event_payload_meta_legacy_staging_guard",
    sql: `CREATE TRIGGER event_payload_meta_legacy_staging_guard
BEFORE UPDATE OF state ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND OLD.state = 'legacy' AND NEW.state = 'staging' AND OLD.refs <> 0
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK live legacy refs>0 cannot enter staging');
END`,
  },
  {
    name: "event_payload_meta_legacy_ready_guard",
    sql: `CREATE TRIGGER event_payload_meta_legacy_ready_guard
BEFORE UPDATE OF state ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND OLD.state = 'legacy' AND NEW.state = 'ready' AND (
  NEW.ready_origin IS NOT 'verified_legacy'
  OR NEW.content_sha256 IS NULL
  OR NEW.content_bytes IS NULL
  OR NEW.content_sha256 IS NOT NEW.payload_id
  OR NEW.refs IS NOT OLD.refs
  OR NEW.chunk_count IS NOT OLD.chunk_count
  OR NEW.stage_token IS NULL
  OR NEW.stage_generation <= OLD.stage_generation
  OR NEW.ready_at IS NULL
  OR (NEW.refs = 0 AND (NEW.pin_token IS NULL OR NEW.pin_generation IS NULL OR NEW.pin_expires_at IS NULL))
  OR (SELECT count(*) FROM event_payload_chunk WHERE payload_id = NEW.payload_id) IS NOT NEW.chunk_count
  OR EXISTS (
    SELECT 1 FROM event_payload_chunk
    WHERE payload_id = NEW.payload_id
      AND (chunk_index < 0 OR chunk_index >= NEW.chunk_count OR stage_token IS NOT NULL OR reclaim_token IS NOT NULL)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK verified_legacy promotion descriptor');
END`,
  },
  {
    name: "event_payload_meta_staging_ready_guard",
    sql: `CREATE TRIGGER event_payload_meta_staging_ready_guard
BEFORE UPDATE OF state ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND OLD.state = 'staging' AND NEW.state = 'ready' AND (
  NEW.refs IS NOT 0
  OR NEW.ready_origin IS NOT 'staged'
  OR NEW.content_sha256 IS NULL
  OR NEW.content_bytes IS NULL
  OR NEW.content_sha256 IS NOT NEW.payload_id
  OR NEW.stage_token IS NULL
  OR NEW.stage_token IS NOT OLD.stage_token
  OR NEW.stage_generation IS NOT OLD.stage_generation
  OR NEW.ready_at IS NULL
  OR (NEW.refs = 0 AND (NEW.pin_token IS NULL OR NEW.pin_generation IS NULL OR NEW.pin_expires_at IS NULL))
  OR (SELECT count(*) FROM event_payload_chunk WHERE payload_id = NEW.payload_id) IS NOT NEW.chunk_count
  OR EXISTS (
    SELECT 1 FROM event_payload_chunk
    WHERE payload_id = NEW.payload_id
      AND (
        chunk_index < 0
        OR chunk_index >= NEW.chunk_count
        OR stage_token IS NOT NEW.stage_token
        OR reclaim_token IS NOT NULL
        OR utf16_units IS NULL
        OR utf8_bytes IS NULL
      )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK staged ready descriptor');
END`,
  },
  {
    name: "event_payload_meta_staging_takeover_guard",
    sql: `CREATE TRIGGER event_payload_meta_staging_takeover_guard
BEFORE UPDATE OF state, stage_token, stage_generation ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND OLD.state = 'staging' AND NEW.state = 'staging' AND (
  NEW.refs IS NOT 0
  OR NEW.stage_token IS NULL
  OR NEW.stage_token IS OLD.stage_token
  OR NEW.stage_generation <= OLD.stage_generation
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK staging takeover requires a new generation');
END`,
  },
  {
    name: "event_payload_meta_ready_freeze",
    sql: `CREATE TRIGGER event_payload_meta_ready_freeze
BEFORE UPDATE OF payload_id, chunk_count, content_sha256, content_bytes, ready_origin ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND OLD.state = 'ready' AND (
  NEW.payload_id IS NOT OLD.payload_id
  OR NEW.chunk_count IS NOT OLD.chunk_count
  OR NEW.content_sha256 IS NOT OLD.content_sha256
  OR NEW.content_bytes IS NOT OLD.content_bytes
  OR NEW.ready_origin IS NOT OLD.ready_origin
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK ready descriptor is frozen');
END`,
  },
  {
    name: "event_payload_meta_ready_origin_guard",
    sql: `CREATE TRIGGER event_payload_meta_ready_origin_guard
BEFORE UPDATE OF ready_origin ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NEW.ready_origin IS NOT NULL AND NEW.ready_origin NOT IN ('staged', 'verified_legacy')
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK invalid ready_origin');
END`,
  },
  {
    name: "event_payload_meta_pin_guard",
    sql: `CREATE TRIGGER event_payload_meta_pin_guard
BEFORE UPDATE OF pin_token, pin_generation, pin_expires_at ON event_payload_meta
FOR EACH ROW
WHEN ${GATE}
  AND (NEW.pin_token IS NOT NULL OR NEW.pin_generation IS NOT NULL OR NEW.pin_expires_at IS NOT NULL)
  AND NOT (
    NEW.state = 'ready' AND NEW.refs = 0
    AND NEW.pin_token IS NOT NULL AND NEW.pin_generation IS NOT NULL AND NEW.pin_expires_at IS NOT NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK pin is only valid for ready refs=0');
END`,
  },
  {
    name: "event_payload_meta_reclaim_guard",
    sql: `CREATE TRIGGER event_payload_meta_reclaim_guard
BEFORE UPDATE OF reclaim_token, reclaim_expires_at ON event_payload_meta
FOR EACH ROW
WHEN ${GATE}
  AND (NEW.reclaim_token IS NOT NULL OR NEW.reclaim_expires_at IS NOT NULL)
  AND NEW.state IS NOT 'reclaiming'
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK reclaim fields require reclaiming');
END`,
  },
  {
    name: "event_payload_meta_reclaiming_guard",
    sql: `CREATE TRIGGER event_payload_meta_reclaiming_guard
BEFORE UPDATE OF state ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NEW.state = 'reclaiming' AND (
  NEW.refs IS NOT 0 OR NEW.reclaim_token IS NULL OR NEW.reclaim_expires_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK reclaiming requires refs=0 and lease');
END`,
  },
  {
    name: "event_payload_meta_quarantine_refs_guard",
    sql: `CREATE TRIGGER event_payload_meta_quarantine_refs_guard
BEFORE UPDATE OF state, refs ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NEW.state IN ('quarantined', 'reclaiming') AND NEW.refs <> 0
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK quarantined/reclaiming rows must have refs=0');
END`,
  },
  {
    name: "event_payload_meta_legacy_corrupt_refs_guard",
    sql: `CREATE TRIGGER event_payload_meta_legacy_corrupt_refs_guard
BEFORE UPDATE OF state, refs ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NEW.state = 'legacy_corrupt' AND NEW.refs = 0
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK zero-ref legacy corruption is quarantined');
END`,
  },
  {
    name: "event_payload_meta_reclaiming_required_guard",
    sql: `CREATE TRIGGER event_payload_meta_reclaiming_required_guard
BEFORE UPDATE OF reclaim_token, reclaim_expires_at ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND OLD.state = 'reclaiming' AND (
  NEW.reclaim_token IS NULL OR NEW.reclaim_expires_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK reclaiming requires a live lease');
END`,
  },
  {
    name: "event_payload_meta_stage_generation_guard",
    sql: `CREATE TRIGGER event_payload_meta_stage_generation_guard
BEFORE UPDATE OF stage_generation ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NEW.stage_generation < OLD.stage_generation
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK stage_generation cannot decrease');
END`,
  },
  {
    name: "event_payload_meta_refs_increment_guard",
    sql: `CREATE TRIGGER event_payload_meta_refs_increment_guard
BEFORE UPDATE OF refs ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NEW.refs > OLD.refs AND (
  OLD.state IS NOT 'ready'
  OR NEW.refs <> OLD.refs + 1
  OR NEW.last_claim_token IS NULL
  OR NEW.last_claim_token IS OLD.last_claim_token
  OR NEW.pin_token IS NOT NULL OR NEW.pin_generation IS NOT NULL OR NEW.pin_expires_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK refs increment requires ready claim token');
END`,
  },
  {
    name: "event_payload_meta_refs_decrement_guard",
    sql: `CREATE TRIGGER event_payload_meta_refs_decrement_guard
BEFORE UPDATE OF refs ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NEW.refs < OLD.refs AND (
  NEW.refs < 0
  OR NEW.last_decrement_token IS NULL
  OR NEW.last_decrement_token IS OLD.last_decrement_token
  OR NEW.time_touched IS NULL
  OR NEW.time_touched <= OLD.time_touched
  OR NEW.pin_token IS NOT NULL OR NEW.pin_generation IS NOT NULL OR NEW.pin_expires_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK refs decrement requires fresh decrement token and clear pin');
END`,
  },
  {
    name: "event_payload_chunk_insert_guard",
    sql: `CREATE TRIGGER event_payload_chunk_insert_guard
BEFORE INSERT ON event_payload_chunk
FOR EACH ROW
WHEN ${GATE} AND NOT (
  EXISTS (
    SELECT 1 FROM event_payload_meta
    WHERE payload_id = NEW.payload_id
      AND state = 'staging'
      AND refs = 0
      AND stage_token IS NOT NULL
      AND NEW.stage_token IS stage_token
      AND NEW.reclaim_token IS NULL
      AND NEW.chunk_index >= 0
      AND NEW.chunk_index < chunk_count
      AND NEW.utf16_units BETWEEN 1 AND 262144
      AND NEW.utf8_bytes BETWEEN 1 AND 786432
      AND length(CAST(NEW.text AS BLOB)) = NEW.utf8_bytes
  )
  AND NOT EXISTS (
    SELECT 1 FROM event_payload_chunk
    WHERE payload_id = NEW.payload_id AND chunk_index = NEW.chunk_index
  )
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_chunk CHECK insert requires current staging token and bounds');
END`,
  },
  {
    name: "event_payload_chunk_update_guard",
    sql: `CREATE TRIGGER event_payload_chunk_update_guard
BEFORE UPDATE ON event_payload_chunk
FOR EACH ROW
WHEN ${GATE} AND NOT (
  NEW.payload_id IS OLD.payload_id
  AND NEW.chunk_index IS OLD.chunk_index
  AND NEW.text IS OLD.text
  AND NEW.time_created IS OLD.time_created
  AND (
    (NEW.utf16_units IS OLD.utf16_units AND NEW.utf8_bytes IS OLD.utf8_bytes)
    OR (
      OLD.utf16_units IS NULL
      AND OLD.utf8_bytes IS NULL
      AND NEW.utf16_units BETWEEN 1 AND 262144
      AND NEW.utf8_bytes BETWEEN 1 AND 786432
      AND length(CAST(NEW.text AS BLOB)) = NEW.utf8_bytes
    )
  )
  AND (
    EXISTS (
      SELECT 1 FROM event_payload_meta
      WHERE payload_id = NEW.payload_id
        AND state = 'staging'
        AND refs = 0
        AND stage_token IS NOT NULL
        AND NEW.stage_token IS stage_token
        AND NEW.reclaim_token IS OLD.reclaim_token
    )
    OR EXISTS (
      SELECT 1 FROM event_payload_meta
      WHERE payload_id = NEW.payload_id
        AND state = 'reclaiming'
        AND reclaim_token IS NOT NULL
        AND NEW.reclaim_token IS reclaim_token
        AND NEW.stage_token IS OLD.stage_token
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_chunk CHECK content is immutable; only current token adoption is allowed');
END`,
  },
  {
    name: "event_payload_chunk_delete_guard",
    sql: `CREATE TRIGGER event_payload_chunk_delete_guard
BEFORE DELETE ON event_payload_chunk
FOR EACH ROW
WHEN ${GATE} AND NOT (
  EXISTS (
    SELECT 1 FROM event_payload_meta
    WHERE payload_id = OLD.payload_id
      AND state = 'reclaiming'
      AND reclaim_token IS NOT NULL
      AND OLD.reclaim_token IS reclaim_token
  )
  OR EXISTS (
    SELECT 1 FROM event_payload_meta
    WHERE payload_id = OLD.payload_id
      AND state = 'staging'
      AND OLD.stage_token IS NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_chunk CHECK delete requires current reclaim token or pre-adoption cleanup');
END`,
  },
  {
    name: "event_payload_meta_delete_guard",
    sql: `CREATE TRIGGER event_payload_meta_delete_guard
BEFORE DELETE ON event_payload_meta
FOR EACH ROW
WHEN ${GATE} AND NOT (
  OLD.state = 'reclaiming'
  AND NOT EXISTS (SELECT 1 FROM event_payload_chunk WHERE payload_id = OLD.payload_id)
)
BEGIN
  SELECT RAISE(ABORT, 'event_payload_meta CHECK delete requires reclaiming and no chunks');
END`,
  },
]

const reconcile = (tx: Transaction) =>
  Effect.gen(function* () {
    const contract = yield* tx.get<{ id: number }>("SELECT id FROM event_payload_contract WHERE id = 1")
    if (!contract) {
      yield* tx.run(
        "INSERT INTO event_payload_contract (id, enabled, contract_version, activated_at) VALUES (1, 0, 3, NULL)",
      )
    }
    const existing = yield* tx.all<{ name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('event_payload_contract','event_payload_meta','event_payload_chunk')",
    )
    const stored = new Map(existing.map((row) => [row.name, row.sql]))
    for (const trigger of triggers) {
      if (stored.get(trigger.name) === trigger.sql) continue
      yield* tx.run(`DROP TRIGGER IF EXISTS ${trigger.name}`)
      yield* tx.run(trigger.sql)
    }
  })

export default {
  id: "20261124193000_oxp_event_payload_staging_guards",
  up(tx) {
    return reconcile(tx)
  },
  reconcile,
} satisfies DatabaseMigration.Migration
