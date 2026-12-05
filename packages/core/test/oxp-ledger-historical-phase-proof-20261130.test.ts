import { describe, expect, test } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { createHash } from "node:crypto"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerHistoryProof } from "@opencode-ai/core/oxp-activity/ledger-history-proof"
import { OxpLedgerMigrationPlan } from "@opencode-ai/core/oxp-activity/ledger-migration-plan"
import { OxpHistoryEnvelope } from "@opencode-ai/core/oxp-activity/history-envelope"
import { prepareEventPayload } from "@opencode-ai/core/event-payload"

const activityID = "oxpa_verified_legacy"
const invocationID = "oxpi_verified_legacy"
const hostRunID = "historical-binary"
const admission = (overrides: Record<string, unknown> = {}) => ({
  ...OxpHistoryEnvelope.admittedData(
    {
      activityID: activityID as never,
      invocationID: invocationID as never,
      hostRunID,
      plane: "augmentation",
      tool: "read",
      action: "read",
      rootID: "legitimate-root",
      turnKind: "attributed",
      request: { original: "read-only history request" },
    },
    1000,
  ),
  ...overrides,
})
const settlement = () =>
  OxpHistoryEnvelope.settledData(
    {
      activityID: activityID as never,
      invocationID: invocationID as never,
      status: "success",
      outcome: { original: "verified result" },
    },
    2000,
  )

function fixture() {
  const db = new Native(":memory:")
  for (const entry of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(entry.sql)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.query("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES(?,1000,1000)").run(activityID)
  db.query(
    "INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,action,root_id,status,time_started) VALUES (?,?,?,'augmentation','read','read','legitimate-root','success',1000)",
  ).run(invocationID, activityID, hostRunID)
  db.query("INSERT INTO event_sequence(aggregate_id,seq) VALUES (?,1)").run(activityID)
  db.query("INSERT INTO oxp_history_payload(invocation_id,activity_id,admitted_seq) VALUES (?,?,1)").run(
    invocationID,
    activityID,
  )
  const phaseType = OxpLedgerMigrationPlan.PHASE_TYPES.admitted[0]!
  const addEvent = (id: string, seq: number, type: string, body: unknown) =>
    db
      .query("INSERT INTO event(id,aggregate_id,seq,type,data) VALUES (?,?,?,?,?)")
      .run(id, activityID, seq, type, JSON.stringify(body))
  addEvent("evt_random_historical_admission", 1, phaseType, admission())
  return { db, addEvent }
}

describe("offline legacy EventV2 identity proof (no production DB)", () => {
  test("random admitted and settled IDs prove typed invocation, ownership and phase pointers", () => {
    const f = fixture()
    try {
      const { db, addEvent } = f
      db.query("UPDATE oxp_history_payload SET settled_seq=2 WHERE invocation_id=?").run(invocationID)
      db.query("UPDATE event_sequence SET seq=2 WHERE aggregate_id=?").run(activityID)
      addEvent("evt_random_historical_settlement", 2, OxpLedgerMigrationPlan.PHASE_TYPES.settled[0]!, settlement())
      expect(OxpLedgerHistoryProof.verify(db)).toEqual({
        admitted: 1,
        settled: 1,
        progress: 0,
        historicalRandomPhases: 2,
      })
    } finally {
      f.db.close()
    }
  })

  test("a forged or shifted original phase cannot be migrated on the strength of its event ID or pointer", () => {
    const f = fixture()
    try {
      const { db } = f
      db.query("UPDATE event SET data=? WHERE seq=1").run(JSON.stringify(admission({ invocationID: "oxpi_foreign" })))
      expect(() => OxpLedgerHistoryProof.verify(db)).toThrow("does not belong")
      db.query("UPDATE event SET data=? WHERE seq=1").run(JSON.stringify(admission({ tool: "write" })))
      expect(() => OxpLedgerHistoryProof.verify(db)).toThrow("metadata disagrees")
      db.query("UPDATE event SET data=? WHERE seq=1").run(JSON.stringify(admission()))
      db.query("UPDATE event_sequence SET seq=2 WHERE aggregate_id=?").run(activityID)
      f.addEvent("evt_duplicate_admitted_phase", 2, OxpLedgerMigrationPlan.PHASE_TYPES.admitted[0]!, admission())
      expect(() => OxpLedgerHistoryProof.verify(db)).toThrow(/duplicate|pointer/)
    } finally {
      f.db.close()
    }
  })

  test("legacy random ID with staged jumbo payload is SHA/checkpoint verified; one tampered chunk rejects", () => {
    const f = fixture()
    try {
      const { db } = f
      const data = admission({ request: { huge: "data-🧠".repeat(90_000) } })
      const staged = prepareEventPayload(JSON.stringify(data))
      expect(staged).toBeDefined()
      db.query(
        "INSERT INTO event_payload_meta(payload_id,chunk_count,refs,time_touched,state,content_sha256,content_bytes) VALUES (?,?,1,1000,'ready',?,?)",
      ).run(staged!.payloadID, staged!.chunks.length, staged!.payloadID, staged!.contentBytes)
      const insert = db.query(
        "INSERT INTO event_payload_chunk(payload_id,chunk_index,text,time_created) VALUES (?,?,?,1000)",
      )
      for (let i = 0; i < staged!.chunks.length; i++) insert.run(staged!.payloadID, i, staged!.chunks[i]!)
      db.query("UPDATE event SET data=? WHERE seq=1").run(
        JSON.stringify({ $eventPayload: { id: staged!.payloadID, count: staged!.chunks.length } }),
      )
      expect(OxpLedgerHistoryProof.verify(db).historicalRandomPhases).toBe(1)
      db.query("UPDATE event_payload_chunk SET text=text || 'forged' WHERE payload_id=? AND chunk_index=0").run(
        staged!.payloadID,
      )
      expect(() => OxpLedgerHistoryProof.verify(db)).toThrow("digest or canonical")
    } finally {
      f.db.close()
    }
  })

  test("sealed random-ID history verifies original compressed/raw event_value SHA; corruption fails closed", () => {
    const f = fixture()
    try {
      const { db } = f
      const json = JSON.stringify(admission({ request: { sealed: true } }))
      const bytes = Buffer.from(json)
      const digest = createHash("sha256").update(bytes).digest("hex")
      db.query(
        "INSERT INTO event_value(aggregate_id,value_id,sha256,raw_len,bytes,refs,time_promoted) VALUES (?, 'sealed_1', ?,?,?,1,1000)",
      ).run(activityID, digest, bytes.byteLength, bytes)
      db.query("UPDATE event SET data=? WHERE seq=1").run(JSON.stringify({ $cdbRef: "sealed_1" }))
      expect(OxpLedgerHistoryProof.verify(db).admitted).toBe(1)
      db.query("UPDATE event_value SET sha256=? WHERE value_id='sealed_1'").run("a".repeat(64))
      expect(() => OxpLedgerHistoryProof.verify(db)).toThrow("SHA or raw length")
    } finally {
      f.db.close()
    }
  })
})
