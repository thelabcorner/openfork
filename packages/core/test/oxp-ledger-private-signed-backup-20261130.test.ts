import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { link, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalJson } from "@opencode-ai/core/oxp-activity/history-envelope"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerBackupProof } from "@opencode-ai/core/oxp-activity/ledger-backup-proof"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerPrivateBackupProof } from "@opencode-ai/core/oxp-activity/ledger-private-backup-proof"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"

const DOMAIN = "openfork:oxp-private-ledger-backup-attestation:v1\0"
const RELEASE = "a5".repeat(32)
const DIGEST = "b6".repeat(32)
const TOKEN = "c7".repeat(32)

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-signed-private-backup-"))
  const main = join(dir, "native.db")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_session_probe(id INTEGER PRIMARY KEY)")
  native.close()
  const canonicalMainFilename = await realpath(main)
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const db = new Sqlite(ledger, { create: true })
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON")
  for (const item of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(item.sql)
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) db.exec(item.sql)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  db.query("INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,31,?,?,'active',1000,2000)")
    .run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), DIGEST)
  db.close()
  const backup = join(dir, "signed-oxp-backup.sqlite")
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const policy = {
    trustedPublicKey: publicKey,
    canonicalMainFilename,
    expectedGeneration: 31,
    expectedManifestDigest: DIGEST,
    approvedExecutableSHA256: RELEASE,
    now: 2000,
  }
  function use(fn: (db: Sqlite) => void) {
    const handle = new Sqlite(ledger, { create: false })
    try { handle.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0"); fn(handle) }
    finally { handle.close() }
  }
  function insert(id: string, claimed = false) {
    use((db) => {
      const parent = "oxpa_" + id.slice(5)
      db.query("INSERT OR IGNORE INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES(?,1000,1000)").run(parent)
      db.query("INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,status,time_started,time_completed) VALUES(?,?,'backup-host','augmentation','read',?,1000,?)")
        .run(id, parent, claimed ? "committed" : "running", claimed ? 1500 : null)
      db.query("INSERT INTO oxp_ledger_dispatch_claim(invocation_id,generation,host_run_id,request_digest,execution_digest,state,claim_token,claimed_at) VALUES(?,31,'backup-host',?,?,?,?,?)")
        .run(id, DIGEST, DIGEST, claimed ? "claimed" : "admitted", claimed ? TOKEN : null, claimed ? 1300 : null)
    })
  }
  function vacuum() { use((db) => db.query("VACUUM INTO ?").run(backup)) }
  function signClaims(claims: OxpLedgerPrivateBackupProof.Claims): OxpLedgerPrivateBackupProof.Signed {
    return {
      claims,
      signature: sign(null, Buffer.from(DOMAIN + canonicalJson(claims)), privateKey).toString("base64"),
    }
  }
  async function attest() {
    const bytes = await readFile(backup)
    const restored = new Sqlite(backup, { readonly: true })
    let report: ReturnType<typeof OxpLedgerBackupProof.snapshot>
    try { report = OxpLedgerBackupProof.snapshot(restored) } finally { restored.close() }
    const claims: OxpLedgerPrivateBackupProof.Claims = {
      version: 1, purpose: "oxp-private-ledger-restorable-backup",
      generation: 31,
      sourcePathDigest: OxpLedgerGeneration.sourceDigest(canonicalMainFilename),
      manifestDigest: DIGEST,
      backupSHA256: createHash("sha256").update(bytes).digest("hex"),
      backupBytes: bytes.length,
      snapshotDigest: report.digest,
      tables: report.tableCount, rows: report.rowCount,
      approvedExecutableSHA256: RELEASE,
      issuedAt: 1000, expiresAt: 3000, nonce: "e8".repeat(16),
    }
    return signClaims(claims)
  }
  return {
    dir, main, ledger, backup, policy, publicKey, privateKey, use, insert, vacuum, signClaims, attest,
    cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }),
  }
}
async function withFixture(use: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try { await use(f) } finally { await f.cleanup() }
}
const verify = (f: Awaited<ReturnType<typeof fixture>>, signed: OxpLedgerPrivateBackupProof.Signed) =>
  OxpLedgerPrivateBackupProof.verifyRestorableSignedImage(signed, f.policy, f.backup)

describe("P9 independently signed, FULL private SQLite ledger backup restore proof (never authorizes production rollback)", () => {
  test("authenticates the standalone image while native and private writers are both locked; all results forbid rollback/replay", async () =>
    withFixture(async (f) => {
      f.insert("oxpi_claimed_original", true)
      f.insert("oxpi_admitted_original")
      f.use((db) => db.exec("INSERT INTO oxp_ledger_retired_invocation(invocation_id) VALUES('oxpi_privacy_deleted')"))
      f.vacuum()
      const signed = await f.attest()
      const native = new Sqlite(f.main, { create: false })
      const liveLedger = new Sqlite(f.ledger, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      liveLedger.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const proof = await verify(f, signed)
        expect(proof).toMatchObject({
          status: "authenticated-private-ledger-restore-image",
          snapshotVerified: true, cutoverAuthorized: false,
          restoreAuthorized: false, dispatchPermitted: false,
          replayPermitted: false, rollbackHighWatermarkVerified: false,
          legacyWriterExclusionVerified: false,
          generation: 31, manifestDigest: DIGEST,
        })
        expect(proof.rowsChecked).toBeGreaterThan(4)
        expect(proof.tablesChecked).toBeGreaterThan(16)
        expect(JSON.stringify(proof)).not.toContain("oxpi_")
        expect(JSON.stringify(proof)).not.toContain(TOKEN)
        expect(native.inTransaction).toBe(true)
        expect(liveLedger.inTransaction).toBe(true)
      } finally {
        liveLedger.exec("ROLLBACK")
        native.exec("ROLLBACK")
        liveLedger.close()
        native.close()
      }
    }))

  test("can authenticate a sealed private backup even when the current original OXP ledger has been lost", async () =>
    withFixture(async (f) => {
      f.insert("oxpi_lost_live_ledger", true)
      f.vacuum()
      const signed = await f.attest()
      await unlink(f.ledger)
      const proof = await verify(f, signed)
      expect(proof.status).toBe("authenticated-private-ledger-restore-image")
      expect(proof.restoreAuthorized).toBe(false)
      expect(proof.rollbackHighWatermarkVerified).toBe(false)
    }))

  test("an independently authentic but STALE earlier snapshot is recognized as a valid artifact, never safe replay authority", async () =>
    withFixture(async (f) => {
      f.insert("oxpi_old_admitted")
      f.vacuum()
      const signed = await f.attest()
      f.use((db) => db.query(
        "UPDATE oxp_ledger_dispatch_claim SET state='claimed',claim_token=?,claimed_at=1400 WHERE invocation_id='oxpi_old_admitted'",
      ).run(TOKEN))
      f.insert("oxpi_new_after_backup", true)
      expect(await verify(f, signed)).toMatchObject({
        snapshotVerified: true, restoreAuthorized: false,
        rollbackHighWatermarkVerified: false, replayPermitted: false,
      })
    }))

  test("wrong signer, mutated signature, extra fields and forged domain fail before any SQLite file opens", async () =>
    withFixture(async (f) => {
      f.vacuum()
      const signed = await f.attest()
      const other = generateKeyPairSync("ed25519")
      await expect(OxpLedgerPrivateBackupProof.verifyRestorableSignedImage(signed, {
        ...f.policy, trustedPublicKey: other.publicKey,
      }, f.backup)).rejects.toThrow("trusted Ed25519")
      await expect(verify(f, { ...signed, signature: sign(null, Buffer.from("wrong-domain" + canonicalJson(signed.claims)), f.privateKey).toString("base64") }))
        .rejects.toThrow("trusted Ed25519")
      await expect(verify(f, {
        ...signed, signature: signed.signature.slice(0, -4) + "AAAA",
      })).rejects.toThrow("trusted Ed25519")
      const extra = { ...signed.claims, restoreAllowed: true } as unknown as OxpLedgerPrivateBackupProof.Claims
      await expect(verify(f, f.signClaims(extra))).rejects.toThrow("additional fields")
      // Prove signature verification happens before opening an untrusted path.
      await expect(OxpLedgerPrivateBackupProof.verifyRestorableSignedImage(
        { ...signed, signature: "wrong" }, f.policy, join(f.dir, "absent.bin"),
      )).rejects.toThrow("trusted Ed25519")
    }))

  test("wrong external generation, manifest, executable digest or trusted time refuses even a genuinely signed image", async () =>
    withFixture(async (f) => {
      f.vacuum()
      const signed = await f.attest()
      const policies = [
        { ...f.policy, expectedGeneration: 32 },
        { ...f.policy, expectedManifestDigest: "12".repeat(32) },
        { ...f.policy, approvedExecutableSHA256: "13".repeat(32) },
        { ...f.policy, now: 999 },
        { ...f.policy, now: 3001 },
      ]
      for (const policy of policies) {
        await expect(OxpLedgerPrivateBackupProof.verifyRestorableSignedImage(signed, policy, f.backup))
          .rejects.toThrow("trusted policy or time")
      }
      await expect(verify(f, f.signClaims({ ...signed.claims, issuedAt: 2000, expiresAt: 1999 })))
        .rejects.toThrow("trusted policy or time")
    }))

  test("tampering with authentic signed backup bytes refuses even when SQLite remains otherwise valid", async () =>
    withFixture(async (f) => {
      f.insert("oxpi_original", true)
      f.vacuum()
      const signed = await f.attest()
      const changed = new Sqlite(f.backup, { create: false })
      try { changed.exec("INSERT INTO oxp_ledger_retired_invocation(invocation_id) VALUES('oxpi_after_signing')") }
      finally { changed.close() }
      await expect(verify(f, signed)).rejects.toThrow("file digest mismatch")
    }))

  test("a newly signed but false claimed typed snapshot digest or row count is refused after SQLite integrity passes", async () =>
    withFixture(async (f) => {
      f.insert("oxpi_original", true)
      f.vacuum()
      const signed = await f.attest()
      for (const claims of [
        { ...signed.claims, snapshotDigest: "45".repeat(32) },
        { ...signed.claims, rows: signed.claims.rows + 1 },
      ]) {
        await expect(verify(f, f.signClaims(claims))).rejects.toThrow("typed SQLite history/content digest mismatch")
      }
    }))

  test("even a trusted signer cannot bless an image with tampered reviewed schema or old generation", async () =>
    withFixture(async (f) => {
      f.insert("oxpi_original", true)
      f.vacuum()
      let copy = new Sqlite(f.backup, { create: false })
      try { copy.exec("DROP TRIGGER oxp_ledger_reject_retired_or_duplicate_invocation") }
      finally { copy.close() }
      let signed = await f.attest()
      await expect(verify(f, signed)).rejects.toThrow("reviewed private ledger")
      await unlink(f.backup)
      f.vacuum()
      copy = new Sqlite(f.backup, { create: false })
      try { copy.exec("UPDATE oxp_ledger_generation SET generation=99") }
      finally { copy.close() }
      signed = await f.attest()
      await expect(verify(f, signed)).rejects.toThrow("ACTIVE ledger")
    }))

  test("rejects fake WAL sidecars, native or live-ledger hardlinks and duplicate-path aliases", async () =>
    withFixture(async (f) => {
      f.vacuum()
      const signed = await f.attest()
      await writeFile(f.backup + "-wal", "incomplete main file")
      await expect(verify(f, signed)).rejects.toThrow("sidecar")
      await unlink(f.backup + "-wal")
      await unlink(f.backup)
      await link(f.ledger, f.backup)
      await expect(verify(f, signed)).rejects.toThrow("aliases current private ledger")
      await unlink(f.backup)
      await link(f.main, f.backup)
      await expect(verify(f, signed)).rejects.toThrow("aliases native Session")
    }))

  test("noncanonical/unsupported signed JSON shapes reject without invoking a backup read", async () =>
    withFixture(async (f) => {
      f.vacuum()
      const signed = await f.attest()
      await expect(verify(f, f.signClaims({ ...signed.claims, nonce: "bad" }))).rejects.toThrow("trusted policy or time")
      await expect(verify(f, f.signClaims({ ...signed.claims, backupBytes: -1 }))).rejects.toThrow("trusted policy or time")
      const accessor = Object.defineProperty({ ...signed.claims }, "backupBytes", {
        enumerable: true, get() { throw new Error("should not evaluate getter") },
      }) as OxpLedgerPrivateBackupProof.Claims
      await expect(verify(f, { claims: accessor, signature: signed.signature })).rejects.toThrow("malformed signed backup claims")
      await expect(verify(f, f.signClaims({ ...signed.claims, snapshotDigest: "zz" })))
        .rejects.toThrow("trusted policy or time")
      await expect(verify(f, f.signClaims({ ...signed.claims, snapshotDigest: "0".repeat(64) })))
        .rejects.toThrow("typed SQLite history/content digest mismatch")
    }))
})
