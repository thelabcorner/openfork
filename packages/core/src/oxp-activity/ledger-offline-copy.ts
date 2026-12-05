/**
 * OFFLINE-ONLY prepared-history copier. Never invoked by OXP runtime.
 *
 * Requires the native Session WAL's actual BEGIN IMMEDIATE writer lock AND
 * the independently fenced OXP ledger owner. Sources remain unmodified.
 * Copy target remains PREPARED and never becomes active by this function.
 *
 * No ATTACH cross-WAL atomicity assumptions: stream source values through
 * two independent SQLite connections, stage the target in one IMMEDIATE
 * transaction, then compare exact row types/bytes and FK integrity while
 * source writes are excluded. On any error the target transaction rolls back.
 *
 * This is a staging primitive, NOT a production migration coordinator:
 * stopping old binaries, backup provenance, signed external manifest and
 * generation activation are distinct mandatory gates.
 */
export * as OxpLedgerOfflineCopy from "./ledger-offline-copy"

import { Database as Sqlite } from "bun:sqlite"
import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { decodeValueBytes } from "../database/json-codec"
import { OxpLedger } from "./ledger"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerDispatch } from "./ledger-dispatch"
import { OxpLedgerChangeSequenceDDL } from "./ledger-change-sequence-ddl"
import { OxpLedgerChangeJournalDDL } from "./ledger-change-journal-ddl"
import { OxpLedgerSchema } from "./ledger-schema"
import { OxpLedgerMigrationPlan as Plan } from "./ledger-migration-plan"
import { OxpLedgerHistoryProof } from "./ledger-history-proof"

export class OfflineCopyRefused extends Error {
  readonly _tag = "OXP_LEDGER_OFFLINE_COPY_REFUSED"
  constructor(readonly reason: string) {
    super(`OXP offline history copy refused: ${reason}`)
    this.name = "OfflineCopyRefused"
  }
}

type SQLiteValue = string | number | bigint | Uint8Array | null
type Row = Record<string, SQLiteValue>
type Column = { name: string; pk: number }
const quote = (key: string) => '"' + key.replaceAll('"', '""') + '"'
const queryObject = (db: Sqlite, sql: string) => db.query<Row, []>(sql).get()

function columns(db: Sqlite, table: Plan.Table): Column[] {
  const rows = db.query<Column, []>(`PRAGMA table_info(${quote(table)})`).all()
  if (rows.length === 0) throw new OfflineCopyRefused(`missing mandatory source schema table: ${table}`)
  return rows
}
function order(db: Sqlite, table: Plan.Table): string {
  const pk = columns(db, table)
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => quote(column.name))
  if (pk.length === 0) throw new OfflineCopyRefused(`table has no deterministic primary key: ${table}`)
  return pk.join(",")
}

function hashRow(hash: ReturnType<typeof createHash>, row: Row, names: string[]) {
  for (const name of names) {
    const value = row[name]
    if (value === undefined) throw new OfflineCopyRefused(`missing SQLite column: ${name}`)
    let tag = "n"
    let bytes = Buffer.alloc(0)
    if (value === null) tag = "0"
    else if (typeof value === "number") {
      tag = "f"
      bytes = Buffer.allocUnsafe(8)
      bytes.writeDoubleBE(value)
    } else if (typeof value === "bigint") {
      tag = "i"
      bytes = Buffer.from(value.toString())
    } else if (typeof value === "string") {
      tag = "s"
      bytes = Buffer.from(value, "utf8")
    } else if (value instanceof Uint8Array) {
      tag = "b"
      bytes = Buffer.from(value)
    } else {
      throw new OfflineCopyRefused(`unrecognized SQLite column type: ${name}`)
    }
    const len = Buffer.allocUnsafe(8)
    len.writeBigUInt64BE(BigInt(bytes.byteLength))
    hash.update(tag).update(len).update(bytes)
  }
}

function fingerprint(
  db: Sqlite,
  table: Plan.Table,
  where: string,
  transform?: (row: Row) => Row,
): { count: number; digest: string } {
  const names = columns(db, table).map((column) => column.name)
  const hash = createHash("sha256").update("openfork:oxp-offline-table:v1\0").update(table)
  let count = 0
  for (const row of db
    .query<Row, []>(`SELECT * FROM ${quote(table)} WHERE ${where} ORDER BY ${order(db, table)}`)
    .iterate()) {
    hashRow(hash, transform ? transform(row) : row, names)
    count++
  }
  return { count, digest: hash.digest("hex") }
}

function assertNoUnsafeSource(source: Sqlite) {
  const required = [...OxpLedgerSchema.reviewedSnapshot().tables]
  const existing = new Set(
    source
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  )
  for (const name of required)
    if (!existing.has(name)) {
      throw new OfflineCopyRefused(`legacy source missing OXP/EventV2 schema table: ${name}`)
    }
  const unknown = source.query<{ type: string }, []>(Plan.UNREVIEWED_OXP_EVENTS).get()
  if (unknown) throw new OfflineCopyRefused(`unsupported original OXP EventV2 history type: ${unknown.type}`)
  const orphan = source.query<{ id: string }, []>(Plan.UNOWNED_OXP_HISTORY).get()
  if (orphan) throw new OfflineCopyRefused("original OXP history event has no authorized parent activity")
  const foreign = source.query<{ type: string }, []>(Plan.FOREIGN_OWNED_EVENT).get()
  if (foreign) throw new OfflineCopyRefused(`foreign event found in OXP-owned aggregate: ${foreign.type}`)
  // SQLite json_valid(data) cannot interpret valid historical compressed BLOB
  // EventV2 frames. The typed history verifier below owns original-value,
  // staged-payload and sealed-value identity/integrity checks instead.
  const pending = source.query<{ count: number }, []>(Plan.OUTBOX_UNSETTLED).get()?.count
  if (pending === undefined || pending > 0) {
    throw new OfflineCopyRefused("legacy OXP outbox remains pending/quarantined or unreadable")
  }
  const historyMissing = source
    .query<{ count: number }, []>(
      `SELECT count(*) AS count FROM oxp_invocation i
      WHERE NOT EXISTS (SELECT 1 FROM oxp_history_payload p
        WHERE p.invocation_id = i.id AND p.admitted_seq IS NOT NULL)`,
    )
    .get()?.count
  if (historyMissing === undefined || historyMissing > 0) {
    throw new OfflineCopyRefused("legacy invocation lacks its original admitted EventV2 phase")
  }
  // Older legitimate EventV2 writers used non-deterministic evt_ IDs. A new
  // deterministic-ID-only gate would reject real history. The immutable
  // original typed payload, invocation owner and exact pointer are stronger
  // evidence than the new naming convention. Scan EVERY owned history event
  // to reject orphan/duplicate/foreign phases, including staged or sealed
  // original bodies, rather than validating just pointer-targeted rows.
  let proof: ReturnType<typeof OxpLedgerHistoryProof.verify>
  try {
    proof = OxpLedgerHistoryProof.verify(source)
  } catch (error) {
    if (error instanceof OxpLedgerHistoryProof.HistoricalPhaseRejected) {
      throw new OfflineCopyRefused("original phase event proof failed: " + error.reason)
    }
    throw error
  }
  // A source WAL writer lock proves only that no transaction writes NOW.
  // It does not settle a legacy invocation whose actual tool side effect may
  // have happened before an old host crashed or lost its commit acknowledgment.
  // Such an invocation must be reconciled outside the migration; never move it
  // into a new generation as though admission alone proved completion.
  //
  // Pin the reviewed terminal statuses from OxpActivity.OutcomeStatus, rather
  // than treating any non-"running" string as a legitimate terminal result.
  // A legacy status without its durable completion timestamp is also unsafe.
  const unsettled = source
    .query<{ id: string }, []>(`
      SELECT id FROM oxp_invocation
      WHERE status NOT IN (
        'success', 'committed', 'cancelled_before_commit',
        'cancelled_after_commit', 'denied', 'conflict', 'failed',
        'ambiguous_external_result', 'interrupted'
      )
      OR time_completed IS NULL
      OR time_completed < time_started
      LIMIT 1
    `)
    .get()
  if (unsettled) {
    throw new OfflineCopyRefused("unsettled legacy OXP invocation prevents safe migration preparation")
  }
  const fk = source.query<Row, []>("PRAGMA foreign_key_check").all()
  if (fk.length > 0) throw new OfflineCopyRefused("legacy source has invalid SQLite foreign keys")
  return proof
}

function requirePreparedIdentity(target: Sqlite, expected: OxpLedgerGeneration.Expected) {
  const snapshot = OxpLedgerSchema.reviewedSnapshot()
  const expectedObjects = new Map(snapshot.statements.map((item) => [item.kind + ":" + item.name, item.sql.trim()]))
  expectedObjects.set("table:" + OxpLedgerGeneration.TABLE, OxpLedgerGeneration.MIGRATION_DDL.trim())
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) {
    expectedObjects.set(item.kind + ":" + item.name, item.sql.trim())
  }
  const actual = target
    .query<
      { type: string; name: string; sql: string },
      []
    >("SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
    .all()
  if (
    actual.length !== expectedObjects.size ||
    actual.some((item) => expectedObjects.get(item.type + ":" + item.name) !== item.sql.trim())
  ) {
    throw new OfflineCopyRefused("prepared target schema differs from reviewed canonical OXP/EventV2 schema")
  }
  const row = target
    .query<
      {
        format_version: number
        generation: number
        source_path_digest: string
        manifest_digest: string
        state: string
      },
      []
    >("SELECT format_version,generation,source_path_digest,manifest_digest,state FROM oxp_ledger_generation WHERE id=1")
    .get()
  if (
    !row ||
    row.format_version !== 1 ||
    row.state !== "prepared" ||
    row.generation !== expected.generation ||
    row.manifest_digest !== expected.manifestDigest ||
    row.source_path_digest !== OxpLedgerGeneration.sourceDigest(expected.canonicalMainFilename)
  ) {
    throw new OfflineCopyRefused("target is not the pinned PREPARED ledger generation")
  }
}

/** An untouched PREPARED native->OXP target has never owned executions.
 * Retired IDs prove previous use or tampering, even if all history/claim
 * rows were purged. Copy/revalidation must not silently erase that fence. */
function requireNoRetiredInvocations(target: Sqlite) {
  if (queryObject(target, 'SELECT count(*) AS count FROM "oxp_ledger_retired_invocation"')?.count !== 0) {
    throw new OfflineCopyRefused("prepared OXP ledger has prior retired invocation IDs; target is not fresh")
  }
}

/** A PREPARED ledger's private change counter is NOT a source history table.
 * It starts at zero and increases transactionally as original OXP rows are
 * staged into the target. An intervening insert-then-delete can restore the
 * exact source row bytes while advancing this irreversible counter; verify
 * must reject that prepared target instead of endorsing a stale copy receipt. */
function changeRevision(db: Sqlite) {
  const row=db.query<{event_revision:number;projection_revision:number},[]>(
    `SELECT event_revision,projection_revision FROM "${OxpLedgerChangeSequenceDDL.TABLE}" WHERE id=1`,
  ).get()
  const event=row?.event_revision??0
  const projection=row?.projection_revision??0
  if(!Number.isSafeInteger(event) || event<0 ||
     !Number.isSafeInteger(projection) || projection<0 ||
     event>OxpLedgerChangeSequenceDDL.MAX_REVISION ||
     projection>OxpLedgerChangeSequenceDDL.MAX_REVISION) {
    throw new OfflineCopyRefused("prepared original-history change watermark is invalid")
  }
  return { event, projection }
}
function expectedRevision(reports: readonly {table: Plan.Table;count:number}[]) {
  const relevant = new Set<string>(OxpLedgerChangeSequenceDDL.PROJECTION_TABLES)
  return {
    event: reports.find(row=>row.table==="event")?.count??0,
    projection: reports
      .filter(row=>relevant.has(row.table))
      .reduce((sum,row)=>sum+row.count,0),
  }
}
function requireRevision(db:Sqlite,reports:readonly {table:Plan.Table;count:number}[]) {
  const actual=changeRevision(db)
  const expected=expectedRevision(reports)
  if(actual.event!==expected.event || actual.projection!==expected.projection) {
    throw new OfflineCopyRefused(
      "prepared private change sequence differs from exactly staged original-history rows",
    )
  }
}
/**
 * The only legal PREPARED target journal after copy is the exact deterministic
 * tail of the original row INSERT order, not merely a plausible counter and
 * source/target row fingerprints. In particular, replacing a journal record
 * with a different operation/type or deleting one after copy cannot make an
 * otherwise valid signed-lookalike receipt authorize a damaged live feed.
 *
 * This verification costs O(number of reviewed tables + 2048 tail rows),
 * independent of the total migrated history length.
 */
function requirePreparedJournal(target: Sqlite, reports: readonly { table: Plan.Table;count: number }[]) {
  const wanted = expectedRevision(reports)
  const total = wanted.event+wanted.projection
  if (!Number.isSafeInteger(total) || total > OxpLedgerChangeJournalDDL.MAX_CURSOR) {
    throw new OfflineCopyRefused("private original history journal exceeds safe sequence range")
  }
  const floor=Math.max(0,total-OxpLedgerChangeJournalDDL.CAPACITY)
  const expected: Array<{seq:number;source:string;operation:string;object_type:string}> = []
  const watched=new Set<string>(OxpLedgerChangeSequenceDDL.PROJECTION_TABLES)
  let seq=0
  for(const row of reports) {
    if(row.table!=="event" && !watched.has(row.table))continue
    const prior=seq
    seq+=row.count
    if(seq<=floor)continue
    const offset=Math.max(0,floor-prior)
    for(let index=offset;index<row.count;index++){
      expected.push({
        seq:prior+index+1,
        source:row.table==="event"?"event":"projection",
        operation:"insert",
        object_type:row.table,
      })
    }
  }
  const actual=target.query<{
    seq:number;source:string;operation:string;object_type:string
  },[]>(`SELECT seq,source,operation,object_type FROM "${OxpLedgerChangeJournalDDL.TABLE}" ORDER BY seq ASC`).all()
  if(seq!==total || actual.length!==expected.length ||
    actual.some((row,i)=>JSON.stringify(row)!==JSON.stringify(expected[i]))) {
    throw new OfflineCopyRefused("prepared original-history journal diverged from exact migration INSERT sequence")
  }
}
function requirePreparedEmpty(target: Sqlite, expected: OxpLedgerGeneration.Expected) {
  requirePreparedIdentity(target, expected)
  for (const table of Plan.INSERT_ORDER) {
    const row = queryObject(target, `SELECT count(*) AS count FROM ${quote(table)}`)
    if (row?.count !== 0) throw new OfflineCopyRefused(`target already contains data in ${table}`)
  }
  if (queryObject(target, 'SELECT count(*) AS count FROM "oxp_ledger_dispatch_claim"')?.count !== 0) {
    throw new OfflineCopyRefused("prepared OXP ledger dispatch claims must be empty before migration")
  }
  requireNoRetiredInvocations(target)
  const initial=changeRevision(target)
  if(initial.event!==0 || initial.projection!==0) {
    throw new OfflineCopyRefused("prepared private change sequence already used before offline copy")
  }
  const journal=target.query<{n:number},[]>(
    `SELECT COUNT(*) AS n FROM "${OxpLedgerChangeJournalDDL.TABLE}"`,
  ).get()
  if(journal?.n!==0)throw new OfflineCopyRefused("prepared private original journal already contains history")
  const contract = target
    .query<
      { enabled: number; contract_version: number; activated_at: number | null },
      []
    >("SELECT enabled, contract_version, activated_at FROM event_payload_contract WHERE id=1")
    .get()
  if (!contract || contract.enabled !== 0 || contract.contract_version !== 3 || contract.activated_at !== null) {
    throw new OfflineCopyRefused("prepared target EventV2 payload contract is not the canonical disabled seed")
  }
}

function transfer(source: Sqlite, target: Sqlite) {
  const reports: Array<{ table: Plan.Table; count: number; digest: string }> = []
  for (const table of Plan.INSERT_ORDER) {
    const names = columns(source, table).map((column) => column.name)
    const binder = names.map(() => "?").join(",")
    const insert = target.query(`INSERT INTO ${quote(table)} (${names.map(quote).join(",")}) VALUES (${binder})`)
    const selection = `SELECT * FROM ${quote(table)} WHERE ${Plan.ROW_FILTERS[table]} ORDER BY ${order(source, table)}`
    for (const row of source.query<Row, []>(selection).iterate()) {
      insert.run(...names.map((name) => row[name] as SQLiteValue))
    }
    const first = fingerprint(source, table, Plan.ROW_FILTERS[table])
    const second = fingerprint(target, table, "1=1")
    if (first.count !== second.count || first.digest !== second.digest) {
      throw new OfflineCopyRefused(`source/target value mismatch in ${table}`)
    }
    reports.push({ table, ...first })
  }
  return reports
}

function verifyPayloads(target: Sqlite, mode: "copy" | "verify" = "copy") {
  // The original global meta.refs includes native Session payload consumers.
  // In the new physical OXP WAL, only OXP EventV2 rows contribute refs.
  // Rebase exactly from the preserved original event references.
  const refs = new Map<string, number>()
  for (const event of target.query<{ data: string | Uint8Array }, []>("SELECT data FROM event").iterate()) {
    const payload = JSON.parse(typeof event.data === "string" ? event.data : decodeValueBytes(event.data)) as {
      $eventPayload?: { id?: unknown }
    }
    const id = payload.$eventPayload?.id
    if (id !== undefined) {
      if (typeof id !== "string") throw new OfflineCopyRefused("event payload reference id is not a string")
      refs.set(id, (refs.get(id) ?? 0) + 1)
    }
  }
  const change = mode === "copy" ? target.query("UPDATE event_payload_meta SET refs=? WHERE payload_id=?") : undefined
  for (const meta of target
    .query<
      {
          payload_id: string
          chunk_count: number
          state: string
          refs: number
        },
        []
      >("SELECT payload_id,chunk_count,state,refs FROM event_payload_meta")
    .iterate()) {
    const claimed = refs.get(meta.payload_id)
    if (!claimed || !["legacy", "ready"].includes(meta.state)) {
      throw new OfflineCopyRefused("OXP event payload is unowned, incomplete or not yet ready")
    }
    const chunks = target
      .query<
        { count: number; min: number | null; max: number | null },
        [string]
      >("SELECT count(*) AS count, min(chunk_index) AS min, max(chunk_index) AS max FROM event_payload_chunk WHERE payload_id=?")
      .get(meta.payload_id)
    if (!chunks || chunks.count !== meta.chunk_count || chunks.min !== 0 || chunks.max !== meta.chunk_count - 1) {
      throw new OfflineCopyRefused("OXP EventV2 payload chunks are incomplete")
    }
    if (mode === "verify") {
      if (meta.refs !== claimed) throw new OfflineCopyRefused("prepared OXP payload reference count changed")
    } else {
      change!.run(claimed, meta.payload_id)
    }
  }
  if (
    refs.size !== target.query<{ count: number }, []>("SELECT count(*) AS count FROM event_payload_meta").get()?.count
  ) {
    throw new OfflineCopyRefused("referenced OXP payload was not copied")
  }
  return refs
}

function restoreAutoIncrement(source: Sqlite, target: Sqlite) {
  const exists = source.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name='sqlite_sequence'").get()
  if (!exists) return
  const seq = source.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name='oxp_history_outbox'").get()
  if (!seq) return
  target.query("DELETE FROM sqlite_sequence WHERE name='oxp_history_outbox'").run()
  target.query("INSERT INTO sqlite_sequence(name,seq) VALUES ('oxp_history_outbox',?)").run(seq.seq)
}

type TableReport = { table: Plan.Table; count: number; digest: string }

function digestReceipt(
  expected: OxpLedgerGeneration.Expected,
  reports: readonly TableReport[],
  history: ReturnType<typeof OxpLedgerHistoryProof.verify>,
) {
  // This is an integrity digest, NOT an authenticated migration manifest.
  return createHash("sha256")
    .update("openfork:oxp-offline-copy:v2\0")
    .update(JSON.stringify({ manifest: expected.manifestDigest, tables: reports, history }))
    .digest("hex")
}

function copyUnderFences(source: Sqlite, target: Sqlite, expected: OxpLedgerGeneration.Expected) {
  source.exec("PRAGMA busy_timeout=0")
  target.exec("PRAGMA busy_timeout=0")
  source.exec("BEGIN IMMEDIATE")
  let targetStarted = false
  try {
    const originalHistoryProof = assertNoUnsafeSource(source)
    requirePreparedEmpty(target, expected)
    target.exec("PRAGMA foreign_keys=OFF")
    target.exec("BEGIN IMMEDIATE")
    targetStarted = true

    // Canonical triggers maintain runtime policy; disable them for exact
    // historical copy, then restore the reviewed SQL inside this SAME target
    // transaction, before running foreign_key_check and publishing COMMIT.
    const snapshot = OxpLedgerSchema.reviewedSnapshot()
    for (const item of snapshot.statements.filter((entry) => entry.kind === "trigger")) {
      target.exec(`DROP TRIGGER ${quote(item.name)}`)
    }
    const reports = transfer(source, target)
    // The supplemental source-only SQL change triggers remain installed
    // during this PREPARED copy; each INSERT increments the corresponding
    // durable counter in the SAME transaction. Verify exact values before
    // COMMIT, so an incorrectly installed trigger cannot silently activate.
    requireRevision(target,reports)
    requirePreparedJournal(target,reports)
    const referencedPayloads = verifyPayloads(target).size
    const copiedHistoryProof = OxpLedgerHistoryProof.verify(target)
    if (JSON.stringify(copiedHistoryProof) !== JSON.stringify(originalHistoryProof)) {
      throw new OfflineCopyRefused("prepared OXP ledger does not preserve its original phase ownership proof")
    }
    restoreAutoIncrement(source, target)
    const previousContract = source
      .query<
        {
          enabled: number
          contract_version: number
          activated_at: number | null
        },
        []
      >("SELECT enabled,contract_version,activated_at FROM event_payload_contract WHERE id=1")
      .get()
    if (!previousContract || previousContract.contract_version !== 3 || ![0, 1].includes(previousContract.enabled)) {
      throw new OfflineCopyRefused("legacy EventV2 payload-contract version is unknown")
    }
    target
      .query("UPDATE event_payload_contract SET enabled=?,contract_version=?,activated_at=? WHERE id=1")
      .run(previousContract.enabled, previousContract.contract_version, previousContract.activated_at)
    for (const item of snapshot.statements.filter((entry) => entry.kind === "trigger")) target.exec(item.sql)

    const fk = target.query<Row, []>("PRAGMA foreign_key_check").all()
    if (fk.length > 0) throw new OfflineCopyRefused("copied OXP ledger fails foreign-key integrity")
    const integrity = target.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()
    if (integrity?.integrity_check !== "ok") throw new OfflineCopyRefused("copied OXP ledger fails integrity_check")
    const totalRows = reports.reduce((sum, report) => sum + report.count, 0)
    // A legacy v1 receipt lacks this original historical identity proof.
    const receiptDigest = digestReceipt(expected, reports, originalHistoryProof)

    target.exec("COMMIT")
    targetStarted = false
    return {
      status: "copied-prepared" as const,
      receiptVersion: 2 as const,
      cutoverAuthorized: false as const,
      generation: expected.generation,
      sourcePathDigest: OxpLedgerGeneration.sourceDigest(expected.canonicalMainFilename),
      manifestDigest: expected.manifestDigest,
      receiptDigest,
      totalRows,
      referencedPayloads,
      historicalPhaseProof: originalHistoryProof,
      tables: reports,
    }
  } catch (error) {
    if (targetStarted) {
      try {
        target.exec("ROLLBACK")
      } catch {}
    }
    throw error
  } finally {
    try {
      source.exec("ROLLBACK")
    } catch {}
  }
}

/** Only call in an offline migration process while ALL legacy OXP writers are
 * independently stopped. This method refuses if the source's SQLite writer
 * cannot be exclusively reserved immediately. It never activates a ledger.
 */
export async function copyPrepared(expected: OxpLedgerGeneration.Expected) {
  const canonical = await realpath(expected.canonicalMainFilename)
  if (canonical !== expected.canonicalMainFilename) {
    throw new OfflineCopyRefused("offline migration source pathname is not canonical")
  }
  return OxpLedger.withExclusiveOwner(canonical, async (ledger) => {
    const source = new Sqlite(canonical, { create: false, readwrite: true })
    const target = new Sqlite(ledger, { create: false, readwrite: true })
    try {
      return copyUnderFences(source, target, expected)
    } finally {
      target.close()
      source.close()
    }
  })
}

export type PreparedCopyReceipt = ReturnType<typeof copyUnderFences>

/**
 * Re-check a previously prepared P5 snapshot under fresh source+target writer
 * fences. Unlike copyPrepared, this makes NO durable changes at all. Its
 * receipt is an integrity comparison, NOT proof that legacy processes have
 * been stopped, that a backup is authenticated, or that cutover is safe.
 *
 * The external cutover coordinator must keep legacy writers excluded AFTER
 * this function releases its temporary SQLite locks. There is no activation
 * operation in this module, intentionally.
 */
export async function verifyPrepared(expected: OxpLedgerGeneration.Expected, receipt: PreparedCopyReceipt) {
  const canonical = await realpath(expected.canonicalMainFilename)
  if (canonical !== expected.canonicalMainFilename) {
    throw new OfflineCopyRefused("prepared verification source pathname is not canonical")
  }
  return OxpLedger.withExclusiveOwner(canonical, async (ledger) => {
    const source = new Sqlite(canonical, { create: false, readwrite: true })
    const target = new Sqlite(ledger, { create: false, readwrite: true })
    let sourceStarted = false
    let targetStarted = false
    try {
      source.exec("PRAGMA busy_timeout=0")
      target.exec("PRAGMA busy_timeout=0")
      source.exec("BEGIN IMMEDIATE")
      sourceStarted = true
      target.exec("BEGIN IMMEDIATE")
      targetStarted = true
      requirePreparedIdentity(target, expected)
      if (queryObject(target, 'SELECT count(*) AS count FROM "oxp_ledger_dispatch_claim"')?.count !== 0) {
        throw new OfflineCopyRefused("prepared target already contains dispatch claims")
      }
      requireNoRetiredInvocations(target)
      const originalHistoryProof = assertNoUnsafeSource(source)
      const copiedHistoryProof = assertNoUnsafeSource(target)
      if (JSON.stringify(copiedHistoryProof) !== JSON.stringify(originalHistoryProof)) {
        throw new OfflineCopyRefused("source and prepared target historical phase proof diverged")
      }

      // Copying legitimately rebases global EventV2 payload ref counts to
      // OXP-only references. Verify the target without UPDATE, and compare
      // the source's rows with that one documented normalization.
      const refs = verifyPayloads(target, "verify")
      const reports: TableReport[] = []
      for (const table of Plan.INSERT_ORDER) {
        const original = fingerprint(source, table, Plan.ROW_FILTERS[table])
        reports.push({ table, ...original })
        const copied = fingerprint(target, table, "1=1")
        const expectedCopy =
          table === "event_payload_meta"
            ? fingerprint(source, table, Plan.ROW_FILTERS[table], (row) => {
                const id = row.payload_id
                if (typeof id !== "string" || !refs.has(id)) {
                  throw new OfflineCopyRefused("prepared EventV2 payload ownership diverged")
                }
                return { ...row, refs: refs.get(id)! }
              })
            : original
        if (copied.count !== expectedCopy.count || copied.digest !== expectedCopy.digest) {
          throw new OfflineCopyRefused(`source/target prepared row drift in ${table}`)
        }
      }

      // Cross-source fingerprint parity alone cannot see a net-zero
      // insert/delete/restore on the prepared target. The irreversible
      // private change watermark must STILL match exactly the initial
      // migration INSERT footprint; any post-copy mutation is refused.
      requireRevision(target,reports)
      requirePreparedJournal(target,reports)

      const contract = (db: Sqlite) =>
        db.query<{ enabled: number; contract_version: number; activated_at: number | null }, []>(
          "SELECT enabled,contract_version,activated_at FROM event_payload_contract WHERE id=1",
        ).get()
      if (!contract(source) || JSON.stringify(contract(source)) !== JSON.stringify(contract(target))) {
        throw new OfflineCopyRefused("prepared EventV2 payload contract differs from legacy source")
      }
      const sequence = (db: Sqlite) =>
        db.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name='oxp_history_outbox'").get()?.seq ?? null
      if (sequence(source) !== sequence(target)) {
        throw new OfflineCopyRefused("prepared outbox autoincrement sequence changed")
      }
      if (target.query<Row, []>("PRAGMA foreign_key_check").all().length !== 0) {
        throw new OfflineCopyRefused("prepared target foreign keys changed")
      }
      if (target.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok") {
        throw new OfflineCopyRefused("prepared target integrity changed")
      }

      const receiptDigest = digestReceipt(expected, reports, originalHistoryProof)
      const totalRows = reports.reduce((sum, report) => sum + report.count, 0)
      if (
        !receipt ||
        receipt.status !== "copied-prepared" ||
        receipt.receiptVersion !== 2 ||
        receipt.cutoverAuthorized !== false ||
        receipt.generation !== expected.generation ||
        receipt.sourcePathDigest !== OxpLedgerGeneration.sourceDigest(canonical) ||
        receipt.manifestDigest !== expected.manifestDigest ||
        receipt.receiptDigest !== receiptDigest ||
        receipt.totalRows !== totalRows ||
        receipt.referencedPayloads !== refs.size ||
        JSON.stringify(receipt.tables) !== JSON.stringify(reports) ||
        JSON.stringify(receipt.historicalPhaseProof) !== JSON.stringify(originalHistoryProof)
      ) {
        throw new OfflineCopyRefused("prepared source/target no longer match the original v2 copy receipt")
      }
      return {
        status: "verified-prepared" as const,
        receiptVersion: 2 as const,
        cutoverAuthorized: false as const,
        generation: expected.generation,
        sourcePathDigest: receipt.sourcePathDigest,
        receiptDigest,
        totalRows,
      }
    } finally {
      if (targetStarted) {
        try {
          target.exec("ROLLBACK")
        } catch {}
      }
      if (sourceStarted) {
        try {
          source.exec("ROLLBACK")
        } catch {}
      }
      target.close()
      source.close()
    }
  })
}
