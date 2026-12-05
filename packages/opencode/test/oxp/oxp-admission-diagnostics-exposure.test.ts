import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Semaphore } from "effect"
import { makeSqlitePermitTracker } from "@opencode-ai/core/database/sqlite-permit-tracker"
import { sqliteFingerprint } from "@opencode-ai/core/database/sqlite-query-forensics"
import { OxpAdmissionDiagnostics } from "@/oxp/admission-diagnostics"
import { OxpDiagnostics } from "@/oxp/diagnostics"
import { OxpParentToolEpoch } from "@/oxp/parent-tool-epoch"
import { diagnosticsReport } from "@/oxp/server"

const PHASES = ["prepare", "activityTransaction", "links", "historyAdmission", "beginTotal", "settleTotal"] as const
const COUNTERS = [
  "beginCalls",
  "beginSuccess",
  "beginFailure",
  "admissionFailure",
  "linkFailure",
  "historyFailure",
  "settleCalls",
  "settleFailure",
  "deadlineExceeded",
  "lateSuccess",
] as const
const DEADLINES = ["admissionDeadlineMs", "optionalWriteDeadlineMs", "lateSuccess", "deadlineExceeded"] as const
const LATENCY_KEYS = ["count", "meanMs", "p50UpperMs", "p95UpperMs", "p99UpperMs", "maxMs"] as const

const report = () =>
  diagnosticsReport({
    incidents: [],
    latency: undefined,
    parentToolObservation: OxpParentToolEpoch.makeTracker().stats(),
  })

describe("OXP explicit diagnostics admission phases", () => {
  test("exposes the fixed-cardinality admission snapshot inside the authorized diagnostics report", () => {
    const result = report()
    expect("admissionPhases" in result).toBe(true)
    expect(Object.keys(result).sort()).toEqual(
      ["admissionPhases", "capacity", "incidents", "latency", "note", "parentToolObservation", "retained", "sqlitePermitOwners"].sort(),
    )

    const snapshot = result.admissionPhases
    expect(Object.keys(snapshot).sort()).toEqual(["counters", "deadlines", "phases"].sort())
    expect(Object.keys(snapshot.deadlines).sort()).toEqual([...DEADLINES].sort())
    expect(Object.keys(snapshot.counters).sort()).toEqual([...COUNTERS].sort())
    expect(Object.keys(snapshot.phases).sort()).toEqual([...PHASES].sort())

    for (const phase of PHASES) {
      const value = snapshot.phases[phase]
      expect(Object.keys(value).every((key) => (LATENCY_KEYS as readonly string[]).includes(key))).toBe(true)
      expect(typeof value.count).toBe("number")
      expect(Number.isSafeInteger(value.count)).toBe(true)
    }
    for (const counter of COUNTERS) {
      expect(Number.isSafeInteger(snapshot.counters[counter])).toBe(true)
      expect(snapshot.counters[counter]).toBeGreaterThanOrEqual(0)
    }
    expect(snapshot.deadlines.admissionDeadlineMs).toBe(OxpAdmissionDiagnostics.ADMISSION_DEADLINE_MS)
    expect(snapshot.deadlines.optionalWriteDeadlineMs).toBe(650)
    expect(Number.isSafeInteger(snapshot.deadlines.deadlineExceeded)).toBe(true)
    expect(Number.isSafeInteger(snapshot.deadlines.lateSuccess)).toBe(true)
    expect(Object.keys(result.sqlitePermitOwners).sort()).toEqual(
      ["capacity", "contended", "omitted", "owners", "tracked"],
    )
    expect(result.sqlitePermitOwners.capacity).toBe(12)
  })

  test("retains zero request data, identities, paths or SQL text and stays byte-bounded", () => {
    const snapshot = report().admissionPhases
    const serialized = JSON.stringify(snapshot)
    // The snapshot is aggregate-only: identifiers, arguments, filesystem
    // paths, prompts and SQL text cannot appear even after future edits.
    expect(serialized).not.toMatch(/ses_[A-Za-z0-9]|msg_[A-Za-z0-9]|PRT_|wrk_[A-Za-z0-9]/)
    expect(serialized).not.toMatch(/openfork_[a-z_]+/i)
    expect(serialized).not.toMatch(/[A-Za-z]:[\\/]/)
    expect(serialized).not.toMatch(/sqlite_busy|select\s+\*|begin\s+immediate|journal_mode\s*=/i)
    expect(serialized).not.toMatch(/"(?:args|arguments|path|command|prompt|token|secret|authorization)"/i)
    // Fixed six phases, ten counters and three deadline scalars: the report
    // cannot grow with calls, Sessions, tools or uptime.
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(4096)
  })

  test("reflects one phase observation without widening the fixed key set", () => {
    const before = report().admissionPhases.phases.prepare.count
    OxpAdmissionDiagnostics.observe("prepare", 12.5)
    const after = report().admissionPhases
    expect(after.phases.prepare.count).toBe(before + 1)
    expect(Object.keys(after.phases).sort()).toEqual([...PHASES].sort())
    expect(Object.keys(after.counters).sort()).toEqual([...COUNTERS].sort())
  })

  test("records the ACTUAL waiting native SQLite owner inside an OXP activity timeout incident, before it releases", async () => {
    let recorded: OxpDiagnostics.Incident | undefined
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const permit = makeSqlitePermitTracker(yield* Semaphore.make(1), 400, "primary", {
        worker: () => "workerStage=executing workerSql=query workerPending=4",
      })
      yield* permit.take
      const sql = "SELECT private_secret FROM sensitive_session WHERE id = ?"
      const endStatement = permit.statement(sql, "SessionHistory.historyPage")
      const follower = yield* Effect.forkScoped(permit.take)
      yield* Effect.sleep("20 millis")
      const current = report().sqlitePermitOwners
      expect(current.contended).toBeGreaterThanOrEqual(1)
      const source = current.owners.find((x) => x.sqlFingerprint === sqliteFingerprint(sql))
      expect(source).toBeDefined()
      expect(source).toMatchObject({
        lane: "primary", sqlClass: "SELECT", sqlOrigin: "Session",
        pendingWaiters: 1, workerStage: "executing", workerPending: 4,
      })
      recorded = OxpDiagnostics.record({
        phase: "activity_recording",
        activityOperation: "settle",
        cause: new Error("simulated OXP_ACTIVITY_TIMEOUT with private tool payload"),
      })
      const captured = recorded.sqlitePermitOwners?.owners.find((x) => x.connection === source?.connection)
      expect(captured?.sqlFingerprint).toBe(sqliteFingerprint(sql))
      expect(captured?.ownerFiber).toBe(source?.ownerFiber)
      expect(captured?.heldMs).toBeGreaterThanOrEqual(15)
      endStatement()
      yield* Fiber.interrupt(follower)
      yield* permit.release
    })))
    expect(recorded?.sqlitePermitOwners?.owners.some((x) => x.sqlClass === "SELECT")).toBe(true)
    expect(report().sqlitePermitOwners.owners.some((x) =>
      x.connection === recorded?.sqlitePermitOwners?.owners[0]?.connection,
    )).toBe(false)
    const stored = OxpDiagnostics.list({ id: recorded!.id })[0]
    expect(stored?.sqlitePermitOwners).toEqual(recorded?.sqlitePermitOwners)
    const encoded = JSON.stringify(stored?.sqlitePermitOwners)
    expect(encoded).not.toMatch(/private_secret|sensitive_session|private tool payload|sessionID|id =/i)
    expect(Buffer.byteLength(encoded)).toBeLessThan(2200)
  }, 5_000)
})
