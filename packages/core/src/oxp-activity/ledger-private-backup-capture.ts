/**
 * P9 SOURCE-ONLY OFFLINE ORIGINAL PRIVATE LEDGER BACKUP CAPTURE.
 *
 * Produces a complete standalone SQLite image with NO source WAL writer race:
 * hold the exact physical OXP Flock AND a separate BEGIN IMMEDIATE native
 * SQLite writer reservation while a SECOND connection VACUUM INTOs a uniquely
 * named staging file. Source and staged images undergo the same complete
 * canonical DDL/integrity/foreign-key/typed-row check, including retired IDs,
 * claimed executions, history, BLOB values and payload chunks.
 *
 * Staging is synced, then atomically published through an exclusive hardlink
 * (no overwrite), and the staging filename removed. No signer or private key
 * is accepted; returning a SHA-256 is NOT an authenticated signature.
 *
 * IMPORTANT: Node on Windows/NTFS does not permit directory fsync (EPERM in
 * tested runtime). A file fsync + hardlink cannot certify directory-entry
 * power-loss persistence. The result deliberately reports this gap, and NEVER
 * grants release/cutover/restore/dispatch authority. The operator still needs
 * independent signing, postcrash retention checks, old-writer exclusion and
 * a live high-watermark exclusion before any production restore.
 *
 * Never invoked by running host; no default paths, autobootstrap, generation
 * transitions, schema writes, production data paths or installed changes.
 */
export * as OxpLedgerPrivateBackupCapture from "./ledger-private-backup-capture"

import { createHash, randomBytes } from "node:crypto"
import { Database as Sqlite } from "bun:sqlite"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { link, lstat, mkdtemp, open, realpath, rm, stat, unlink } from "node:fs/promises"
import { OxpLedger } from "./ledger"
import { OxpLedgerBackupProof } from "./ledger-backup-proof"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerRollbackFence } from "./ledger-rollback-fence"

export class BackupCaptureRejected extends Error {
  readonly _tag = "OXP_LEDGER_PRIVATE_BACKUP_CAPTURE_REJECTED"
  constructor(readonly reason: string) {
    super("Offline OXP private ledger capture refused: " + reason)
    this.name = "BackupCaptureRejected"
  }
}
function exists(path: string) {
  return lstat(path).then(() => true, (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  })
}
async function noSidecars(path: string) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (await exists(path + suffix)) {
      throw new BackupCaptureRejected("capture image has a dependent SQLite sidecar")
    }
  }
}
async function identity(path: string) {
  const s = await stat(path, { bigint: true })
  if (!s.isFile()) throw new BackupCaptureRejected("capture file is not regular")
  // Hardlink creation legitimately updates NTFS ctime for the SAME inode.
  // Verify exact 64-bit device/inode/size; the independently rehashed bytes
  // below verify integrity. Comparing ctime would reject every valid link.
  return [s.dev, s.ino, s.size].join(":")
}
async function hashFile(path: string) {
  const fd = await open(path, "r")
  try {
    const before = await fd.stat({ bigint: true })
    if (!before.isFile() || before.size <= 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new BackupCaptureRejected("captured backup is not a nonempty regular SQLite file")
    }
    const hash = createHash("sha256")
    for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk)
    const after = await fd.stat({ bigint: true })
    if (
      before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) throw new BackupCaptureRejected("captured SQLite file changed while hashing")
    return { backupSHA256: hash.digest("hex"), backupBytes: Number(after.size) }
  } finally { await fd.close() }
}
async function syncDirectory(path: string): Promise<boolean> {
  // Directory fsync may be unsupported by NTFS/libuv. Do not turn an
  // unsupported fsync into an unearned 'durable backup published' claim.
  try {
    const fd = await open(path, "r")
    try { await fd.sync(); return true }
    finally { await fd.close() }
  } catch {
    return false
  }
}
function trustedExpected(expected: OxpLedgerGeneration.Expected) {
  if (!expected || !Number.isSafeInteger(expected.generation) ||
    expected.generation <= 0 || !/^[a-f0-9]{64}$/.test(expected.manifestDigest) ||
    typeof expected.canonicalMainFilename !== "string" ||
    !isAbsolute(expected.canonicalMainFilename)) {
    throw new BackupCaptureRejected("external pinned generation/source/manifest required")
  }
}

/**
 * Creates exactly one NEW, unsigned, offline candidate at the explicitly
 * supplied absolute destination. It will NOT overwrite or delete anything
 * already present there. Atomic link publication is supported by the runtime,
 * but its parent directory durability is reported, not assumed.
 */
export async function captureCandidate(
  expected: OxpLedgerGeneration.Expected,
  destinationPath: string,
) {
  trustedExpected(expected)
  if (typeof destinationPath !== "string" || !isAbsolute(destinationPath)) {
    throw new BackupCaptureRejected("explicit absolute destination path required")
  }
  const requested = resolve(destinationPath)
  const requestedDir = dirname(requested)
  if (await realpath(expected.canonicalMainFilename) !== expected.canonicalMainFilename) {
    throw new BackupCaptureRejected("trusted source pathname is not canonical")
  }
  // Windows temp/profile paths can contain 8.3 aliases (SLOOSH~1), which
  // are NOT symlinks and should not be refused as noncanonical. Inspect the
  // complete ancestor chain for actual symlinks/junctions, THEN pin the
  // canonical parent once to eliminate multiple path aliases.
  for (let ancestor = requestedDir; ; ancestor = dirname(ancestor)) {
    if ((await lstat(ancestor)).isSymbolicLink()) {
      throw new BackupCaptureRejected("backup destination parent uses a symlink or junction")
    }
    if (dirname(ancestor) === ancestor) break
  }
  const directory = await realpath(requestedDir)
  const destination = join(directory, basename(requested))
  if (destination === expected.canonicalMainFilename || destination === OxpLedger.filename(expected.canonicalMainFilename)) {
    throw new BackupCaptureRejected("backup destination cannot alias native or OXP source")
  }
  if (await exists(destination)) {
    throw new BackupCaptureRejected("refusing to overwrite an existing backup or link")
  }
  await noSidecars(destination)
  return OxpLedger.withExclusiveOwner(expected.canonicalMainFilename, async (ledgerFile) => {
    const nativeStat = await stat(expected.canonicalMainFilename, { bigint: true })
    const ledgerStat = await stat(ledgerFile, { bigint: true })
    // A proposed output path is not permitted to refer to either owned file.
    if (nativeStat.dev === ledgerStat.dev && nativeStat.ino === ledgerStat.ino) {
      throw new BackupCaptureRejected("OXP WAL physically aliases native Session file")
    }
    const holder = new Sqlite(ledgerFile, { create: false, readwrite: true })
    let locked = false
    let stagingDir: string | undefined
    try {
      holder.exec("PRAGMA busy_timeout=0")
      try {
        holder.exec("BEGIN IMMEDIATE")
        locked = true
      } catch {
        throw new BackupCaptureRejected("private ledger writer busy; cannot freeze a backup")
      }
      OxpLedgerRollbackFence.assertLedger(holder, expected, "backup source")
      const before = OxpLedgerBackupProof.snapshot(holder)
      stagingDir = await mkdtemp(join(directory, ".openfork-oxp-capture-"))
      const staging = join(stagingDir, randomBytes(16).toString("hex") + ".sqlite")
      const vacuumReader = new Sqlite(ledgerFile, { create: false, readonly: true })
      try {
        vacuumReader.exec("PRAGMA busy_timeout=0")
        // SQLite guarantees VACUUM INTO a complete, consistent database.
        // The second handle is essential: VACUUM INTO cannot run inside
        // the holder's active BEGIN IMMEDIATE transaction.
        vacuumReader.query("VACUUM main INTO ?").run(staging)
      } finally { vacuumReader.close() }
      await noSidecars(staging)
      const copy = new Sqlite(staging, { readonly: true, create: false })
      try {
        copy.exec("PRAGMA query_only=ON")
        OxpLedgerRollbackFence.assertLedger(copy, expected, "captured backup")
        const restored = OxpLedgerBackupProof.snapshot(copy)
        if (before.digest !== restored.digest ||
          before.tableCount !== restored.tableCount ||
          before.rowCount !== restored.rowCount) {
          throw new BackupCaptureRejected("backup typed SQLite/EventV2 history differs from frozen source")
        }
      } finally { copy.close() }
      await noSidecars(staging)
      const bytes = await hashFile(staging)
      const file = await open(staging, "r+")
      try { await file.sync() } finally { await file.close() }
      const immutable = await identity(staging)
      if (await exists(destination)) {
        throw new BackupCaptureRejected("destination was created during capture; never overwrite")
      }
      await noSidecars(destination)
      // A same-filesystem hardlink is an atomic exclusive publication.
      // Unlike rename() on Windows this fails if another process created
      // destination; no partial final backup or clobbered existing image.
      try {
        await link(staging, destination)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new BackupCaptureRejected("backup destination was already published by another owner")
        }
        throw error
      }
      // From here an unexpectedly interrupted process can leave a VALID
      // unsigned snapshot. It can NEVER on its own authorize restoration.
      const directorySyncVerified = await syncDirectory(directory)
      if (await identity(destination) !== immutable) {
        throw new BackupCaptureRejected("backup changed between verification and publication")
      }
      if ((await hashFile(destination)).backupSHA256 !== bytes.backupSHA256) {
        throw new BackupCaptureRejected("backup digest changed after exclusive publication")
      }
      // A separate process could have introduced a -wal/-shm/-journal
      // sibling between the pre-link check and the atomic publication. The
      // signed restore verifier also checks this, but the producer must not
      // acknowledge a polluted candidate either.
      await noSidecars(destination)
      return Object.freeze({
        status: "unsigned-private-backup-candidate" as const,
        backupPath: destination,
        backupSHA256: bytes.backupSHA256,
        backupBytes: bytes.backupBytes,
        snapshotDigest: before.digest,
        tables: before.tableCount,
        rows: before.rowCount,
        generation: expected.generation,
        manifestDigest: expected.manifestDigest,
        sourcePathDigest: OxpLedgerGeneration.sourceDigest(expected.canonicalMainFilename),
        fileSyncVerified: true as const,
        directorySyncVerified,
        signed: false as const,
        independentProvenanceVerified: false as const,
        powerLossDurabilityCertified: false as const,
        restoreAuthorized: false as const,
        cutoverAuthorized: false as const,
        dispatchPermitted: false as const,
        replayPermitted: false as const,
        rollbackHighWatermarkVerified: false as const,
        legacyWriterExclusionVerified: false as const,
      })
    } finally {
      if (locked) {
        try { holder.exec("ROLLBACK") } catch {}
      }
      holder.close()
      if (stagingDir) {
        await rm(stagingDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 })
      }
    }
  })
}
