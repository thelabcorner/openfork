import { describe, expect, test } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerOfflineCopy } from "@opencode-ai/core/oxp-activity/ledger-offline-copy"
import { OxpLedgerMigrationPlan } from "@opencode-ai/core/oxp-activity/ledger-migration-plan"
import { phaseEventID } from "@opencode-ai/core/oxp-activity/history-event-id"

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-copy-adversary-"))
  const main = join(dir, "native.db")
  const ledger = OxpLedger.filename(main)
  for (const path of [main, ledger]) {
    const db = new Native(path, { create: true })
    db.exec("PRAGMA journal_mode=WAL")
    for (const statement of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(statement.sql)
    db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES (1,0,3)")
    db.close()
  }
  const canonicalMainFilename = await realpath(main)
  const expected = { canonicalMainFilename, generation: 1, manifestDigest: "bc".repeat(32) }
  const target = new Native(ledger, { create: false })
  for (const statement of OxpLedgerDispatch.REVIEWED_DDL) target.exec(statement.sql)
  target.exec(OxpLedgerGeneration.MIGRATION_DDL)
  target
    .query(
      "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at) VALUES(1,1,1,?,?,'prepared',1000)",
    )
    .run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  target.close()
  return {
    main,
    ledger,
    expected,
    cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }),
  }
}

describe("offline OXP migration adversarial fences", () => {

  test("P6.5 prepared destination previously used then fully erased is NOT fresh even with zero invocations/retired IDs",async()=>{
    const f=await fixture()
    try{
      const target=new Native(f.ledger,{create:false})
      try{
        target.exec("BEGIN IMMEDIATE")
        target.exec("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES('oxpa_p65_erased',1000,1000)")
        target.exec("DELETE FROM oxp_parent_activity WHERE id='oxpa_p65_erased'")
        target.exec("COMMIT")
        expect(target.query<{n:number},[]>("SELECT count(*) AS n FROM oxp_parent_activity").get()?.n).toBe(0)
        expect(target.query<{n:number},[]>("SELECT count(*) AS n FROM oxp_invocation").get()?.n).toBe(0)
        const revision=target.query<{projection_revision:number},[]>(
          "SELECT projection_revision FROM oxp_ledger_change_sequence WHERE id=1",
        ).get()
        expect(revision?.projection_revision).toBe(2)
      }finally{target.close()}
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected))
        .rejects.toThrow("prepared private change sequence already used")
      const check=new Native(f.ledger,{readonly:true})
      try{
        expect(check.query<{state:string},[]>("SELECT state FROM oxp_ledger_generation").get()?.state).toBe("prepared")
      }finally{check.close()}
    }finally{await f.cleanup()}
  })

  test("prepared target with an erased prior invocation ID is NOT a fresh migration destination", async () => {
    const f = await fixture()
    try {
      const target = new Native(f.ledger, { create: false })
      target.exec("INSERT INTO oxp_ledger_retired_invocation(invocation_id) VALUES('oxpi_prior_deleted')")
      target.close()
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("prior retired invocation IDs")
      const probe = new Native(f.ledger, { readonly: true })
      try {
        expect(probe.query<{ state: string }, []>(
          "SELECT state FROM oxp_ledger_generation",
        ).get()?.state).toBe("prepared")
        expect(probe.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oxp_invocation").get()?.n).toBe(0)
        expect(probe.query<{ invocation_id: string }, []>(
          "SELECT invocation_id FROM oxp_ledger_retired_invocation",
        ).get()?.invocation_id).toBe("oxpi_prior_deleted")
      } finally { probe.close() }
    } finally { await f.cleanup() }
  })

  test("source WAL writer busy => refuse instantly; target remains prepared, no partial rows", async () => {
    const f = await fixture()
    const owner = new Native(f.main, { create: false })
    try {
      owner.exec("BEGIN IMMEDIATE")
      owner.exec("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES ('oxpa_busy',1000,1000)")
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow()
      const target = new Native(f.ledger, { readonly: true })
      expect(
        target.query<{ count: number }, []>("SELECT count(*) AS count FROM oxp_parent_activity").get()?.count,
      ).toBe(0)
      expect(target.query<{ state: string }, []>("SELECT state FROM oxp_ledger_generation").get()?.state).toBe(
        "prepared",
      )
      target.close()
    } finally {
      try {
        owner.exec("ROLLBACK")
      } catch {}
      owner.close()
      await f.cleanup()
    }
  })

  test("unknown OXP event version fails before copying; cannot silently drop an unrecognized history event", async () => {
    const f = await fixture()
    try {
      const source = new Native(f.main, { create: false })
      source.exec("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES ('oxpa_unknown',1000,1000)")
      source.exec("INSERT INTO event_sequence(aggregate_id,seq) VALUES ('oxpa_unknown',1)")
      source.exec(
        "INSERT INTO event(id,aggregate_id,seq,type,data) VALUES ('ev_unknown','oxpa_unknown',1,'oxpHistory.unreviewed.99','{}')",
      )
      source.close()
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("unsupported original OXP")
    } finally {
      await f.cleanup()
    }
  })

  test("history-shaped event on a foreign Session aggregate does NOT authorize copying native Session history", async () => {
    const f = await fixture()
    try {
      const source = new Native(f.main, { create: false })
      source.query("INSERT INTO event_sequence(aggregate_id,seq) VALUES('ses_native_private',1)").run()
      source
        .query("INSERT INTO event(id,aggregate_id,seq,type,data) VALUES('ev_fake','ses_native_private',1,?,'{}')")
        .run(OxpLedgerMigrationPlan.HISTORY_TYPES[0]!)
      source.close()
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("no authorized parent activity")
    } finally {
      await f.cleanup()
    }
  })

  test("a deterministic admitted ID paired with a settled event type cannot authorize history migration", async () => {
    const f = await fixture()
    try {
      const source = new Native(f.main, { create: false })
      const activity = "oxpa_phase_mismatch"
      const invocation = "oxpi_phase_mismatch"
      source.query("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES (?,1000,1000)").run(activity)
      source
        .query(
          "INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,time_started) VALUES (?,?,'old-host','augmentation','read',1000)",
        )
        .run(invocation, activity)
      source.query("INSERT INTO event_sequence(aggregate_id,seq) VALUES (?,1)").run(activity)
      source
        .query("INSERT INTO event(id,aggregate_id,seq,type,data) VALUES (?,?,1,?,'{}')")
        .run(String(phaseEventID(invocation, "admitted")), activity, OxpLedgerMigrationPlan.PHASE_TYPES.settled[0]!)
      source
        .query("INSERT INTO oxp_history_payload(invocation_id,activity_id,admitted_seq) VALUES (?,?,1)")
        .run(invocation, activity)
      source.close()
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("original phase event")
      const target = new Native(f.ledger, { readonly: true })
      expect(target.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM event").get()?.count).toBe(0)
      target.close()
    } finally {
      await f.cleanup()
    }
  })

  test("pending canonical OXP outbox prevents migration from looking complete", async () => {
    const f = await fixture()
    try {
      const source = new Native(f.main, { create: false })
      source.exec("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES('oxpa_pending',1000,1000)")
      source.exec(
        "INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,time_started) VALUES('oxpi_pending','oxpa_pending','old-host','augmentation','read',1000)",
      )
      const bytes = Buffer.from("p")
      const digest = createHash("sha256").update(bytes).digest("hex")
      source
        .query(
          "INSERT INTO oxp_history_outbox(activity_id,invocation_id,kind,event_id,event_type,event_version,payload_digest,payload_bytes,payload_storage,payload_inline,status,created_at) VALUES('oxpa_pending','oxpi_pending','admitted','ev_pending',?,1,?,1,'inline',?,'pending',1000)",
        )
        .run(OxpLedgerMigrationPlan.HISTORY_TYPES[0]!, digest, bytes)
      source.close()
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("pending/quarantined")
    } finally {
      await f.cleanup()
    }
  })

  test("target trigger drift and stale external generation always fail closed", async () => {
    const f = await fixture()
    try {
      const target = new Native(f.ledger, { create: false })
      const trigger = OxpLedgerSchema.reviewedSnapshot().statements.find((row) => row.kind === "trigger")!
      target.exec(`DROP TRIGGER "${trigger.name}"`)
      target.close()
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("target schema differs")
      await expect(OxpLedgerOfflineCopy.copyPrepared({ ...f.expected, generation: 2 })).rejects.toThrow(
        "target schema differs",
      )
    } finally {
      await f.cleanup()
    }
  })
})
