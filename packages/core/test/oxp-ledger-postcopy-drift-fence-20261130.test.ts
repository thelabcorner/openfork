import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerChangeJournalDDL } from "@opencode-ai/core/oxp-activity/ledger-change-journal-ddl"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerMigrationPlan } from "@opencode-ai/core/oxp-activity/ledger-migration-plan"
import { OxpLedgerOfflineCopy } from "@opencode-ai/core/oxp-activity/ledger-offline-copy"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { phaseEventID } from "@opencode-ai/core/oxp-activity/history-event-id"

/**
 * A prepared copy is only a snapshot. An old binary can write again after
 * its initial source writer lock is released. A cutover coordinator must
 * revalidate the full prepared snapshot while re-acquiring BOTH WAL fences.
 * This gate does not activate anything and does not prove old binaries stopped.
 */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-copy-revalidate-"))
  const main = join(dir, "native.db")
  const ledger = OxpLedger.filename(main)
  for (const file of [main, ledger]) {
    const db = new Sqlite(file, { create: true })
    db.exec("PRAGMA journal_mode=WAL")
    for (const statement of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(statement.sql)
    db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
    db.close()
  }
  const expected = {
    canonicalMainFilename: await realpath(main),
    generation: 71,
    manifestDigest: "ab".repeat(32),
  }
  const target = new Sqlite(ledger, { create: false })
  for (const statement of OxpLedgerDispatch.REVIEWED_DDL) target.exec(statement.sql)
  target.exec(OxpLedgerGeneration.MIGRATION_DDL)
  target.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at) VALUES(1,1,71,?,?,'prepared',1000)",
  ).run(OxpLedgerGeneration.sourceDigest(expected.canonicalMainFilename), expected.manifestDigest)
  target.close()

  const source = new Sqlite(main, { create: false })
  source.exec("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES('oxpa_revalidate',1000,1000)")
  source.exec(
    "INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,status,time_started,time_completed) VALUES('oxpi_revalidate','oxpa_revalidate','legacy-host','augmentation','read','success',1000,1001)",
  )
  source.exec("INSERT INTO event_sequence(aggregate_id,seq) VALUES('oxpa_revalidate',1)")
  source.query("INSERT INTO event(id,aggregate_id,seq,type,data) VALUES(?,'oxpa_revalidate',1,?,?)").run(
    String(phaseEventID("oxpi_revalidate" as never, "admitted")),
    OxpLedgerMigrationPlan.PHASE_TYPES.admitted[0]!,
    JSON.stringify({
      activityID: "oxpa_revalidate",
      invocationID: "oxpi_revalidate",
      hostRunID: "legacy-host",
      plane: "augmentation",
      tool: "read",
      startedAt: 1000,
      request: { action: "read" },
    }),
  )
  source.exec(
    "INSERT INTO oxp_history_payload(invocation_id,activity_id,admitted_seq) VALUES('oxpi_revalidate','oxpa_revalidate',1)",
  )
  source.close()

  const receipt = await OxpLedgerOfflineCopy.copyPrepared(expected)
  return { main, ledger, expected, receipt, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }) }
}

async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try {
    await run(f)
  } finally {
    await f.cleanup()
  }
}

function state(file: string) {
  const db = new Sqlite(file, { readonly: true })
  try {
    return db.query<{ state: string }, []>("SELECT state FROM oxp_ledger_generation WHERE id=1").get()?.state
  } finally {
    db.close()
  }
}

describe("P5 prepared OXP ledger post-copy drift fence", () => {
  test("a previously deleted invocation ID inserted AFTER copy invalidates the signed-lookalike receipt", async () =>
    withFixture(async (f) => {
      const target = new Sqlite(f.ledger, { create: false })
      try {
        target.exec("INSERT INTO oxp_ledger_retired_invocation(invocation_id) VALUES('oxpi_prior_deleted_after_copy')")
      } finally { target.close() }
      await expect(OxpLedgerOfflineCopy.verifyPrepared(f.expected, f.receipt))
        .rejects.toThrow("prior retired invocation IDs")
      expect(state(f.ledger)).toBe("prepared")
    }))

  test("revalidates unchanged source and target without activating the prepared generation", async () =>
    withFixture(async (f) => {
      const verdict = await OxpLedgerOfflineCopy.verifyPrepared(f.expected, f.receipt)
      expect(verdict).toMatchObject({
        status: "verified-prepared",
        receiptVersion: 2,
        cutoverAuthorized: false,
        receiptDigest: f.receipt.receiptDigest,
        generation: f.expected.generation,
      })
      expect(state(f.ledger)).toBe("prepared")
    }))

  test("refuses a valid terminal legacy invocation modified AFTER copy", async () =>
    withFixture(async (f) => {
      const db = new Sqlite(f.main, { create: false })
      db.exec("UPDATE oxp_invocation SET time_completed=1002 WHERE id='oxpi_revalidate'")
      db.close()
      await expect(OxpLedgerOfflineCopy.verifyPrepared(f.expected, f.receipt)).rejects.toThrow()
      expect(state(f.ledger)).toBe("prepared")
    }))

  test("refuses a target row modified AFTER copy", async () =>
    withFixture(async (f) => {
      const db = new Sqlite(f.ledger, { create: false })
      db.exec("UPDATE oxp_invocation SET time_completed=1002 WHERE id='oxpi_revalidate'")
      db.close()
      await expect(OxpLedgerOfflineCopy.verifyPrepared(f.expected, f.receipt)).rejects.toThrow()
      expect(state(f.ledger)).toBe("prepared")
    }))


  test("P6.5 net-zero PRIVATE prepared target edit cannot reuse receipt: original table bytes restored but SQL change sequence irreversibly advances",async()=>
    withFixture(async f=>{
      const before=new Sqlite(f.ledger,{readonly:true})
      const first=before.query<{event_revision:number;projection_revision:number},[]>(
        "SELECT event_revision,projection_revision FROM oxp_ledger_change_sequence WHERE id=1",
      ).get()
      before.close()
      expect(first?.event_revision).toBe(1)
      expect(first?.projection_revision).toBe(3)
      const target=new Sqlite(f.ledger,{create:false})
      try{
        target.exec("BEGIN IMMEDIATE")
        target.exec("UPDATE oxp_parent_activity SET last_seen_at=1002 WHERE id='oxpa_revalidate'")
        target.exec("UPDATE oxp_parent_activity SET last_seen_at=1000 WHERE id='oxpa_revalidate'")
        target.exec("COMMIT")
        const final=target.query<{last_seen_at:number},[]>(
          "SELECT last_seen_at FROM oxp_parent_activity WHERE id='oxpa_revalidate'",
        ).get()
        expect(final?.last_seen_at).toBe(1000)
        const change=target.query<{event_revision:number;projection_revision:number},[]>(
          "SELECT event_revision,projection_revision FROM oxp_ledger_change_sequence WHERE id=1",
        ).get()
        expect(change?.event_revision).toBe(first?.event_revision)
        expect(change?.projection_revision).toBe((first?.projection_revision??0)+2)
      }finally{target.close()}
      await expect(OxpLedgerOfflineCopy.verifyPrepared(f.expected,f.receipt))
        .rejects.toThrow("prepared private change sequence differs")
      expect(state(f.ledger)).toBe("prepared")
    }))

  test("P6.6 tampered prepared journal category is refused even with canonical SQL triggers restored, correct counters and byte-identical source tables",async()=>
    withFixture(async f=>{
      const db=new Sqlite(f.ledger,{create:false})
      try{
        const guard=OxpLedgerChangeJournalDDL.REVIEWED_DDL.find(x=>x.name==="oxp_change_journal_no_update")
        if(!guard)throw new Error("reviewed private journal trigger absent")
        const previous=db.query<{operation:string},[]>(
          "SELECT operation FROM oxp_ledger_change_journal WHERE seq=1",
        ).get()
        expect(previous?.operation).toBe("insert")
        db.exec("DROP TRIGGER oxp_change_journal_no_update")
        db.exec("UPDATE oxp_ledger_change_journal SET operation='delete' WHERE seq=1")
        db.exec(guard.sql)
        const current=db.query<{operation:string},[]>(
          "SELECT operation FROM oxp_ledger_change_journal WHERE seq=1",
        ).get()
        expect(current?.operation).toBe("delete")
      }finally{db.close()}
      await expect(OxpLedgerOfflineCopy.verifyPrepared(f.expected,f.receipt))
        .rejects.toThrow("prepared original-history journal diverged")
      expect(state(f.ledger)).toBe("prepared")
    }))

  test("refuses an altered or mismatched copy receipt", async () =>
    withFixture(async (f) => {
      await expect(OxpLedgerOfflineCopy.verifyPrepared(f.expected, {
        ...f.receipt,
        receiptDigest: "00".repeat(32),
      })).rejects.toThrow()
      expect(state(f.ledger)).toBe("prepared")
    }))

  test("refuses a generation already activated by another actor", async () =>
    withFixture(async (f) => {
      const db = new Sqlite(f.ledger, { create: false })
      db.exec("UPDATE oxp_ledger_generation SET state='active', activated_at=2000 WHERE id=1")
      db.close()
      await expect(OxpLedgerOfflineCopy.verifyPrepared(f.expected, f.receipt)).rejects.toThrow()
      expect(state(f.ledger)).toBe("active")
    }))

  test("refuses an outstanding native source writer lock rather than certifying stale history", async () =>
    withFixture(async (f) => {
      const db = new Sqlite(f.main, { create: false })
      db.exec("PRAGMA busy_timeout=0")
      db.exec("BEGIN IMMEDIATE")
      try {
        await expect(OxpLedgerOfflineCopy.verifyPrepared(f.expected, f.receipt)).rejects.toThrow()
      } finally {
        db.exec("ROLLBACK")
        db.close()
      }
      expect(state(f.ledger)).toBe("prepared")
    }))
})
