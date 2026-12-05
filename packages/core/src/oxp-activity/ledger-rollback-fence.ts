/**
 * Offline-only private-ledger rollback replay-authority fence (P9).
 * Comparing a restored snapshot must not reset a claimed invocation to
 * admitted, resurrect a privacy-erased ID, or erase a newer admission.
 * This verifies negative execution authority only: NOT original EventV2 data
 * parity, authenticated backup provenance, permanent old-writer exclusion,
 * authorization to restore, or a production cutover.
 */
export * as OxpLedgerRollbackFence from "./ledger-rollback-fence"

import { createHash } from "node:crypto"
import { Database as Sqlite } from "bun:sqlite"
import { copyFile, lstat, mkdtemp, open, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OxpLedger } from "./ledger"
import { OxpLedgerDispatch } from "./ledger-dispatch"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerSchema } from "./ledger-schema"
import { OxpLedgerBackupProof } from "./ledger-backup-proof"

export class RollbackReplayRejected extends Error {
  readonly _tag = "OXP_LEDGER_ROLLBACK_REPLAY_REJECTED"
  constructor(readonly reason: string) {
    super("OXP offline rollback replay proof refused: " + reason)
    this.name = "RollbackReplayRejected"
  }
}
type Scalar = string | number | bigint | null
type Row = Record<string, Scalar>
type Kind = "retired" | "invocations" | "dispatchClaims"
const FIELDS: Record<Kind, { table: string; key: string; fields: readonly string[] }> = {
  retired: { table: OxpLedgerDispatch.RETIRED_TABLE, key: "invocation_id", fields: ["invocation_id"] },
  invocations: { table: "oxp_invocation", key: "id", fields: [
    "id", "activity_id", "host_run_id", "observed_epoch", "plane", "tool", "action",
    "root_id", "root_alias", "status", "error_code", "time_started", "time_completed",
    "mutation_attempted", "mutation_committed",
  ] },
  dispatchClaims: { table: OxpLedgerDispatch.TABLE, key: "invocation_id", fields: [
    "invocation_id", "generation", "host_run_id", "request_digest", "execution_digest",
    "state", "claim_token", "claimed_at",
  ] },
}
const q = (name: string) => '"' + name.replaceAll('"', '""') + '"'
const kinds = ["retired", "invocations", "dispatchClaims"] as const

function fingerprint(db: Sqlite, kind: Kind) {
  const { table, key, fields } = FIELDS[kind]
  const statement = db.query<Row, []>(
    `SELECT ${fields.map(q).join(",")} FROM ${q(table)} ORDER BY ${q(key)} COLLATE BINARY`,
  )
  const rows = (statement as typeof statement & {
    safeIntegers: (enabled: boolean) => typeof statement
  }).safeIntegers(true)
  const hash = createHash("sha256").update("openfork:oxp-rollback-replay-authority:v1\0")
    .update(kind).update("\0")
  let count = 0
  for (const row of rows.iterate()) {
    const values = fields.map((field) => {
      const v = row[field]
      if (v === null) return ["null"]
      if (typeof v === "bigint") return ["integer", v.toString()]
      if (typeof v === "string") return ["text", v]
      if (typeof v === "number" && Number.isFinite(v)) return ["real", String(v)]
      throw new RollbackReplayRejected("invalid SQLite replay-authority value type")
    })
    const bytes = Buffer.from(JSON.stringify(values))
    const length = Buffer.allocUnsafe(8)
    length.writeBigUInt64BE(BigInt(bytes.length))
    hash.update(length).update(bytes)
    count++
    if (!Number.isSafeInteger(count)) throw new RollbackReplayRejected("replay-authority row count overflow")
  }
  return { count, digest: hash.digest("hex") }
}

/** Shared, fail-closed original-private-ledger structure+generation+integrity
 * gate for rollback comparisons and independently signed backup restores.
 * This only inspects an existing SQLite handle; it grants NO restore authority.
 */
export function assertLedger(db: Sqlite, expected: OxpLedgerGeneration.Expected, label: string) {
  const statements = [
    ...OxpLedgerSchema.reviewedSnapshot().statements,
    ...OxpLedgerDispatch.REVIEWED_DDL,
    { kind: "table", name: OxpLedgerGeneration.TABLE, sql: OxpLedgerGeneration.MIGRATION_DDL },
  ]
  const canonical = new Map(statements.map((x) => [x.kind + ":" + x.name, x.sql.trim()]))
  const objects = db.query<{ type: string; name: string; sql: string }, []>(
    "SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
  ).all()
  if (objects.length !== canonical.size ||
    objects.some((x) => canonical.get(x.type + ":" + x.name) !== x.sql.trim())) {
    throw new RollbackReplayRejected(label + " schema does not match the reviewed private ledger")
  }
  const generation = db.query<{
    format_version: number; generation: number; manifest_digest: string
    source_path_digest: string; state: string; activated_at: number | null
  }, []>("SELECT format_version,generation,manifest_digest,source_path_digest,state,activated_at FROM oxp_ledger_generation WHERE id=1").get()
  if (!generation || generation.format_version !== OxpLedgerGeneration.FORMAT_VERSION ||
    generation.state !== "active" || generation.activated_at === null ||
    generation.generation !== expected.generation ||
    generation.manifest_digest !== expected.manifestDigest ||
    generation.source_path_digest !== OxpLedgerGeneration.sourceDigest(expected.canonicalMainFilename)) {
    throw new RollbackReplayRejected(label + " does not match the externally pinned ACTIVE ledger")
  }
  const contract = db.query<{ contract_version: number; enabled: number; activated_at: number | null }, []>(
    "SELECT contract_version,enabled,activated_at FROM event_payload_contract WHERE id=1",
  ).get()
  if (!contract || contract.contract_version !== 3 ||
    ![0, 1].includes(contract.enabled) ||
    (contract.enabled === 0) !== (contract.activated_at === null)) {
    throw new RollbackReplayRejected(label + " event contract is not valid")
  }
  if (db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      db.query<{ table: string }, []>("PRAGMA foreign_key_check").all().length !== 0) {
    throw new RollbackReplayRejected(label + " integrity or foreign keys are inconsistent")
  }
}
async function noSidecars(file: string) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      await lstat(file + suffix)
      throw new RollbackReplayRejected("candidate image is not a standalone checkpointed SQLite image")
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
    }
  }
}
async function hashFile(file: string) {
  const fd = await open(file, "r")
  try {
    const hash = createHash("sha256")
    for await (const part of fd.createReadStream({ autoClose: false })) hash.update(part)
    return hash.digest("hex")
  } finally { await fd.close() }
}

/**
 * Acquires the current private-ledger Flock plus a fail-fast SQLite writer
 * reservation for the ENTIRE comparison. A separately checkpointed candidate
 * is copied to disposable storage and opened query_only; both original files
 * stay unchanged. Every outcome forbids automatic rollback and redispatch.
 */
export async function verifyCandidate(expected: OxpLedgerGeneration.Expected, candidatePath: string) {
  if (!expected?.canonicalMainFilename || !candidatePath ||
      !Number.isSafeInteger(expected.generation) || expected.generation <= 0 ||
      !/^[a-f0-9]{64}$/.test(expected.manifestDigest)) {
    throw new RollbackReplayRejected("external ledger source/generation/manifest pin is required")
  }
  if (await realpath(expected.canonicalMainFilename) !== expected.canonicalMainFilename) {
    throw new RollbackReplayRejected("source identity is not canonical")
  }
  return OxpLedger.withExclusiveOwner(expected.canonicalMainFilename, async (currentFile) => {
    const file = await lstat(candidatePath)
    if (!file.isFile() || file.isSymbolicLink()) {
      throw new RollbackReplayRejected("candidate must be a real standalone regular file")
    }
    const candidate = await realpath(candidatePath)
    const currentStat = await stat(currentFile, { bigint: true })
    const candidateStat = await stat(candidate, { bigint: true })
    const nativeStat = await stat(expected.canonicalMainFilename, { bigint: true })
    if (
      (currentStat.dev === candidateStat.dev && currentStat.ino === candidateStat.ino) ||
      (nativeStat.dev === candidateStat.dev && nativeStat.ino === candidateStat.ino)
    ) throw new RollbackReplayRejected("candidate physically aliases a currently owned database")
    await noSidecars(candidate)
    const digest = await hashFile(candidate)
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-rollback-proof-"))
    let active: Sqlite | undefined
    let locked = false
    try {
      const copy = join(dir, "candidate.sqlite")
      await copyFile(candidate, copy)
      if (digest !== await hashFile(copy)) throw new RollbackReplayRejected("candidate copy changed")
      active = new Sqlite(currentFile, { create: false, readwrite: true })
      active.exec("PRAGMA busy_timeout=0")
      try {
        active.exec("BEGIN IMMEDIATE")
        locked = true
      } catch {
        throw new RollbackReplayRejected("current ledger writer is busy; cannot verify rollback")
      }
      const restored = new Sqlite(copy, { create: false, readonly: true })
      try {
        restored.exec("PRAGMA query_only=ON")
        restored.exec("BEGIN")
        assertLedger(active, expected, "current")
        assertLedger(restored, expected, "candidate")
        const counts = {} as Record<Kind, number>
        for (const kind of kinds) {
          const original = fingerprint(active, kind)
          const proposal = fingerprint(restored, kind)
          if (original.count !== proposal.count || original.digest !== proposal.digest) {
            throw new RollbackReplayRejected("candidate differs in durable " + kind + " replay authority")
          }
          counts[kind] = original.count
        }
        // Replay protection is necessary but not sufficient. A candidate
        // retaining the same calls/claims could still silently lose original
        // EventV2 data, staged chunks, canonical values or archive metadata.
        // Reuse the existing byte-/SQLite-storage-class-aware native backup
        // oracle to compare EVERY reviewed table, index and stored rowid.
        // A true result here proves logical stored-state parity during the
        // fenced snapshot, NOT physical secure erasure or authenticated bytes.
        const currentHistory = OxpLedgerBackupProof.snapshot(active)
        const candidateHistory = OxpLedgerBackupProof.snapshot(restored)
        if (currentHistory.digest !== candidateHistory.digest) {
          throw new RollbackReplayRejected("candidate stored SQLite history or schema differs from current ledger")
        }
        if (await hashFile(candidate) !== digest) {
          throw new RollbackReplayRejected("candidate image changed while comparison was running")
        }
        await noSidecars(candidate)
        return Object.freeze({
          status: "replay-authority-state-matched" as const,
          cutoverAuthorized: false as const,
          dataParityVerified: true as const,
          legacyWriterExclusionVerified: false as const,
          generation: expected.generation,
          tablesCompared: currentHistory.tableCount,
          rowsCompared: currentHistory.rowCount,
          retiredIDsCompared: counts.retired,
          liveInvocationsCompared: counts.invocations,
          dispatchClaimsCompared: counts.dispatchClaims,
        })
      } finally {
        try { restored.exec("ROLLBACK") } catch {}
        restored.close()
      }
    } finally {
      if (locked && active) {
        try { active.exec("ROLLBACK") } catch {}
      }
      active?.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  })
}
