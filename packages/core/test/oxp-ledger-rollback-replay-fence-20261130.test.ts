import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { link, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerRollbackFence } from "@opencode-ai/core/oxp-activity/ledger-rollback-fence"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"

const digest = "ab".repeat(32)
const token = "cd".repeat(32)
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "oxp-p9-rollback-"))
  const main = join(dir, "native.db")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_probe(id INTEGER)")
  native.close()
  const canonicalMainFilename = await realpath(main)
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const expected = { canonicalMainFilename, manifestDigest: "fe".repeat(32), generation: 71 }
  const db = new Sqlite(ledger, { create: true })
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON")
  for (const row of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(row.sql)
  for (const row of OxpLedgerDispatch.REVIEWED_DDL) db.exec(row.sql)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  db.query("INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,71,?,?,'active',1000,2000)")
    .run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  db.close()
  const candidate = join(dir, "backup.sqlite")
  function use(fn: (db: Sqlite) => void) {
    const handle = new Sqlite(ledger, { create: false })
    try { handle.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0"); fn(handle) }
    finally { handle.close() }
  }
  function insert(id: string, state: "claimed" | "admitted" = "admitted") {
    use((handle) => {
      const parent = "oxpa_" + id.slice(5)
      handle.query("INSERT OR IGNORE INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES(?,1000,1000)").run(parent)
      handle.query("INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,status,time_started,time_completed) VALUES(?,?,'host','augmentation','read',?,1000,?)")
        .run(id, parent, state === "claimed" ? "committed" : "running", state === "claimed" ? 1300 : null)
      handle.query("INSERT INTO oxp_ledger_dispatch_claim(invocation_id,generation,host_run_id,request_digest,execution_digest,state,claim_token,claimed_at) VALUES(?,71,'host',?,?,?,?,?)")
        .run(id, digest, digest, state, state === "claimed" ? token : null, state === "claimed" ? 1200 : null)
    })
  }
  function backup() {
    use((handle) => handle.query("VACUUM INTO ?").run(candidate))
  }
  return {
    dir, main, ledger, candidate, expected, use, insert, backup,
    cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }),
  }
}
async function run(task: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try { await task(f) } finally { await f.cleanup() }
}
const verify = (f: Awaited<ReturnType<typeof fixture>>) =>
  OxpLedgerRollbackFence.verifyCandidate(f.expected, f.candidate)

describe("P9 private OXP rollback: source-only replay-authority fence (never restores anything)", () => {
  test("exact standalone backup preserves all three sets; NO rollback/redispatch permission even on success", async () =>
    run(async (f) => {
      f.insert("oxpi_claimed", "claimed")
      f.insert("oxpi_admitted")
      f.use((db) => db.exec("INSERT INTO oxp_ledger_retired_invocation(invocation_id) VALUES('oxpi_prior_erasure')"))
      f.backup()
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const result = await verify(f)
        expect(result).toMatchObject({
          status: "replay-authority-state-matched", cutoverAuthorized: false, dataParityVerified: true,
          legacyWriterExclusionVerified: false, retiredIDsCompared: 1,
          liveInvocationsCompared: 2, dispatchClaimsCompared: 2,
        })
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
    }))

  test("stale backup with an ADMITTED state cannot roll back a subsequently CLAIMED execution", async () =>
    run(async (f) => {
      f.insert("oxpi_later_claim")
      f.backup()
      f.use((db) => db.query(
        "UPDATE oxp_ledger_dispatch_claim SET state='claimed',claim_token=?,claimed_at=1200",
      ).run(token))
      await expect(verify(f)).rejects.toThrow("dispatchClaims")
    }))

  test("deleted claimed invocation and new admissions AFTER backup both invalidate rollback", async () =>
    run(async (f) => {
      f.insert("oxpi_deleted", "claimed")
      f.backup()
      f.use((db) => db.exec("DELETE FROM oxp_parent_activity WHERE id='oxpa_deleted'"))
      await expect(verify(f)).rejects.toThrow("retired")
      await unlink(f.candidate)
      f.backup()
      f.insert("oxpi_new")
      await expect(verify(f)).rejects.toThrow("invocations")
    }))

  test("different admitted request binding or terminal claimed status is not the same authority", async () =>
    run(async (f) => {
      f.insert("oxpi_original", "claimed")
      f.insert("oxpi_other_admitted", "admitted")
      f.backup()
      let copy = new Sqlite(f.candidate, { create: false })
      try {
        // The claimed row itself is immutable; tamper only an admitted row.
        expect(() => copy.exec("UPDATE oxp_ledger_dispatch_claim SET request_digest='" + "ef".repeat(32) + "' WHERE state='claimed'")).toThrow("irreversible")
        copy.exec("UPDATE oxp_ledger_dispatch_claim SET request_digest='" + "ef".repeat(32) + "' WHERE state='admitted'")
      }
      finally { copy.close() }
      await expect(verify(f)).rejects.toThrow("dispatchClaims")
      await unlink(f.candidate)
      f.backup()
      copy = new Sqlite(f.candidate, { create: false })
      try { copy.exec("UPDATE oxp_invocation SET time_completed=1301") }
      finally { copy.close() }
      await expect(verify(f)).rejects.toThrow("invocations")
    }))

  test("same invocations and claims cannot hide missing original EventV2 history or canonical BLOB values", async () =>
    run(async (f) => {
      f.insert("oxpi_original_history", "claimed")
      f.use((db) => {
        db.exec("INSERT INTO event_sequence(aggregate_id,seq) VALUES('oxpa_original_history',1)")
        db.query("INSERT INTO event(id,aggregate_id,seq,type,data) VALUES('evt_history','oxpa_original_history',0,'oxpHistory.original',?)")
          .run(JSON.stringify({ original: "redacted-call-result", payload: "full-original" }))
        db.query("INSERT INTO event_value(aggregate_id,value_id,sha256,raw_len,bytes,refs,time_promoted) VALUES('oxpa_original_history','value_1',?,4,?,1,1000)")
          .run(digest, new Uint8Array([100, 101, 102, 103]))
      })
      f.backup()
      let candidate = new Sqlite(f.candidate, { create: false })
      try {
        candidate.query("UPDATE event SET data=? WHERE id='evt_history'").run(JSON.stringify({ truncated: true }))
      } finally { candidate.close() }
      await expect(verify(f)).rejects.toThrow("stored SQLite history")
      await unlink(f.candidate)
      f.backup()
      candidate = new Sqlite(f.candidate, { create: false })
      try {
        candidate.exec("UPDATE event_value SET bytes=X'78787878' WHERE value_id='value_1'")
      } finally { candidate.close() }
      await expect(verify(f)).rejects.toThrow("stored SQLite history")
    }))

  test("hostile generation, schema and extra retired ID fail closed without mutating current WAL", async () =>
    run(async (f) => {
      f.insert("oxpi_original")
      f.backup()
      let copy = new Sqlite(f.candidate, { create: false })
      try { copy.exec("UPDATE oxp_ledger_generation SET generation=72") }
      finally { copy.close() }
      await expect(verify(f)).rejects.toThrow("ACTIVE")
      await unlink(f.candidate)
      f.backup()
      copy = new Sqlite(f.candidate, { create: false })
      try { copy.exec("DROP TRIGGER oxp_ledger_reject_retired_or_duplicate_invocation") }
      finally { copy.close() }
      await expect(verify(f)).rejects.toThrow("schema")
      await unlink(f.candidate)
      f.backup()
      copy = new Sqlite(f.candidate, { create: false })
      try { copy.exec("INSERT INTO oxp_ledger_retired_invocation(invocation_id) VALUES('oxpi_untrusted')") }
      finally { copy.close() }
      await expect(verify(f)).rejects.toThrow("retired")
    }))

  test("SQLite aliases and sidecar-dependent images are never treated as standalone backups", async () =>
    run(async (f) => {
      f.insert("oxpi_original")
      f.backup()
      await writeFile(f.candidate + "-wal", "arbitrary")
      await expect(verify(f)).rejects.toThrow("standalone")
      await unlink(f.candidate + "-wal")
      await unlink(f.candidate)
      await link(f.ledger, f.candidate)
      await expect(verify(f)).rejects.toThrow("aliases")
    }))

  test("another writer or a live Flock owner prevents even the read-only comparison", async () =>
    run(async (f) => {
      f.insert("oxpi_original")
      f.backup()
      await OxpLedger.withExclusiveOwner(f.main, async () => {
        await expect(verify(f)).rejects.toThrow()
      })
      const uncooperative = new Sqlite(f.ledger, { create: false })
      uncooperative.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try { await expect(verify(f)).rejects.toThrow("busy") }
      finally { uncooperative.exec("ROLLBACK"); uncooperative.close() }
      expect((await verify(f)).cutoverAuthorized).toBe(false)
    }))

  test("12 mixed invocations are checked with bounded-memory iteration and no original IDs leak into proof", async () =>
    run(async (f) => {
      for (let i = 0; i < 12; i++) f.insert("oxpi_multi_" + i, i % 2 ? "claimed" : "admitted")
      f.backup()
      const result = await verify(f)
      expect(result.liveInvocationsCompared).toBe(12)
      expect(result.dispatchClaimsCompared).toBe(12)
      expect(JSON.stringify(result)).not.toContain("oxpi_")
      expect(JSON.stringify(result)).not.toContain(token)
    }))
})
