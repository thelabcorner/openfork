import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { copyFile, link, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalJson } from "@opencode-ai/core/oxp-activity/history-envelope"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerOfflineCopy } from "@opencode-ai/core/oxp-activity/ledger-offline-copy"
import { OxpLedgerMigrationPlan } from "@opencode-ai/core/oxp-activity/ledger-migration-plan"
import { phaseEventID } from "@opencode-ai/core/oxp-activity/history-event-id"
import {
  OxpLedgerProvenance,
  type PreparationClaims,
  type CopyClaims,
  type Signed,
} from "@opencode-ai/core/oxp-activity/ledger-provenance"
import type { PreparedCopyReceipt } from "@opencode-ai/core/oxp-activity/ledger-offline-copy"

const PREPARATION_DOMAIN = "openfork:oxp-ledger-preparation-manifest:v1\0"
const COPY_DOMAIN = "openfork:oxp-ledger-copy-attestation:v1\0"

function signed<T>(claims: T, key: KeyObject, domain: string): Signed<T> {
  return {
    claims,
    signature: sign(null, Buffer.from(domain + canonicalJson(claims)), key).toString("base64"),
  }
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-signed-p5-provenance-"))
  const main = join(dir, "native.sqlite")
  const backup = join(dir, "frozen-backup.sqlite")
  const native = new Sqlite(main, { create: true })
  native.exec("CREATE TABLE native_session_only(id TEXT PRIMARY KEY, data TEXT)")
  native.exec("INSERT INTO native_session_only VALUES('one','original')")
  native.close()
  await copyFile(main, backup)
  const canonical = main
  // Temp canonical realpath must be independently resolved for the trusted policy.
  const canonicalMainFilename = await realpath(canonical)
  const bytes = await readFile(backup)
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const approvedExecutableSHA256 = "bb".repeat(32)
  const claims: PreparationClaims = {
    version: 1,
    purpose: "oxp-ledger-offline-preparation",
    generation: 23,
    sourcePathDigest: OxpLedgerGeneration.sourceDigest(canonicalMainFilename),
    backupSHA256: createHash("sha256").update(bytes).digest("hex"),
    backupBytes: bytes.byteLength,
    approvedExecutableSHA256,
    issuedAt: 1000,
    expiresAt: 3000,
    nonce: "cc".repeat(16),
  }
  const policy = {
    trustedPublicKey: publicKey,
    canonicalMainFilename,
    expectedGeneration: 23,
    approvedExecutableSHA256,
    now: 2000,
  }
  return {
    dir, main, backup, claims, policy, privateKey, publicKey,
    signed: signed(claims, privateKey, PREPARATION_DOMAIN),
    cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }),
  }
}

async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try { await run(f) } finally { await f.cleanup() }
}

function exampleReceipt(
  preparation: Awaited<ReturnType<typeof OxpLedgerProvenance.verifyPreparation>>,
): PreparedCopyReceipt {
  // Authentication contract fixture ONLY. The real offline-copy proof is
  // tested separately; this fixture MUST NOT be used to activate a generation.
  return {
    status: "copied-prepared",
    receiptVersion: 2,
    cutoverAuthorized: false,
    generation: preparation.expected.generation,
    sourcePathDigest: OxpLedgerGeneration.sourceDigest(preparation.expected.canonicalMainFilename),
    manifestDigest: preparation.expected.manifestDigest,
    receiptDigest: "dd".repeat(32),
    totalRows: 0,
    referencedPayloads: 0,
    historicalPhaseProof: {
      admitted: 0,
      settled: 0,
      progress: 0,
      historicalRandomPhases: 0,
    },
    tables: [],
  } as PreparedCopyReceipt
}

function copyClaims(
  preparation: Awaited<ReturnType<typeof OxpLedgerProvenance.verifyPreparation>>,
  receipt: PreparedCopyReceipt,
): CopyClaims {
  return {
    version: 1,
    purpose: "oxp-ledger-postcopy-attestation",
    generation: preparation.expected.generation,
    sourcePathDigest: OxpLedgerGeneration.sourceDigest(preparation.expected.canonicalMainFilename),
    manifestDigest: preparation.expected.manifestDigest,
    receiptVersion: 2,
    receiptDigest: receipt.receiptDigest,
    issuedAt: 1500,
    expiresAt: 2800,
    nonce: "ee".repeat(16),
  }
}

describe("offline-only signed OXP migration provenance (never authorizes live cutover)", () => {
  test("trusted Ed25519 signer and exact backup bytes derive the pinned P5 manifest digest", async () =>
    withFixture(async (f) => {
      const verified = await OxpLedgerProvenance.verifyPreparation(f.signed, f.policy, f.backup)
      expect(verified).toMatchObject({
        status: "authenticated-preparation",
        cutoverAuthorized: false,
        backupBytes: f.claims.backupBytes,
        expected: {
          canonicalMainFilename: f.policy.canonicalMainFilename,
          generation: f.policy.expectedGeneration,
        },
      })
      expect(verified.expected.manifestDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(verified.expected.manifestDigest).not.toBe(f.claims.backupSHA256)
      const source = new Sqlite(f.main, { readonly: true })
      try {
        expect(source.query<{ data: string }, []>("SELECT data FROM native_session_only").get()?.data).toBe("original")
      } finally {
        source.close()
      }
      // The durable identity includes the authorized signing key's SPKI,
      // not just a digest of otherwise identical untrusted claim text.
      const other = generateKeyPairSync("ed25519")
      const resign = await OxpLedgerProvenance.verifyPreparation(
        signed(f.claims, other.privateKey, PREPARATION_DOMAIN),
        { ...f.policy, trustedPublicKey: other.publicKey },
        f.backup,
      )
      expect(resign.expected.manifestDigest).not.toBe(verified.expected.manifestDigest)
    }))

  test("untrusted key, forged signature, tampered claims and unexpected signed fields fail closed", async () =>
    withFixture(async (f) => {
      const otherKey = generateKeyPairSync("ed25519").publicKey
      await expect(
        OxpLedgerProvenance.verifyPreparation(f.signed, { ...f.policy, trustedPublicKey: otherKey }, f.backup),
      ).rejects.toThrow("signature not authenticated")
      await expect(
        OxpLedgerProvenance.verifyPreparation({ ...f.signed, signature: "AA==" }, f.policy, f.backup),
      ).rejects.toThrow("noncanonical Ed25519 signature")
      await expect(
        OxpLedgerProvenance.verifyPreparation({
          ...f.signed,
          claims: { ...f.claims, generation: 24 },
        }, f.policy, f.backup),
      ).rejects.toThrow()
      await expect(
        OxpLedgerProvenance.verifyPreparation({
          ...f.signed,
          claims: { ...f.claims, unreviewed: true } as PreparationClaims,
        }, f.policy, f.backup),
      ).rejects.toThrow("malformed or unreviewed signed claims")
    }))

  test("backup mutation and original-database hardlink are not accepted as provenance", async () =>
    withFixture(async (f) => {
      await writeFile(f.backup, "modified backup bytes")
      await expect(OxpLedgerProvenance.verifyPreparation(f.signed, f.policy, f.backup)).rejects.toThrow(
        "backup artifact differs",
      )
      const alias = join(f.dir, "native-hardlink.sqlite")
      await link(f.main, alias)
      await expect(OxpLedgerProvenance.verifyPreparation(f.signed, f.policy, alias)).rejects.toThrow(
        "backup aliases the native database inode",
      )
    }))

  test("operator-pinned release, source, generation and time boundaries do not come from claims", async () =>
    withFixture(async (f) => {
      await expect(
        OxpLedgerProvenance.verifyPreparation(f.signed, { ...f.policy, expectedGeneration: 24 }, f.backup),
      ).rejects.toThrow("trusted release/generation")
      await expect(
        OxpLedgerProvenance.verifyPreparation(f.signed, {
          ...f.policy, approvedExecutableSHA256: "99".repeat(32),
        }, f.backup),
      ).rejects.toThrow("trusted release/generation")
      await expect(
        OxpLedgerProvenance.verifyPreparation(f.signed, { ...f.policy, now: 4000 }, f.backup),
      ).rejects.toThrow("outside trusted time window")
      await expect(
        OxpLedgerProvenance.verifyPreparation(f.signed, { ...f.policy, now: 999 }, f.backup),
      ).rejects.toThrow("outside trusted time window")
      await expect(
        OxpLedgerProvenance.verifyPreparation(f.signed, {
          ...f.policy, canonicalMainFilename: await realpath(f.backup),
        }, f.backup),
      ).rejects.toThrow("signed source identity")
    }))

  test("a second independently signed post-copy receipt binds to the signed preparation", async () =>
    withFixture(async (f) => {
      const preparation = await OxpLedgerProvenance.verifyPreparation(f.signed, f.policy, f.backup)
      const receipt = exampleReceipt(preparation)
      const certificate = signed(copyClaims(preparation, receipt), f.privateKey, COPY_DOMAIN)
      const checked = OxpLedgerProvenance.verifyCopyAttestation(
        certificate, receipt, preparation, f.publicKey, 2000,
      )
      expect(checked).toMatchObject({
        status: "authenticated-postcopy-receipt",
        cutoverAuthorized: false,
        receiptDigest: receipt.receiptDigest,
        manifestDigest: preparation.expected.manifestDigest,
      })
      expect(checked.attestationDigest).toMatch(/^[a-f0-9]{64}$/)
    }))

  test("copy attestation cannot be replayed across receipt, generation, signing key or time", async () =>
    withFixture(async (f) => {
      const preparation = await OxpLedgerProvenance.verifyPreparation(f.signed, f.policy, f.backup)
      const receipt = exampleReceipt(preparation)
      const certificate = signed(copyClaims(preparation, receipt), f.privateKey, COPY_DOMAIN)
      expect(() =>
        OxpLedgerProvenance.verifyCopyAttestation(
          certificate, { ...receipt, receiptDigest: "ff".repeat(32) }, preparation, f.publicKey, 2000,
        ),
      ).toThrow("do not agree")
      expect(() =>
        OxpLedgerProvenance.verifyCopyAttestation(
          certificate, receipt, { ...preparation, expected: { ...preparation.expected, generation: 24 } }, f.publicKey, 2000,
        ),
      ).toThrow("preparation was not independently authenticated")
      expect(() =>
        OxpLedgerProvenance.verifyCopyAttestation(
          certificate, receipt, preparation, generateKeyPairSync("ed25519").publicKey, 2000,
        ),
      ).toThrow("signature not authenticated")
      expect(() =>
        OxpLedgerProvenance.verifyCopyAttestation(certificate, receipt, preparation, f.publicKey, 2900),
      ).toThrow("outside trusted time window")
      expect(() =>
        OxpLedgerProvenance.verifyCopyAttestation(
          { ...certificate, claims: { ...certificate.claims, receiptDigest: "ff".repeat(32) } },
          receipt, preparation, f.publicKey, 2000,
        ),
      ).toThrow("do not agree")
    }))

  test("a signed manifest feeds the REAL disposable P5 copier, proof recheck and signed postcopy receipt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-signed-p5-end-to-end-"))
    try {
      const main = join(dir, "native.sqlite")
      const backup = join(dir, "offline-backup.sqlite")
      const ledger = OxpLedger.filename(main)
      const source = new Sqlite(main, { create: true })
      source.exec("PRAGMA journal_mode=WAL")
      for (const item of OxpLedgerSchema.reviewedSnapshot().statements) source.exec(item.sql)
      source.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
      source.exec("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES('oxpa_signed',1000,1000)")
      source.exec(
        "INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,status,time_started,time_completed) VALUES('oxpi_signed','oxpa_signed','legacy-host','augmentation','read','success',1000,1001)",
      )
      source.exec("INSERT INTO event_sequence(aggregate_id,seq) VALUES('oxpa_signed',1)")
      source.query("INSERT INTO event(id,aggregate_id,seq,type,data) VALUES(?,'oxpa_signed',1,?,?)").run(
        String(phaseEventID("oxpi_signed" as never, "admitted")),
        OxpLedgerMigrationPlan.PHASE_TYPES.admitted[0]!,
        JSON.stringify({
          activityID: "oxpa_signed",
          invocationID: "oxpi_signed",
          hostRunID: "legacy-host",
          plane: "augmentation",
          tool: "read",
          startedAt: 1000,
          request: { action: "read" },
        }),
      )
      source.exec("INSERT INTO oxp_history_payload(invocation_id,activity_id,admitted_seq) VALUES('oxpi_signed','oxpa_signed',1)")
      source.close()
      // All tests are disposable; the offline backup's consistency is not
      // inferred from the cryptographic hash. Here all SQLite handles are
      // closed, so a byte-for-byte copy is a valid test snapshot.
      await copyFile(main, backup)
      const canonicalMainFilename = await realpath(main)
      const bytes = await readFile(backup)
      const { privateKey, publicKey } = generateKeyPairSync("ed25519")
      const approvedExecutableSHA256 = "76".repeat(32)
      const claims: PreparationClaims = {
        version: 1,
        purpose: "oxp-ledger-offline-preparation",
        generation: 34,
        sourcePathDigest: OxpLedgerGeneration.sourceDigest(canonicalMainFilename),
        backupSHA256: createHash("sha256").update(bytes).digest("hex"),
        backupBytes: bytes.byteLength,
        approvedExecutableSHA256,
        issuedAt: 1000,
        expiresAt: 3000,
        nonce: "ab".repeat(16),
      }
      const preparation = await OxpLedgerProvenance.verifyPreparation(
        signed(claims, privateKey, PREPARATION_DOMAIN),
        { trustedPublicKey: publicKey, canonicalMainFilename, expectedGeneration: 34, approvedExecutableSHA256, now: 2000 },
        backup,
      )
      const target = new Sqlite(ledger, { create: true })
      target.exec("PRAGMA journal_mode=WAL")
      for (const item of OxpLedgerSchema.reviewedSnapshot().statements) target.exec(item.sql)
      for (const item of OxpLedgerDispatch.REVIEWED_DDL) target.exec(item.sql)
      target.exec(OxpLedgerGeneration.MIGRATION_DDL)
      target.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
      target.query(
        "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at) VALUES(1,1,34,?,?,'prepared',1000)",
      ).run(
        OxpLedgerGeneration.sourceDigest(preparation.expected.canonicalMainFilename),
        preparation.expected.manifestDigest,
      )
      target.close()

      const receipt = await OxpLedgerOfflineCopy.copyPrepared(preparation.expected)
      const revalidated = await OxpLedgerOfflineCopy.verifyPrepared(preparation.expected, receipt)
      expect(revalidated).toMatchObject({
        status: "verified-prepared", cutoverAuthorized: false, receiptDigest: receipt.receiptDigest,
      })
      const attested = OxpLedgerProvenance.verifyCopyAttestation(
        signed(copyClaims(preparation, receipt), privateKey, COPY_DOMAIN),
        receipt, preparation, publicKey, 2000,
      )
      expect(attested).toMatchObject({
        status: "authenticated-postcopy-receipt",
        cutoverAuthorized: false,
        manifestDigest: preparation.expected.manifestDigest,
      })
      const final = new Sqlite(ledger, { readonly: true })
      try {
        expect(final.query<{ state: string }, []>("SELECT state FROM oxp_ledger_generation").get()?.state)
          .toBe("prepared")
        expect(final.query<{ count: number }, []>("SELECT count(*) AS count FROM oxp_invocation").get()?.count)
          .toBe(1)
      } finally {
        final.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 30_000)
})
