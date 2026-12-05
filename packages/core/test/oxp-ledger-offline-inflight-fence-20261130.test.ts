import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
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

/**
 * The P5 copier must not carry an in-flight legacy invocation across the
 * generation boundary merely because its admitted EventV2 history is valid.
 * These tests touch disposable WALs only, never a user's SQLite database.
 */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-offline-inflight-"))
  const main = join(dir, "native.db")
  const ledger = OxpLedger.filename(main)
  for (const file of [main, ledger]) {
    const db = new Sqlite(file, { create: true })
    db.exec("PRAGMA journal_mode=WAL")
    for (const item of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(item.sql)
    db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
    db.close()
  }
  const canonicalMainFilename = await realpath(main)
  const expected = { canonicalMainFilename, generation: 41, manifestDigest: "ce".repeat(32) }
  const target = new Sqlite(ledger, { create: false })
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) target.exec(item.sql)
  target.exec(OxpLedgerGeneration.MIGRATION_DDL)
  target.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at) VALUES(1,1,41,?,?,'prepared',1000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  target.close()

  const activity = "oxpa_offline_inflight"
  const invocation = "oxpi_offline_inflight"
  const source = new Sqlite(main, { create: false })
  source.query("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES(?,1000,1000)").run(activity)
  source.query(
    "INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,time_started) VALUES(?,?,'legacy-host','augmentation','read',1000)",
  ).run(invocation, activity)
  source.query("INSERT INTO event_sequence(aggregate_id,seq) VALUES(?,1)").run(activity)
  const admitted = {
    activityID: activity,
    invocationID: invocation,
    hostRunID: "legacy-host",
    plane: "augmentation",
    tool: "read",
    startedAt: 1000,
    request: { action: "read" },
  }
  source.query("INSERT INTO event(id,aggregate_id,seq,type,data) VALUES(?,?,1,?,?)").run(
    String(phaseEventID(invocation as never, "admitted")),
    activity,
    OxpLedgerMigrationPlan.PHASE_TYPES.admitted[0]!,
    JSON.stringify(admitted),
  )
  source.query(
    "INSERT INTO oxp_history_payload(invocation_id,activity_id,admitted_seq) VALUES(?,?,1)",
  ).run(invocation, activity)
  source.close()

  return {
    main, ledger, expected,
    cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }),
  }
}

function preparedStillEmpty(file: string) {
  const db = new Sqlite(file, { readonly: true })
  try {
    expect(db.query<{ count: number }, []>("SELECT count(*) AS count FROM event").get()?.count).toBe(0)
    expect(db.query<{ state: string }, []>("SELECT state FROM oxp_ledger_generation WHERE id=1").get()?.state)
      .toBe("prepared")
  } finally {
    db.close()
  }
}

describe("P5 offline legacy invocation quiescence fence", () => {
  test("refuses an authentic admitted EventV2 invocation still running", async () => {
    const f = await fixture()
    try {
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("unsettled legacy OXP invocation")
      preparedStillEmpty(f.ledger)
    } finally {
      await f.cleanup()
    }
  })

  test("refuses a terminal status without a completion timestamp", async () => {
    const f = await fixture()
    try {
      const source = new Sqlite(f.main, { create: false })
      source.exec("UPDATE oxp_invocation SET status='success' WHERE id='oxpi_offline_inflight'")
      source.close()
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("unsettled legacy OXP invocation")
      preparedStillEmpty(f.ledger)
    } finally {
      await f.cleanup()
    }
  })

  test("refuses an unknown legacy status even if a completion timestamp is present", async () => {
    const f = await fixture()
    try {
      const source = new Sqlite(f.main, { create: false })
      source.exec("UPDATE oxp_invocation SET status='unrecognized',time_completed=1001 WHERE id='oxpi_offline_inflight'")
      source.close()
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("unsettled legacy OXP invocation")
      preparedStillEmpty(f.ledger)
    } finally {
      await f.cleanup()
    }
  })

  test("refuses a terminal completion timestamp earlier than admission", async () => {
    const f = await fixture()
    try {
      const source = new Sqlite(f.main, { create: false })
      source.exec("UPDATE oxp_invocation SET status='success',time_completed=999 WHERE id='oxpi_offline_inflight'")
      source.close()
      await expect(OxpLedgerOfflineCopy.copyPrepared(f.expected)).rejects.toThrow("unsettled legacy OXP invocation")
      preparedStillEmpty(f.ledger)
    } finally {
      await f.cleanup()
    }
  })

  test("preserves a finished legacy invocation whose optional settled EventV2 phase was never written", async () => {
    const f = await fixture()
    try {
      const source = new Sqlite(f.main, { create: false })
      source.exec("UPDATE oxp_invocation SET status='success',time_completed=1001 WHERE id='oxpi_offline_inflight'")
      source.close()
      const receipt = await OxpLedgerOfflineCopy.copyPrepared(f.expected)
      expect(receipt.cutoverAuthorized).toBe(false)
      expect(receipt.historicalPhaseProof).toMatchObject({ admitted: 1, settled: 0 })
      const target = new Sqlite(f.ledger, { readonly: true })
      try {
        expect(target.query<{ status: string }, []>("SELECT status FROM oxp_invocation").get()?.status)
          .toBe("success")
        expect(target.query<{ admitted_seq: number; settled_seq: number | null }, []>(
          "SELECT admitted_seq,settled_seq FROM oxp_history_payload",
        ).get()).toEqual({ admitted_seq: 1, settled_seq: null })
        expect(target.query<{ state: string }, []>("SELECT state FROM oxp_ledger_generation").get()?.state)
          .toBe("prepared")
      } finally {
        target.close()
      }
    } finally {
      await f.cleanup()
    }
  })
})
