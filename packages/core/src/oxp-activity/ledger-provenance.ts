/**
 * OFFLINE-ONLY provenance boundary for an eventual P5/P6 cutover coordinator.
 *
 * The ledger's pinned manifest digest is an identity, not an authorization.
 * This module binds that identity to a separately supplied, trusted Ed25519
 * public key; it also verifies the exact bytes of a frozen external backup
 * artifact. The operator's key, binary fingerprint, and expected generation
 * MUST come from independent trusted policy, never from the signed claims.
 *
 * Two signatures deliberately break the copy/manifest digest cycle:
 *   1. Signed preparation manifest -> stable pinned manifestDigest.
 *   2. Signed post-copy attestation -> receiptDigest for that manifest.
 *
 * Neither step creates/backs up/copies/migrates/activates any SQLite store,
 * proves the backup was created consistently, proves old binaries are excluded,
 * or allows dispatch. The P5 row-by-row verifyPrepared gate remains mandatory.
 */
export * as OxpLedgerProvenance from "./ledger-provenance"

import { createHash, verify as cryptoVerify, type KeyObject } from "node:crypto"
import { lstat, open, realpath, stat } from "node:fs/promises"
import { OxpLedger } from "./ledger"
import { OxpLedgerGeneration } from "./ledger-generation"
import type { PreparedCopyReceipt } from "./ledger-offline-copy"
import { canonicalJson } from "./history-envelope"

const PREPARATION_DOMAIN = "openfork:oxp-ledger-preparation-manifest:v1\0"
const RECEIPT_DOMAIN = "openfork:oxp-ledger-copy-attestation:v1\0"
const DIGEST = /^[0-9a-f]{64}$/
const NONCE = /^[0-9a-f]{32,128}$/
// A caller may not manufacture a "verified" proof object by matching its
// shape. On restart a coordinator must revalidate the signed source documents.
const authenticatedPreparations = new WeakSet<object>()

export class ProvenanceRejected extends Error {
  readonly _tag = "OXP_LEDGER_PROVENANCE_REJECTED"
  constructor(readonly reason: string) {
    super("OXP ledger offline provenance refused: " + reason)
    this.name = "ProvenanceRejected"
  }
}

export interface PreparationClaims {
  readonly version: 1
  readonly purpose: "oxp-ledger-offline-preparation"
  readonly generation: number
  readonly sourcePathDigest: string
  readonly backupSHA256: string
  readonly backupBytes: number
  readonly approvedExecutableSHA256: string
  readonly issuedAt: number
  readonly expiresAt: number
  readonly nonce: string
}
export interface CopyClaims {
  readonly version: 1
  readonly purpose: "oxp-ledger-postcopy-attestation"
  readonly generation: number
  readonly sourcePathDigest: string
  readonly manifestDigest: string
  readonly receiptVersion: 2
  readonly receiptDigest: string
  readonly issuedAt: number
  readonly expiresAt: number
  readonly nonce: string
}
export interface Signed<T> {
  readonly claims: T
  /** Canonical standard Base64 of a 64-byte Ed25519 signature. */
  readonly signature: string
}
export interface TrustPolicy {
  /** From trusted operator policy, not copied from the manifest. */
  readonly trustedPublicKey: KeyObject
  /** The actual source's realpath, not the untrusted manifest's suggestion. */
  readonly canonicalMainFilename: string
  /** Independently pinned expected generation, not inferred from the ledger. */
  readonly expectedGeneration: number
  /** Independently measured and trusted packaged executable digest. */
  readonly approvedExecutableSHA256: string
  /** Trusted clock; injectable for disposable tests. */
  readonly now?: number
}
export interface VerifiedPreparation {
  readonly status: "authenticated-preparation"
  readonly cutoverAuthorized: false
  readonly expected: OxpLedgerGeneration.Expected
  readonly backupSHA256: string
  readonly backupBytes: number
  readonly issuedAt: number
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function strictClaims<T>(raw: unknown, names: readonly string[]): T {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.getOwnPropertySymbols(raw).length) {
      throw new Error("not a plain JSON claim")
    }
    const snapshot = JSON.parse(canonicalJson(raw)) as Record<string, unknown>
    if (
      Object.keys(snapshot).sort().join("\0") !== [...names].sort().join("\0") ||
      Object.getOwnPropertyNames(raw).length !== names.length
    ) {
      throw new Error("missing or unreviewed fields")
    }
    return snapshot as T
  } catch {
    throw new ProvenanceRejected("malformed or unreviewed signed claims")
  }
}

function lifetime(issuedAt: unknown, expiresAt: unknown, now: number) {
  if (
    !positive(issuedAt) ||
    !positive(expiresAt) ||
    !positive(now) ||
    expiresAt <= issuedAt ||
    now < issuedAt ||
    now > expiresAt
  ) {
    throw new ProvenanceRejected("signed provenance outside trusted time window")
  }
}

function signatureDigest<T>(domain: string, claims: T, signature: string, key: KeyObject) {
  if (key?.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    throw new ProvenanceRejected("independently pinned Ed25519 public key required")
  }
  if (typeof signature !== "string") throw new ProvenanceRejected("missing Ed25519 signature")
  const bytes = Buffer.from(signature, "base64")
  if (bytes.length !== 64 || bytes.toString("base64") !== signature) {
    throw new ProvenanceRejected("noncanonical Ed25519 signature")
  }
  const message = Buffer.from(domain + canonicalJson(claims), "utf8")
  if (!cryptoVerify(null, message, key, bytes)) {
    throw new ProvenanceRejected("provenance signature not authenticated by trusted signer")
  }
  // Bind signer identity to the durable digest as well as the signed claims.
  // Two independently trusted keys must not yield the same manifest identity
  // when signing identical statements.
  const signerSPKI = key.export({ type: "spki", format: "der" })
  return createHash("sha256")
    .update("openfork:oxp-ledger-signed-provenance-identity:v1\0")
    .update(message)
    .update(signerSPKI)
    .digest("hex")
}

function verifyPolicy(policy: TrustPolicy) {
  if (
    !positive(policy.expectedGeneration) ||
    !DIGEST.test(policy.approvedExecutableSHA256) ||
    !positive(policy.now ?? Date.now()) ||
    !policy.canonicalMainFilename
  ) throw new ProvenanceRejected("missing independently trusted migration policy")
}

async function sha256FrozenFile(path: string) {
  const fd = await open(path, "r")
  try {
    // Hash the frozen file with EXACT 64-bit NTFS identity on both sides.
    // Number-valued stat.ino can alias two unrelated files on Windows.
    const before = await fd.stat({ bigint: true })
    if (!before.isFile() || before.size <= 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ProvenanceRejected("backup artifact is not a nonempty regular file")
    }
    const hash = createHash("sha256")
    for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk)
    const after = await fd.stat({ bigint: true })
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) throw new ProvenanceRejected("backup artifact changed during verification")
    return { bytes: Number(after.size), digest: hash.digest("hex") }
  } finally {
    await fd.close()
  }
}

const preparationFields = [
  "version", "purpose", "generation", "sourcePathDigest",
  "backupSHA256", "backupBytes", "approvedExecutableSHA256",
  "issuedAt", "expiresAt", "nonce",
] as const

/**
 * Bind a PREPARED ledger's external manifest digest to a trusted signer,
 * installed-binary identity and immutable backup artifact. No DB writes.
 * Hash equality proves artifact-byte identity only; a separate trusted backup
 * procedure must establish SQLite consistency/WAL coverage and restorability.
 */
export async function verifyPreparation(
  signed: Signed<PreparationClaims>,
  policy: TrustPolicy,
  backupPath: string,
): Promise<VerifiedPreparation> {
  verifyPolicy(policy)
  const claims = strictClaims<PreparationClaims>(signed?.claims, preparationFields)
  if (
    claims.version !== 1 ||
    claims.purpose !== "oxp-ledger-offline-preparation" ||
    !positive(claims.generation) ||
    !positive(claims.backupBytes) ||
    !DIGEST.test(claims.sourcePathDigest) ||
    !DIGEST.test(claims.backupSHA256) ||
    !DIGEST.test(claims.approvedExecutableSHA256) ||
    !NONCE.test(claims.nonce)
  ) throw new ProvenanceRejected("invalid pinned preparation claim values")
  lifetime(claims.issuedAt, claims.expiresAt, policy.now ?? Date.now())
  if (
    claims.generation !== policy.expectedGeneration ||
    claims.approvedExecutableSHA256 !== policy.approvedExecutableSHA256
  ) throw new ProvenanceRejected("preparation does not match trusted release/generation policy")
  const canonical = await realpath(policy.canonicalMainFilename)
  if (canonical !== policy.canonicalMainFilename) {
    throw new ProvenanceRejected("trusted source filename is not canonical")
  }
  if (claims.sourcePathDigest !== OxpLedgerGeneration.sourceDigest(canonical)) {
    throw new ProvenanceRejected("signed source identity differs from actual canonical source")
  }
  // Check signature before inspecting a potentially large untrusted backup.
  const manifestDigest = signatureDigest(PREPARATION_DOMAIN, claims, signed.signature, policy.trustedPublicKey)
  // On NTFS, file IDs can exceed Number.MAX_SAFE_INTEGER. Numeric stat.ino
  // can round distinct inodes to the same value and falsely reject a valid
  // backup (or confuse an alias check). Preserve exact 64-bit identity.
  const sourceInfo = await stat(canonical, { bigint: true })
  if (!sourceInfo.isFile()) throw new ProvenanceRejected("source database is not a regular file")
  const linkInfo = await lstat(backupPath)
  if (linkInfo.isSymbolicLink()) throw new ProvenanceRejected("backup path is a symlink")
  const backupCanonical = await realpath(backupPath)
  if (backupCanonical === canonical || backupCanonical === OxpLedger.filename(canonical)) {
    throw new ProvenanceRejected("backup aliases a live database path")
  }
  const backupInfo = await stat(backupCanonical, { bigint: true })
  if (backupInfo.dev === sourceInfo.dev && backupInfo.ino === sourceInfo.ino) {
    throw new ProvenanceRejected("backup aliases the native database inode")
  }
  const targetInfo = await stat(OxpLedger.filename(canonical), { bigint: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  })
  if (targetInfo && backupInfo.dev === targetInfo.dev && backupInfo.ino === targetInfo.ino) {
    throw new ProvenanceRejected("backup aliases the prepared ledger inode")
  }
  const artifact = await sha256FrozenFile(backupCanonical)
  if (artifact.digest !== claims.backupSHA256 || artifact.bytes !== claims.backupBytes) {
    throw new ProvenanceRejected("backup artifact differs from signed immutable bytes")
  }
  const verified = Object.freeze({
    status: "authenticated-preparation" as const,
    cutoverAuthorized: false as const,
    expected: Object.freeze({
      canonicalMainFilename: canonical,
      generation: claims.generation,
      manifestDigest,
    }),
    backupSHA256: artifact.digest,
    backupBytes: artifact.bytes,
    issuedAt: claims.issuedAt,
  })
  authenticatedPreparations.add(verified)
  return verified
}

const copyFields = [
  "version", "purpose", "generation", "sourcePathDigest", "manifestDigest",
  "receiptVersion", "receiptDigest", "issuedAt", "expiresAt", "nonce",
] as const

/**
 * Independent signature over the result of copyPrepared. This binds the
 * receipt to the signed preparation without circular digests, but does NOT
 * itself validate rows: verifyPrepared(expected, receipt) must run afterward.
 * The caller's trusted key is not obtained from the attestation document.
 */
export function verifyCopyAttestation(
  signed: Signed<CopyClaims>,
  receipt: PreparedCopyReceipt,
  preparation: VerifiedPreparation,
  key: KeyObject,
  now: number = Date.now(),
) {
  if (!preparation || !authenticatedPreparations.has(preparation)) {
    throw new ProvenanceRejected("preparation was not independently authenticated in this process")
  }
  const claims = strictClaims<CopyClaims>(signed?.claims, copyFields)
  if (
    claims.version !== 1 ||
    claims.purpose !== "oxp-ledger-postcopy-attestation" ||
    !positive(claims.generation) ||
    claims.receiptVersion !== 2 ||
    !DIGEST.test(claims.sourcePathDigest) ||
    !DIGEST.test(claims.manifestDigest) ||
    !DIGEST.test(claims.receiptDigest) ||
    !NONCE.test(claims.nonce)
  ) throw new ProvenanceRejected("invalid post-copy attestation claims")
  lifetime(claims.issuedAt, claims.expiresAt, now)
  if (
    claims.issuedAt < preparation.issuedAt ||
    preparation.status !== "authenticated-preparation" ||
    preparation.cutoverAuthorized !== false ||
    claims.generation !== preparation.expected.generation ||
    claims.sourcePathDigest !== OxpLedgerGeneration.sourceDigest(preparation.expected.canonicalMainFilename) ||
    claims.manifestDigest !== preparation.expected.manifestDigest ||
    !receipt ||
    receipt.status !== "copied-prepared" ||
    receipt.cutoverAuthorized !== false ||
    receipt.receiptVersion !== 2 ||
    receipt.generation !== claims.generation ||
    receipt.sourcePathDigest !== claims.sourcePathDigest ||
    receipt.manifestDigest !== claims.manifestDigest ||
    receipt.receiptDigest !== claims.receiptDigest
  ) throw new ProvenanceRejected("copy attestation, receipt and trusted preparation do not agree")
  const attestationDigest = signatureDigest(RECEIPT_DOMAIN, claims, signed.signature, key)
  return Object.freeze({
    status: "authenticated-postcopy-receipt" as const,
    cutoverAuthorized: false as const,
    attestationDigest,
    receiptDigest: receipt.receiptDigest,
    manifestDigest: preparation.expected.manifestDigest,
    generation: preparation.expected.generation,
  })
}
