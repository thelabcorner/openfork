/**
 * P9 offline-only, independently signed ORIGINAL private-ledger restoration
 * proof. Unlike comparison to the currently live OXP WAL, this can verify a
 * sealed image when that WAL is unavailable, without pretending that a stale
 * but authentic backup preserves executions after its creation.
 *
 * No backup creation, signer, credential lookup, automatic file substitution,
 * generation transition, permission grant, external dispatch or installation.
 * Claims and trusted Ed25519 policy come from independent operator authority,
 * not an image/header, current host config or OXP tool response.
 */
export * as OxpLedgerPrivateBackupProof from "./ledger-private-backup-proof"

import { createHash, verify as verifySignature, type KeyObject } from "node:crypto"
import { Database as Sqlite } from "bun:sqlite"
import { copyFile, lstat, mkdtemp, open, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalJson } from "./history-envelope"
import { OxpLedger } from "./ledger"
import { OxpLedgerBackupProof } from "./ledger-backup-proof"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerRollbackFence } from "./ledger-rollback-fence"

const DOMAIN = "openfork:oxp-private-ledger-backup-attestation:v1\0"
const SHA = /^[a-f0-9]{64}$/
const NONCE = /^[a-f0-9]{32,128}$/
const FIELDS = [
  "version", "purpose", "generation", "sourcePathDigest", "manifestDigest",
  "backupSHA256", "backupBytes", "snapshotDigest", "tables", "rows",
  "approvedExecutableSHA256", "issuedAt", "expiresAt", "nonce",
] as const

export class PrivateBackupRejected extends Error {
  readonly _tag = "OXP_LEDGER_PRIVATE_BACKUP_REJECTED"
  constructor(readonly reason: string) {
    super("OXP private-ledger backup refused: " + reason)
    this.name = "PrivateBackupRejected"
  }
}
export interface Claims {
  readonly version: 1
  readonly purpose: "oxp-private-ledger-restorable-backup"
  readonly generation: number
  readonly sourcePathDigest: string
  readonly manifestDigest: string
  readonly backupSHA256: string
  readonly backupBytes: number
  readonly snapshotDigest: string
  readonly tables: number
  readonly rows: number
  readonly approvedExecutableSHA256: string
  readonly issuedAt: number
  readonly expiresAt: number
  readonly nonce: string
}
export interface Signed {
  readonly claims: Claims
  readonly signature: string
}
export interface TrustPolicy {
  readonly trustedPublicKey: KeyObject
  readonly canonicalMainFilename: string
  readonly expectedGeneration: number
  readonly expectedManifestDigest: string
  readonly approvedExecutableSHA256: string
  readonly now?: number
}
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0

function authenticate(signed: Signed, policy: TrustPolicy) {
  const now = policy?.now ?? Date.now()
  if (!policy || !positive(now) || !positive(policy.expectedGeneration) ||
    !SHA.test(policy.expectedManifestDigest) || !SHA.test(policy.approvedExecutableSHA256) ||
    policy.trustedPublicKey?.type !== "public" ||
    policy.trustedPublicKey.asymmetricKeyType !== "ed25519" ||
    typeof policy.canonicalMainFilename !== "string" || !policy.canonicalMainFilename) {
    throw new PrivateBackupRejected("independent trusted signer/source/generation/release policy required")
  }
  let claims: Claims
  try {
    if (!signed || !signed.claims || Object.getOwnPropertySymbols(signed.claims).length ||
      Object.getOwnPropertyNames(signed.claims).length !== FIELDS.length) {
      throw new Error("missing signed fields")
    }
    const content = JSON.parse(canonicalJson(signed.claims)) as Record<string, unknown>
    if (Object.keys(content).sort().join("\0") !== [...FIELDS].sort().join("\0")) {
      throw new Error("unreviewed signed fields")
    }
    claims = content as unknown as Claims
  } catch {
    throw new PrivateBackupRejected("malformed signed backup claims or additional fields")
  }
  if (
    claims.version !== 1 ||
    claims.purpose !== "oxp-private-ledger-restorable-backup" ||
    !positive(claims.generation) ||
    !positive(claims.backupBytes) ||
    !positive(claims.tables) ||
    !Number.isSafeInteger(claims.rows) || claims.rows < 0 ||
    !positive(claims.issuedAt) || !positive(claims.expiresAt) ||
    claims.expiresAt <= claims.issuedAt || now < claims.issuedAt || now > claims.expiresAt ||
    !SHA.test(claims.sourcePathDigest) ||
    !SHA.test(claims.manifestDigest) ||
    !SHA.test(claims.backupSHA256) ||
    !SHA.test(claims.snapshotDigest) ||
    !SHA.test(claims.approvedExecutableSHA256) ||
    !NONCE.test(claims.nonce) ||
    claims.generation !== policy.expectedGeneration ||
    claims.manifestDigest !== policy.expectedManifestDigest ||
    claims.approvedExecutableSHA256 !== policy.approvedExecutableSHA256 ||
    claims.sourcePathDigest !== OxpLedgerGeneration.sourceDigest(policy.canonicalMainFilename)
  ) throw new PrivateBackupRejected("backup claims disagree with separately trusted policy or time")
  if (typeof signed.signature !== "string") {
    throw new PrivateBackupRejected("Ed25519 backup attestation signature missing")
  }
  const signature = Buffer.from(signed.signature, "base64")
  if (signature.length !== 64 || signature.toString("base64") !== signed.signature ||
    !verifySignature(null, Buffer.from(DOMAIN + canonicalJson(claims)), policy.trustedPublicKey, signature)) {
    throw new PrivateBackupRejected("backup attestation was not signed by trusted Ed25519 key")
  }
  return claims
}

async function rejectSidecars(path: string) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      await lstat(path + suffix)
      throw new PrivateBackupRejected("signed private-ledger backup depends on a SQLite sidecar")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
}
function identity(s: { dev: bigint; ino: bigint; size: bigint; mtimeMs: bigint; ctimeMs: bigint }) {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":")
}
async function hashFile(path: string) {
  const fd = await open(path, "r")
  try {
    const before = await fd.stat({ bigint: true })
    if (!before.isFile() || before.size <= 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PrivateBackupRejected("signed backup is not a nonempty regular SQLite file")
    }
    const sha = createHash("sha256")
    for await (const chunk of fd.createReadStream({ autoClose: false })) sha.update(chunk)
    const after = await fd.stat({ bigint: true })
    if (identity(before) !== identity(after)) {
      throw new PrivateBackupRejected("signed backup changed during read")
    }
    return { bytes: Number(after.size), digest: sha.digest("hex") }
  } finally { await fd.close() }
}

/**
 * Authentication is checked BEFORE opening any untrusted SQLite pages.
 * Candidate must be an already complete standalone snapshot, never the live
 * private/native database or an alias. SQL only runs on the temporary restore.
 *
 * Even a perfect result grants NO ROLLBACK. A trusted backup from yesterday
 * cannot prove that a tool was not executed or a privacy deletion occurred
 * since its snapshot. A separately fenced live replay-high-watermark proof
 * and approved rollback protocol are still mandatory.
 */
export async function verifyRestorableSignedImage(
  signed: Signed,
  policy: TrustPolicy,
  backupPath: string,
) {
  const claims = authenticate(signed, policy)
  if (await realpath(policy.canonicalMainFilename) !== policy.canonicalMainFilename) {
    throw new PrivateBackupRejected("trusted native source pathname is not canonical")
  }
  const linked = await lstat(backupPath)
  if (!linked.isFile() || linked.isSymbolicLink()) {
    throw new PrivateBackupRejected("backup is not a standalone regular file")
  }
  const backup = await realpath(backupPath)
  const native = policy.canonicalMainFilename
  const current = OxpLedger.filename(native)
  if (backup === current || backup === native) {
    throw new PrivateBackupRejected("signed backup path aliases live database")
  }
  const backupStat = await stat(backup, { bigint: true })
  const nativeStat = await stat(native, { bigint: true })
  if (backupStat.dev === nativeStat.dev && backupStat.ino === nativeStat.ino) {
    throw new PrivateBackupRejected("signed backup aliases native Session database")
  }
  const ledgerStat = await stat(current, { bigint: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  })
  if (ledgerStat && backupStat.dev === ledgerStat.dev && backupStat.ino === ledgerStat.ino) {
    throw new PrivateBackupRejected("signed backup aliases current private ledger")
  }
  await rejectSidecars(backup)
  const before = identity(backupStat)
  const originalBytes = await hashFile(backup)
  if (originalBytes.digest !== claims.backupSHA256 || originalBytes.bytes !== claims.backupBytes) {
    throw new PrivateBackupRejected("signed backup bytes and file digest mismatch")
  }
  const scratch = await mkdtemp(join(tmpdir(), "openfork-oxp-signed-private-restore-"))
  try {
    const target = join(scratch, "restored.sqlite")
    await copyFile(backup, target)
    const copy = await hashFile(target)
    if (copy.digest !== claims.backupSHA256 || copy.bytes !== claims.backupBytes) {
      throw new PrivateBackupRejected("disposable restored image differs from signed bytes")
    }
    const db = new Sqlite(target, { readonly: true, create: false })
    try {
      db.exec("PRAGMA query_only=ON")
      db.exec("BEGIN")
      OxpLedgerRollbackFence.assertLedger(db, {
        canonicalMainFilename: native,
        manifestDigest: policy.expectedManifestDigest,
        generation: policy.expectedGeneration,
      }, "signed rollback candidate")
      const content = OxpLedgerBackupProof.snapshot(db)
      if (
        content.digest !== claims.snapshotDigest ||
        content.tableCount !== claims.tables ||
        content.rowCount !== claims.rows
      ) throw new PrivateBackupRejected("signed backup typed SQLite history/content digest mismatch")
      if (identity(await stat(backup, { bigint: true })) !== before ||
        (await hashFile(backup)).digest !== claims.backupSHA256) {
        throw new PrivateBackupRejected("signed backup was replaced during independent restore")
      }
      await rejectSidecars(backup)
      return Object.freeze({
        status: "authenticated-private-ledger-restore-image" as const,
        snapshotVerified: true as const,
        cutoverAuthorized: false as const,
        restoreAuthorized: false as const,
        dispatchPermitted: false as const,
        replayPermitted: false as const,
        rollbackHighWatermarkVerified: false as const,
        legacyWriterExclusionVerified: false as const,
        generation: claims.generation,
        manifestDigest: claims.manifestDigest,
        backupSHA256: claims.backupSHA256,
        tablesChecked: content.tableCount,
        rowsChecked: content.rowCount,
      })
    } finally {
      try { db.exec("ROLLBACK") } catch {}
      db.close()
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 })
  }
}
