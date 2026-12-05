import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { copyFile, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { OxpLedgerBackupProof } from "@opencode-ai/core/oxp-activity/ledger-backup-proof"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { canonicalJson } from "@opencode-ai/core/oxp-activity/history-envelope"
import type { OxpLedgerProvenance } from "@opencode-ai/core/oxp-activity/ledger-provenance"

const DOMAIN = "openfork:oxp-ledger-preparation-manifest:v1\0"

async function fixture(options: { fts?: boolean; wal?: boolean; withoutRowid?: boolean; fullNative?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-restorable-backup-"))
  const main = join(dir, "native.sqlite")
  const backup = join(dir, "backup.sqlite")
  if (options.fullNative) {
    // Run the REAL Core migrations on an isolated native database before
    // adding synthetic adversarial rows. This catches unreviewed schema and
    // FTS5 shadow shapes that a hand-made SQLite fixture would overlook.
    await Effect.runPromise(
      Effect.gen(function* () {
        const native = yield* Database.Service
        yield* native.db.get<{ count: number }>("SELECT count(*) AS count FROM sqlite_master")
      }).pipe(Effect.provide(Database.layerFromPath(main)), Effect.timeout("25 seconds")),
    )
  }
  const db = new Sqlite(main, { create: true })
  if (options.wal) db.exec("PRAGMA journal_mode=WAL")
  db.exec("CREATE TABLE native_messages (id INTEGER PRIMARY KEY, text_value TEXT, blob_value BLOB, integer_value INTEGER)")
  db.query("INSERT INTO native_messages(id,text_value,blob_value,integer_value) VALUES(?,?,?,?)")
    .run(1, "original", new Uint8Array([0, 255, 1, 128]), 9223372036854775807n)
  if (options.withoutRowid) {
    db.exec("CREATE TABLE native_kv(k TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID")
    db.query("INSERT INTO native_kv(k,v) VALUES(?,?)").run("key", new Uint8Array([44, 33, 12]))
  }
  if (options.fts) {
    db.exec("CREATE VIRTUAL TABLE native_search USING fts5(body)")
    db.exec("INSERT INTO native_search(body) VALUES('hello indexed world')")
  }
  if (options.wal) db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  db.close()
  await copyFile(main, backup)

  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const canonicalMainFilename = await realpath(main)
  const approvedExecutableSHA256 = "c1".repeat(32)
  const policy = {
    trustedPublicKey: publicKey,
    canonicalMainFilename,
    expectedGeneration: 73,
    approvedExecutableSHA256,
    now: 2000,
  }
  async function preparation() {
    const bytes = await readFile(backup)
    const claims: OxpLedgerProvenance.PreparationClaims = {
      version: 1,
      purpose: "oxp-ledger-offline-preparation",
      generation: 73,
      sourcePathDigest: OxpLedgerGeneration.sourceDigest(canonicalMainFilename),
      backupSHA256: createHash("sha256").update(bytes).digest("hex"),
      backupBytes: bytes.byteLength,
      approvedExecutableSHA256,
      issuedAt: 1000,
      expiresAt: 3000,
      nonce: "e3".repeat(16),
    }
    const signed: OxpLedgerProvenance.Signed<OxpLedgerProvenance.PreparationClaims> = {
      claims,
      signature: sign(null, Buffer.from(DOMAIN + canonicalJson(claims)), privateKey).toString("base64"),
    }
    return signed
  }
  return {
    dir, main, backup, policy, preparation,
    cleanup: async () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }),
  }
}

async function withFixture(
  options: Parameters<typeof fixture>[0],
  run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  const f = await fixture(options)
  try { await run(f) } finally { await f.cleanup() }
}

describe("P5 native backup independently restored from signed frozen bytes (never activates ledger)", () => {
  test("restores a REAL fully migrated OpenFork native schema with its FTS5 indexes from a disposable snapshot", async () =>
    withFixture({ fullNative: true }, async (f) => {
      const verdict = await OxpLedgerBackupProof.verifyRestorableBackup(
        await f.preparation(), f.policy, f.backup,
      )
      expect(verdict).toMatchObject({
        status: "restored-snapshot-matches-locked-source",
        cutoverAuthorized: false,
      })
      expect(verdict.tablesChecked).toBeGreaterThan(30)
      expect(verdict.snapshotDigest).toMatch(/^[0-9a-f]{64}$/)
    }), 50_000)

  test("restores a genuine backup and checks full typed native rows, BLOB, 64-bit integer and WITHOUT ROWID", async () =>
    withFixture({ withoutRowid: true }, async (f) => {
      const verdict = await OxpLedgerBackupProof.verifyRestorableBackup(
        await f.preparation(), f.policy, f.backup,
      )
      expect(verdict).toMatchObject({
        status: "restored-snapshot-matches-locked-source",
        cutoverAuthorized: false,
        generation: 73,
      })
      expect(verdict.snapshotDigest).toMatch(/^[0-9a-f]{64}$/)
      expect(verdict.tablesChecked).toBe(2)
      expect(verdict.rowsChecked).toBe(2)
      const source = new Sqlite(f.main, { readonly: true })
      try {
        expect(source.query<{ text_value: string }, []>("SELECT text_value FROM native_messages").get()?.text_value)
          .toBe("original")
      } finally {
        source.close()
      }
    }))

  test("accepts a SQLite-native VACUUM INTO standalone snapshot that includes committed uncheckpointed WAL rows", async () =>
    withFixture({ wal: true }, async (f) => {
      const active = new Sqlite(f.main, { create: false })
      try {
        active.exec("INSERT INTO native_messages(id,text_value) VALUES(2,'committed in active WAL')")
        await unlink(f.backup)
        // Native SQLite creates a complete, consistent standalone image,
        // unlike copying only the main file of a live WAL database.
        active.query("VACUUM INTO ?").run(f.backup)
        const result = await OxpLedgerBackupProof.verifyRestorableBackup(
          await f.preparation(), f.policy, f.backup,
        )
        expect(result.cutoverAuthorized).toBe(false)
        expect(result.rowsChecked).toBe(2)
      } finally {
        active.close()
      }
    }))

  test("checks FTS5 virtual table *stored* shadow rows, not merely application content", async () =>
    withFixture({ fts: true, withoutRowid: true }, async (f) => {
      const verdict = await OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup)
      expect(verdict.cutoverAuthorized).toBe(false)
      expect(verdict.tablesChecked).toBeGreaterThan(5)
      expect(verdict.rowsChecked).toBeGreaterThan(3)
    }))

  test("refuses an authenticated backup from before later committed source WAL changes", async () =>
    withFixture({ wal: true }, async (f) => {
      const signed = await f.preparation()
      const active = new Sqlite(f.main, { create: false })
      try {
        active.exec("INSERT INTO native_messages(id,text_value) VALUES(2,'not in frozen backup')")
        await expect(OxpLedgerBackupProof.verifyRestorableBackup(signed, f.policy, f.backup))
          .rejects.toThrow("restored SQLite schema or typed native rows diverge")
      } finally {
        active.close()
      }
    }))

  test("rejects even a correctly signed, valid SQLite backup with different native content", async () =>
    withFixture({}, async (f) => {
      const old = new Sqlite(f.backup, { create: false })
      old.exec("UPDATE native_messages SET text_value='signed-but-wrong' WHERE id=1")
      old.close()
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup))
        .rejects.toThrow("restored SQLite schema or typed native rows diverge")
    }))

  test("detects a one-unit change to a 64-bit native integer that JS Number would round away", async () =>
    withFixture({}, async (f) => {
      const old = new Sqlite(f.backup, { create: false })
      old.exec("UPDATE native_messages SET integer_value=9223372036854775806 WHERE id=1")
      old.close()
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup))
        .rejects.toThrow("restored SQLite schema or typed native rows diverge")
    }))

  test("detects SQLite integer versus real storage class even for numerically equal values", async () =>
    withFixture({}, async (f) => {
      const source = new Sqlite(f.main, { create: false })
      source.exec("CREATE TABLE type_sensitive (id INTEGER PRIMARY KEY, v)")
      source.exec("INSERT INTO type_sensitive(id,v) VALUES(1,1)")
      source.close()
      const old = new Sqlite(f.backup, { create: false })
      old.exec("CREATE TABLE type_sensitive (id INTEGER PRIMARY KEY, v)")
      old.exec("INSERT INTO type_sensitive(id,v) VALUES(1,1.0)")
      expect(old.query<{ value_type: string }, []>(
        "SELECT typeof(v) AS value_type FROM type_sensitive",
      ).get()?.value_type).toBe("real")
      old.close()
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup))
        .rejects.toThrow("restored SQLite schema or typed native rows diverge")
    }))

  test("detects FTS5 shadow-index changes even when its content table is unchanged", async () =>
    withFixture({ fts: true }, async (f) => {
      const old = new Sqlite(f.backup, { create: false })
      try {
        // The supported FTS5 command changes its stored _config shadow table
        // while preserving exactly the same indexed content rows.
        old.exec("INSERT INTO native_search(native_search,rank) VALUES('automerge',0)")
        expect(old.query<{ v: number }, []>(
          "SELECT v FROM native_search_config WHERE k='automerge'",
        ).get()?.v).toBe(0)
      } finally {
        old.close()
      }
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup))
        .rejects.toThrow("restored SQLite schema or typed native rows diverge")
    }))

  test("uses an unshadowed hidden rowid alias and detects changed physical row identity", async () =>
    withFixture({}, async (f) => {
      for (const file of [f.main, f.backup]) {
        const db = new Sqlite(file, { create: false })
        db.exec('CREATE TABLE shadowed_rowid ("rowid" INTEGER, payload TEXT)')
        db.exec("INSERT INTO shadowed_rowid VALUES(101,'first'),(102,'second')")
        db.close()
      }
      const old = new Sqlite(f.backup, { create: false })
      old.exec("DELETE FROM shadowed_rowid WHERE \"rowid\"=101")
      old.exec("INSERT INTO shadowed_rowid VALUES(101,'first')")
      old.close()
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup))
        .rejects.toThrow("restored SQLite schema or typed native rows diverge")
    }))

  test("refuses a rowid table shadowing all three storage rowid names", async () =>
    withFixture({}, async (f) => {
      for (const file of [f.main, f.backup]) {
        const db = new Sqlite(file, { create: false })
        db.exec('CREATE TABLE all_shadowed ("rowid" INTEGER, "_rowid_" INTEGER, "oid" INTEGER, payload TEXT)')
        db.exec("INSERT INTO all_shadowed VALUES(1,2,3,'same')")
        db.close()
      }
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup))
        .rejects.toThrow("all hidden native SQLite rowid aliases are shadowed")
    }))

  test("rejects an authenticated backup missing a native table", async () =>
    withFixture({ withoutRowid: true }, async (f) => {
      const old = new Sqlite(f.backup, { create: false })
      old.exec("DROP TABLE native_kv")
      old.close()
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup))
        .rejects.toThrow("restored SQLite schema or typed native rows diverge")
    }))

  test("rejects a signed corrupt artifact that does not restore as healthy SQLite", async () =>
    withFixture({}, async (f) => {
      const bytes = await readFile(f.backup)
      bytes[0] = 0
      await writeFile(f.backup, bytes)
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup))
        .rejects.toThrow()
    }))

  test("refuses native writer contention without attempting a stale parity certificate", async () =>
    withFixture({}, async (f) => {
      const signed = await f.preparation()
      const active = new Sqlite(f.main, { create: false })
      active.exec("BEGIN IMMEDIATE")
      try {
        await expect(OxpLedgerBackupProof.verifyRestorableBackup(signed, f.policy, f.backup))
          .rejects.toThrow("native source writer lock unavailable")
      } finally {
        active.exec("ROLLBACK")
        active.close()
      }
    }))

  test("refuses a signed SQLite main file when its external WAL sidecar is present", async () =>
    withFixture({}, async (f) => {
      const signed = await f.preparation()
      await writeFile(f.backup + "-wal", "a separate WAL file")
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(signed, f.policy, f.backup))
        .rejects.toThrow("standalone backup depends on or carries a SQLite sidecar")
    }))

  test("rejects unreviewed virtual SQLite modules instead of ignoring their hidden state", async () =>
    withFixture({}, async (f) => {
      const source = new Sqlite(f.main, { create: false })
      source.exec("CREATE VIRTUAL TABLE spatial USING rtree(id,minx,maxx)")
      source.close()
      const old = new Sqlite(f.backup, { create: false })
      old.exec("CREATE VIRTUAL TABLE spatial USING rtree(id,minx,maxx)")
      old.close()
      await expect(OxpLedgerBackupProof.verifyRestorableBackup(await f.preparation(), f.policy, f.backup))
        .rejects.toThrow("unreviewed virtual SQLite table")
    }))
})
