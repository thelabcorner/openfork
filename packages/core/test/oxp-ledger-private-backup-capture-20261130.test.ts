import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { link, lstat, mkdtemp, readFile, realpath, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalJson } from "@opencode-ai/core/oxp-activity/history-envelope"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerBackupProof } from "@opencode-ai/core/oxp-activity/ledger-backup-proof"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerPrivateBackupCapture } from "@opencode-ai/core/oxp-activity/ledger-private-backup-capture"
import { OxpLedgerPrivateBackupProof } from "@opencode-ai/core/oxp-activity/ledger-private-backup-proof"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"

const RELEASE = "a5".repeat(32)
const MANIFEST = "b6".repeat(32)
const CLAIM_TOKEN = "c7".repeat(32)
const DOMAIN = "openfork:oxp-private-ledger-backup-attestation:v1\0"

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-private-capture-"))
  const main = join(dir, "native.db")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_only(id INTEGER PRIMARY KEY)")
  native.close()
  const canonicalMainFilename = await realpath(main)
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const expected = { canonicalMainFilename, generation: 53, manifestDigest: MANIFEST }
  const db = new Sqlite(ledger, { create: true })
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON")
  for (const item of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(item.sql)
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) db.exec(item.sql)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  db.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,53,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), MANIFEST)
  db.close()
  const output = join(dir, "backup-capture.sqlite")
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const policy = {
    trustedPublicKey: publicKey, canonicalMainFilename,
    expectedGeneration: 53, expectedManifestDigest: MANIFEST,
    approvedExecutableSHA256: RELEASE, now: 2000,
  }
  const useLedger = (fn: (db: Sqlite) => void) => {
    const handle = new Sqlite(ledger, { create: false })
    try { handle.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0"); fn(handle) }
    finally { handle.close() }
  }
  function insertClaimed(id: string) {
    useLedger((db) => {
      const parent = "oxpa_" + id.slice(5)
      db.query("INSERT OR IGNORE INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES(?,1000,1000)").run(parent)
      db.query("INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,status,time_started,time_completed) VALUES(?,?,'test-owner','augmentation','write','committed',1000,2000)").run(id, parent)
      db.query("INSERT INTO oxp_ledger_dispatch_claim(invocation_id,generation,host_run_id,request_digest,execution_digest,state,claim_token,claimed_at) VALUES(?,53,'test-owner',?,?,'claimed',?,1300)").run(id, MANIFEST, MANIFEST, CLAIM_TOKEN)
    })
  }
  async function externalSign(result: Awaited<ReturnType<typeof OxpLedgerPrivateBackupCapture.captureCandidate>>) {
    const claims: OxpLedgerPrivateBackupProof.Claims = {
      version: 1, purpose: "oxp-private-ledger-restorable-backup",
      generation: result.generation, sourcePathDigest: result.sourcePathDigest,
      manifestDigest: result.manifestDigest,
      backupSHA256: result.backupSHA256, backupBytes: result.backupBytes,
      snapshotDigest: result.snapshotDigest, tables: result.tables, rows: result.rows,
      approvedExecutableSHA256: RELEASE,
      issuedAt: 1000, expiresAt: 3000, nonce: "ef".repeat(16),
    }
    return { claims, signature: sign(null, Buffer.from(DOMAIN + canonicalJson(claims)), privateKey).toString("base64") }
  }
  return {
    dir, main, ledger, expected, output, policy, useLedger, insertClaimed, externalSign,
    capture: () => OxpLedgerPrivateBackupCapture.captureCandidate(expected, output),
    cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }),
  }
}
async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try { await run(f) } finally { await f.cleanup() }
}
async function assertNoStaging(dir: string) {
  expect((await readdir(dir)).filter((name) => name.startsWith(".openfork-oxp-capture-"))).toEqual([])
}
async function assertAbsent(path: string) {
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" })
}

describe("P9 exclusive offline private-ledger snapshot capture: unsigned, non-deployable", () => {
  test("captures WAL-only uncheckpointed EventV2/claims/tombstones while native writer and historical reader hold locks", async () =>
    withFixture(async (f) => {
      f.insertClaimed("oxpi_committed_source")
      f.useLedger((db) => db.exec("INSERT INTO oxp_ledger_retired_invocation(invocation_id) VALUES('oxpi_old_deleted')"))
      const snapshot = new Sqlite(f.ledger, { create: false })
      snapshot.exec("BEGIN")
      snapshot.query("SELECT COUNT(*) FROM oxp_invocation").get()
      // Reader's pinned snapshot leaves WAL records *outside* the main file.
      const originalBytes = Buffer.alloc(1_240_000, 0x5e)
      const originalDigest = createHash("sha256").update(originalBytes).digest("hex")
      f.useLedger((db) => {
        db.query("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES('oxpa_new_wal',1000,1000)").run()
        db.query("INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,status,time_started) VALUES('oxpi_new_wal','oxpa_new_wal','test-owner','augmentation','read','running',1000)").run()
        db.query("INSERT INTO oxp_ledger_dispatch_claim(invocation_id,generation,host_run_id,request_digest,execution_digest,state) VALUES('oxpi_new_wal',53,'test-owner',?,?,'admitted')").run(MANIFEST, MANIFEST)
        db.query("INSERT INTO event_sequence(aggregate_id,seq) VALUES('oxpa_new_wal',1)").run()
        db.query("INSERT INTO event(id,aggregate_id,seq,type,data) VALUES('event_new_wal','oxpa_new_wal',0,'sample',?)").run(JSON.stringify({ text: "uncheckpointed-original" }))
        db.query("INSERT INTO event_value(aggregate_id,value_id,sha256,raw_len,bytes,refs,time_promoted) VALUES('oxpa_new_wal','value_wal',?,?,?,1,1000)")
          .run(originalDigest, originalBytes.length, originalBytes)
      })
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const report = await f.capture()
        expect(report).toMatchObject({
          status: "unsigned-private-backup-candidate",
          fileSyncVerified: true, signed: false, cutoverAuthorized: false,
          restoreAuthorized: false, replayPermitted: false, dispatchPermitted: false,
          rollbackHighWatermarkVerified: false, powerLossDurabilityCertified: false,
          generation: 53, manifestDigest: MANIFEST,
        })
        if (process.platform === "win32") expect(report.directorySyncVerified).toBe(false)
        const saved = new Sqlite(f.output, { readonly: true, create: false })
        try {
          expect(saved.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oxp_invocation").get()?.n).toBe(2)
          expect(saved.query<{ data: string }, []>("SELECT data FROM event WHERE id='event_new_wal'").get()?.data)
            .toContain("uncheckpointed-original")
          expect(saved.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oxp_ledger_retired_invocation").get()?.n).toBe(1)
          expect(saved.query<{ state: string }, []>("SELECT state FROM oxp_ledger_dispatch_claim WHERE invocation_id='oxpi_committed_source'").get()?.state).toBe("claimed")
          const stored = saved.query<{ bytes: Uint8Array }, []>("SELECT bytes FROM event_value WHERE value_id='value_wal'").get()?.bytes
          expect(stored?.byteLength).toBe(originalBytes.length)
          expect(createHash("sha256").update(stored!).digest("hex")).toBe(originalDigest)
          expect(OxpLedgerBackupProof.snapshot(saved).digest).toBe(report.snapshotDigest)
        } finally { saved.close() }
        const bytes = await readFile(f.output)
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(report.backupSHA256)
        expect(bytes.byteLength).toBe(report.backupBytes)
        expect(native.inTransaction).toBe(true)
        await assertNoStaging(f.dir)
      } finally {
        native.exec("ROLLBACK"); native.close()
        snapshot.exec("ROLLBACK"); snapshot.close()
      }
    }), 35_000)

  test("externally signing the unsigned complete image allows independent existing restorable verifier, NEVER rollback", async () =>
    withFixture(async (f) => {
      f.insertClaimed("oxpi_original")
      const captured = await f.capture()
      const externallySigned = await f.externalSign(captured)
      const proof = await OxpLedgerPrivateBackupProof.verifyRestorableSignedImage(externallySigned, f.policy, f.output)
      expect(proof).toMatchObject({
        status: "authenticated-private-ledger-restore-image",
        snapshotVerified: true, restoreAuthorized: false, replayPermitted: false,
        cutoverAuthorized: false, rollbackHighWatermarkVerified: false,
        backupSHA256: captured.backupSHA256,
      })
      expect(JSON.stringify(captured)).not.toContain("oxpi_original")
      expect(JSON.stringify(captured)).not.toContain(CLAIM_TOKEN)
    }), 28_000)

  test("noncooperating private-ledger writer fails fast without creating or publishing any image", async () =>
    withFixture(async (f) => {
      const bad = new Sqlite(f.ledger, { create: false })
      bad.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await expect(f.capture()).rejects.toThrow("private ledger writer busy")
        await assertAbsent(f.output)
        await assertNoStaging(f.dir)
      } finally { bad.exec("ROLLBACK"); bad.close() }
      expect((await f.capture()).status).toBe("unsigned-private-backup-candidate")
    }))

  test("an existing cross-process private owner Flock prevents candidate creation; later clean release succeeds", async () =>
    withFixture(async (f) => {
      await OxpLedger.withExclusiveOwner(f.main, async () => {
        await expect(f.capture()).rejects.toThrow()
      })
      await assertAbsent(f.output)
      await assertNoStaging(f.dir)
      expect((await f.capture()).signed).toBe(false)
    }))

  test("an already-existing destination is never overwritten; no stale partial staging remains", async () =>
    withFixture(async (f) => {
      await writeFile(f.output, "original-do-not-overwrite")
      await expect(f.capture()).rejects.toThrow("refusing to overwrite")
      expect((await readFile(f.output)).toString()).toBe("original-do-not-overwrite")
      await assertNoStaging(f.dir)
    }))

  test("twelve competing captures of the SAME destination cannot publish two images or change originals", async () =>
    withFixture(async (f) => {
      f.insertClaimed("oxpi_once_only")
      const attempts = await Promise.allSettled(Array.from({ length: 12 }, () => f.capture()))
      expect(attempts.filter((x) => x.status === "fulfilled")).toHaveLength(1)
      expect(attempts.filter((x) => x.status === "rejected")).toHaveLength(11)
      expect((await readFile(f.output)).byteLength).toBeGreaterThan(10_000)
      await assertNoStaging(f.dir)
      const saved = new Sqlite(f.output, { readonly: true })
      try {
        expect(saved.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oxp_invocation").get()?.n).toBe(1)
        expect(saved.query<{ state: string }, []>("SELECT state FROM oxp_ledger_dispatch_claim").get()?.state).toBe("claimed")
      } finally { saved.close() }
    }), 30_000)

  test("destination sidecars and symbolic aliases refuse before SQLite snapshot or destructive mutation", async () =>
    withFixture(async (f) => {
      await writeFile(f.output + "-wal", "untrusted-existing-sidecar")
      await expect(f.capture()).rejects.toThrow("dependent SQLite sidecar")
      expect((await readFile(f.output + "-wal")).toString()).toBe("untrusted-existing-sidecar")
      await assertAbsent(f.output)
      await rm(f.output + "-wal")
      await symlink(f.main, f.output)
      await expect(f.capture()).rejects.toThrow("refusing to overwrite")
      await rm(f.output)
      await link(f.ledger, f.output)
      await expect(f.capture()).rejects.toThrow("refusing to overwrite")
      await rm(f.output)
      await assertNoStaging(f.dir)
    }))

  test("wrong external generation, manifest, and missing mandatory replay trigger refuse before publishing", async () =>
    withFixture(async (f) => {
      await expect(OxpLedgerPrivateBackupCapture.captureCandidate({
        ...f.expected, generation: 54,
      }, f.output)).rejects.toThrow("ACTIVE")
      await expect(OxpLedgerPrivateBackupCapture.captureCandidate({
        ...f.expected, manifestDigest: "c5".repeat(32),
      }, f.output)).rejects.toThrow("ACTIVE")
      await assertAbsent(f.output)
      f.useLedger((db) => db.exec("DROP TRIGGER oxp_ledger_reject_retired_or_duplicate_invocation"))
      await expect(f.capture()).rejects.toThrow("schema")
      await assertAbsent(f.output)
      await assertNoStaging(f.dir)
    }))

  test("wrong paths, existing source file as destination, and noncanonical parent refuse before writing", async () =>
    withFixture(async (f) => {
      await expect(OxpLedgerPrivateBackupCapture.captureCandidate(f.expected, "relative-file.sqlite"))
        .rejects.toThrow("absolute destination")
      await expect(OxpLedgerPrivateBackupCapture.captureCandidate(f.expected, f.main))
        .rejects.toThrow("backup destination cannot alias")
      await expect(OxpLedgerPrivateBackupCapture.captureCandidate(f.expected, f.ledger))
        .rejects.toThrow("backup destination cannot alias")
      const symlinkParent = join(f.dir, "symlink-directory")
      await symlink(f.dir, symlinkParent, process.platform === "win32" ? "junction" : "dir")
      await expect(OxpLedgerPrivateBackupCapture.captureCandidate(
        f.expected, join(symlinkParent, "backup.sqlite"),
      )).rejects.toThrow("parent uses a symlink or junction")
      await assertAbsent(f.output)
      await assertNoStaging(f.dir)
    }))
})
