/**
 * Offline-only source/backup restoration verifier for P5.
 *
 * Requires the independently signed preparation document. It never creates a
 * backup, changes existing user files or activates a generation. Under a
 * fail-fast native WAL writer fence, it restores the signed *standalone*
 * backup bytes into a disposable directory and compares every stored SQLite
 * table and schema object (including FTS5 shadow tables) with the source.
 *
 * Hashing an artifact is not proof of recoverability. This module checks the
 * restored image with SQLite's full integrity/FK checks and a typed logical
 * snapshot. It cannot prove that an old binary stays stopped once we release
 * the source writer lock; no return value licenses a production cutover.
 */
export * as OxpLedgerBackupProof from "./ledger-backup-proof"

import { createHash } from "node:crypto"
import { Database as Sqlite } from "bun:sqlite"
import { copyFile, lstat, mkdtemp, open, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OxpLedgerProvenance } from "./ledger-provenance"

const PREFIX = "openfork:oxp-offline-native-backup-snapshot:v1\0"
type Value = bigint | number | string | Uint8Array | null
type ObjectRow = { readonly type: string; readonly name: string; readonly tbl_name: string; readonly sql: string | null }
type TableInfo = { readonly schema: string; readonly name: string; readonly type: string; readonly wr: number }
type Column = { readonly name: string; readonly hidden: number; readonly pk: number }
type TableReport = { readonly table: string; readonly rows: number; readonly sha256: string }

export class BackupSnapshotRejected extends Error {
  readonly _tag = "OXP_LEDGER_BACKUP_SNAPSHOT_REJECTED"
  constructor(readonly reason: string) {
    super("OXP offline native backup snapshot refused: " + reason)
    this.name = "BackupSnapshotRejected"
  }
}

function q(identifier: string) {
  return '"' + identifier.replaceAll('"', '""') + '"'
}

function bytesOf(value: Value, type: string): Buffer {
  switch (type) {
    case "null":
      if (value !== null) throw new BackupSnapshotRejected("SQLite NULL type/value inconsistency")
      return Buffer.alloc(0)
    case "integer":
      if (typeof value !== "bigint") throw new BackupSnapshotRejected("SQLite integer was not decoded losslessly")
      return Buffer.from(value.toString(10))
    case "real": {
      if (typeof value !== "number") throw new BackupSnapshotRejected("SQLite floating point type inconsistency")
      const encoded = Buffer.allocUnsafe(8)
      encoded.writeDoubleBE(value)
      return encoded
    }
    case "text":
      if (typeof value !== "string") throw new BackupSnapshotRejected("SQLite text type inconsistency")
      return Buffer.from(value, "utf8")
    case "blob":
      if (!(value instanceof Uint8Array)) throw new BackupSnapshotRejected("SQLite BLOB type inconsistency")
      return Buffer.from(value)
    default:
      throw new BackupSnapshotRejected("unrecognized SQLite storage class")
  }
}

function frame(hash: ReturnType<typeof createHash>, type: string, data: Buffer) {
  const len = Buffer.allocUnsafe(8)
  len.writeBigUInt64BE(BigInt(data.length))
  hash.update(type).update("\0").update(len).update(data)
}

function schema(db: Sqlite) {
  const objects = db.query<ObjectRow, []>(
    "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name,tbl_name",
  ).all()
  const tables = db.query<TableInfo, []>("PRAGMA table_list").all()
    .filter((item) => item.schema === "main" && item.name !== "sqlite_schema")
  const known = new Set(objects.filter((item) => item.type === "table").map((item) => item.name))
  for (const table of tables) {
    if (!known.has(table.name)) continue
    if (!["table", "shadow", "virtual"].includes(table.type)) {
      throw new BackupSnapshotRejected("unsupported native SQLite table class")
    }
    if (table.type === "virtual") {
      // FTS5's stored index data is contained in its shadow tables. Refuse
      // other virtual modules rather than pretending their hidden state was
      // copied. FTS5 custom tokenizers require a separately validated runtime.
      const ddl = objects.find((item) => item.name === table.name && item.type === "table")?.sql
      if (!ddl || !/^CREATE\s+VIRTUAL\s+TABLE\s+/i.test(ddl) || !/\bUSING\s+fts5\s*\(/i.test(ddl)) {
        throw new BackupSnapshotRejected("unreviewed virtual SQLite table requires a separate backup oracle")
      }
      for (const suffix of ["_data", "_idx", "_config"]) {
        if (!known.has(table.name + suffix)) {
          throw new BackupSnapshotRejected("FTS5 index missing mandatory physical shadow state")
        }
      }
    }
  }
  const snapshot = JSON.stringify({
    objects,
    tables: tables.map((table) => ({ name: table.name, type: table.type, wr: table.wr }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  })
  return { objects, tables, snapshot }
}

function assertHealthy(db: Sqlite) {
  const integrity = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all()
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
    throw new BackupSnapshotRejected("SQLite integrity_check did not pass on the restored image")
  }
  const fk = db.query<{ table: string }, []>("PRAGMA foreign_key_check").all()
  if (fk.length > 0) throw new BackupSnapshotRejected("native SQLite foreign keys are inconsistent")
}

function fingerprint(db: Sqlite, table: TableInfo): TableReport {
  const columns = db.query<Column, []>(`PRAGMA table_xinfo(${q(table.name)})`).all()
    .filter((column) => column.hidden === 0 || column.hidden === 2 || column.hidden === 3)
  if (!columns.length) throw new BackupSnapshotRejected("native table has no inspectable stored columns")
  const withoutRowid = table.wr === 1
  // In SQLite, a user-defined column named "rowid" shadows that alias for
  // the hidden storage rowid; _rowid_ and oid may be independently shadowed.
  // Select an unshadowed alias or refuse, instead of hashing an arbitrary
  // user field and overlooking a changed physical row identity.
  const names = new Set(columns.map((column) => column.name.toLowerCase()))
  const rowidAlias = withoutRowid ? undefined : ["rowid", "_rowid_", "oid"].find((name) => !names.has(name))
  if (!withoutRowid && !rowidAlias) {
    throw new BackupSnapshotRejected("all hidden native SQLite rowid aliases are shadowed")
  }
  const select = [
    ...(withoutRowid ? [] : [`${rowidAlias} AS "__oxp_rowid"`]),
    ...columns.flatMap((column, index) => [
      `typeof(${q(column.name)}) AS ${q("__oxp_type_" + index)}`,
      `${q(column.name)} AS ${q("__oxp_value_" + index)}`,
    ]),
  ]
  const pk = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk)
  if (withoutRowid && pk.length === 0) {
    throw new BackupSnapshotRejected("WITHOUT ROWID table lacks a deterministic primary key")
  }
  const ordering = withoutRowid ? pk.map((column) => q(column.name)).join(",") : rowidAlias!
  // Bun's runtime Statement.safeIntegers(true) is required here. Without it
  // SQLite 64-bit integers silently round beyond JS's safe integer range;
  // the current TypeScript declaration for bun:sqlite omits this runtime
  // method, so keep the narrow compatibility type explicit.
  const statement = db.query<Record<string, Value>, []>(
    `SELECT ${select.join(", ")} FROM ${q(table.name)} ORDER BY ${ordering}`,
  )
  const query = (
    statement as typeof statement & { safeIntegers: (enabled: boolean) => typeof statement }
  ).safeIntegers(true)
  const hash = createHash("sha256").update(PREFIX).update(table.name).update("\0")
  let rows = 0
  for (const row of query.iterate()) {
    if (!withoutRowid) frame(hash, "rowid", bytesOf(row.__oxp_rowid!, "integer"))
    for (let index = 0; index < columns.length; index++) {
      const type = row["__oxp_type_" + index]
      if (typeof type !== "string") throw new BackupSnapshotRejected("SQLite type probe malformed")
      const name = "__oxp_value_" + index
      if (!Object.hasOwn(row, name)) throw new BackupSnapshotRejected("SQLite row projection incomplete")
      frame(hash, type, bytesOf(row[name]!, type))
    }
    rows++
  }
  return { table: table.name, rows, sha256: hash.digest("hex") }
}

/** The one canonical lossless SQLite schema/row fingerprint also used by the
 * offline private-ledger rollback guard. Caller must hold an external writer
 * fence and one stable SQLite snapshot; this function grants no restore
 * authority or backup provenance. */
export function snapshot(db: Sqlite) {
  assertHealthy(db)
  const structure = schema(db)
  const reports: TableReport[] = []
  // A virtual FTS5 root is derived; the physical shadow tables and base
  // content are hashed, not merely the virtual query results.
  for (const table of structure.tables.filter((table) => table.type !== "virtual").sort((a, b) => a.name.localeCompare(b.name))) {
    reports.push(fingerprint(db, table))
  }
  const digest = createHash("sha256")
    .update(PREFIX).update(structure.snapshot).update("\0")
    .update(JSON.stringify(reports)).digest("hex")
  return { digest, tableCount: reports.length, rowCount: reports.reduce((sum, row) => sum + row.rows, 0), reports }
}

async function fileHash(path: string) {
  const fd = await open(path, "r")
  try {
    const sha = createHash("sha256")
    for await (const chunk of fd.createReadStream({ autoClose: false })) sha.update(chunk)
    return sha.digest("hex")
  } finally {
    await fd.close()
  }
}

async function rejectSidecars(backup: string) {
  for (const name of [backup + "-wal", backup + "-shm", backup + "-journal"]) {
    try {
      await lstat(name)
      throw new BackupSnapshotRejected("standalone backup depends on or carries a SQLite sidecar")
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
    }
  }
}

function fileIdentity(info: { dev: bigint; ino: bigint; size: bigint; mtimeMs: bigint; ctimeMs: bigint }) {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":")
}

/**
 * The *caller* supplies a signed preparation and independently trusted policy.
 * No trusted state is read from the backup itself. Main-source BEGIN IMMEDIATE
 * holds a fail-fast native writer fence across the complete restore and
 * comparison, then ALWAYS releases it before this function returns.
 */
export async function verifyRestorableBackup(
  signed: OxpLedgerProvenance.Signed<OxpLedgerProvenance.PreparationClaims>,
  policy: OxpLedgerProvenance.TrustPolicy,
  backupPath: string,
) {
  const preparation = await OxpLedgerProvenance.verifyPreparation(signed, policy, backupPath)
  const backup = await realpath(backupPath)
  await rejectSidecars(backup)
  const initialIdentity = fileIdentity(await stat(backup, { bigint: true }))
  const main = preparation.expected.canonicalMainFilename
  const source = new Sqlite(main, { create: false, readwrite: true })
  let scratch: string | undefined
  let locked = false
  try {
    source.exec("PRAGMA busy_timeout=0")
    try {
      source.exec("BEGIN IMMEDIATE")
      locked = true
    } catch {
      throw new BackupSnapshotRejected("native source writer lock unavailable; snapshot comparison refused")
    }

    scratch = await mkdtemp(join(tmpdir(), "openfork-oxp-backup-restore-proof-"))
    const restoredFile = join(scratch, "restored.sqlite")
    await copyFile(backup, restoredFile)
    if ((await fileHash(restoredFile)) !== preparation.backupSHA256) {
      throw new BackupSnapshotRejected("restored backup copy differs from authenticated artifact")
    }
    const restored = new Sqlite(restoredFile, { create: false, readonly: true })
    try {
      restored.exec("PRAGMA query_only=ON")
      const actualSource = snapshot(source)
      const actualRestore = snapshot(restored)
      if (actualSource.digest !== actualRestore.digest) {
        throw new BackupSnapshotRejected("restored SQLite schema or typed native rows diverge from locked source")
      }
      // Recheck signed immutable backup after comparison while the source lock
      // is still held. A renamed or rewritten artifact is never accepted.
      if (fileIdentity(await stat(backup, { bigint: true })) !== initialIdentity) {
        throw new BackupSnapshotRejected("signed backup was replaced during snapshot proof")
      }
      await rejectSidecars(backup)
      const latest = await OxpLedgerProvenance.verifyPreparation(signed, policy, backup)
      if (latest.expected.manifestDigest !== preparation.expected.manifestDigest) {
        throw new BackupSnapshotRejected("preparation changed during snapshot proof")
      }
      return Object.freeze({
        status: "restored-snapshot-matches-locked-source" as const,
        cutoverAuthorized: false as const,
        generation: preparation.expected.generation,
        manifestDigest: preparation.expected.manifestDigest,
        backupSHA256: preparation.backupSHA256,
        snapshotDigest: actualSource.digest,
        tablesChecked: actualSource.tableCount,
        rowsChecked: actualSource.rowCount,
      })
    } finally {
      restored.close()
    }
  } finally {
    if (locked) {
      try { source.exec("ROLLBACK") } catch {}
    }
    source.close()
    if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
  }
}
