import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Semaphore } from "effect"
import { SqlitePermitObservations } from "@opencode-ai/core/database/sqlite-permit-observations"
import { makeSqlitePermitTracker } from "@opencode-ai/core/database/sqlite-permit-tracker"
import { sqliteFingerprint } from "@opencode-ai/core/database/sqlite-query-forensics"

describe("P7 in-memory SQLite permit owners for OXP history outage diagnosis", () => {
  test("captures real blocked owner + oldest in-flight statement + native worker stage without touching SQLite", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const permit = makeSqlitePermitTracker(yield* Semaphore.make(1), 500, "primary", {
        worker: () => "workerStage=executing workerSql=query workerPending=3",
      })
      yield* permit.take
      const sql = "SELECT hidden_token FROM secret_session WHERE session_key=?"
      const endOld = permit.statement(sql, "SessionSearch.search")
      const endNew = permit.statement("UPDATE private_table SET secret=?", "SessionSearch.search")
      const waiter = yield* Effect.forkScoped(permit.take)
      yield* Effect.sleep("15 millis")
      const current = SqlitePermitObservations.snapshot()
      const owner = current.owners.find((row) => row.sqlFingerprint === sqliteFingerprint(sql))
      expect(owner).toBeDefined()
      expect(current.contended).toBeGreaterThan(0)
      expect(owner?.lane).toBe("primary")
      expect(owner?.pendingWaiters).toBe(1)
      expect(owner?.ownerGeneration).toBe(1)
      expect(Number.isSafeInteger(owner?.ownerFiber)).toBe(true)
      expect(owner?.heldMs).toBeGreaterThanOrEqual(10)
      expect(owner?.sqlClass).toBe("SELECT")
      expect(owner?.sqlOrigin).toBe("Session")
      expect(owner?.sqlInFlight).toBe(2)
      expect(owner?.workerStage).toBe("executing")
      expect(owner?.workerPending).toBe(3)
      const evidence = JSON.stringify(owner)
      expect(evidence).not.toMatch(/hidden_token|secret_session|session_key|private_table|secret/i)
      endOld()
      const afterFirst = SqlitePermitObservations.snapshot()
      expect(afterFirst.owners.find((row) => row.connection === owner?.connection)?.sqlClass).toBe("UPDATE")
      endNew()
      yield* Fiber.interrupt(waiter)
      yield* permit.release
      expect(SqlitePermitObservations.snapshot().owners.some((row) => row.connection === owner?.connection))
        .toBe(false)
    })))
  }, 5_000)

  test("follows a permit handoff and then releases the registry entry after queued cancellation", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const permit = makeSqlitePermitTracker(yield* Semaphore.make(1), 1_000, "activity-admission")
      yield* permit.take
      const original = SqlitePermitObservations.snapshot().owners.find((row) => row.lane === "activity-admission")
      expect(original?.ownerGeneration).toBe(1)
      const obtained = yield* Deferred.make<void>()
      const free = yield* Deferred.make<void>()
      const second = yield* Effect.forkScoped(Effect.gen(function* () {
        yield* permit.take
        yield* Deferred.succeed(obtained, undefined)
        yield* Deferred.await(free)
        yield* permit.release
      }))
      const later = yield* Effect.forkScoped(permit.take)
      yield* Effect.sleep("12 millis")
      yield* permit.release
      yield* Deferred.await(obtained)
      const next = SqlitePermitObservations.snapshot().owners.find(
        (row) => row.connection === original?.connection,
      )
      expect(next?.ownerGeneration).toBe(2)
      expect(next?.ownerFiber).not.toBe(original?.ownerFiber)
      expect(next?.pendingWaiters).toBe(1)
      yield* Fiber.interrupt(later)
      yield* Deferred.succeed(free, undefined)
      yield* Fiber.join(second)
      expect(SqlitePermitObservations.snapshot().owners.some(
        (row) => row.connection === original?.connection,
      )).toBe(false)
    }).pipe(Effect.timeout("2 seconds"))))
  }, 4_000)

  test("forbids paths, arbitrary origins, SQL or malformed worker fields even if a probe is hostile", () => {
    const stop = SqlitePermitObservations.register(() => ({
      lane: "C:\\Home\\secret_project\\db.sqlite",
      ownerGeneration: 4,
      ownerFiber: 99,
      heldMs: 1400,
      permitWaitMs: 20,
      pendingWaiters: 8,
      sqlClass: "SELECT secret FROM users",
      sqlMs: 710,
      sqlFingerprint: "session_private_token",
      sqlOrigin: "SessionPrivateCustomerName.custom.secret_session_path",
      sqlInFlight: 123,
      idleMs: 0,
      worker: "workerStage=executing workerPending=5 sqlText='password=secret' /private/root",
    }))
    try {
      const snapshot = SqlitePermitObservations.snapshot()
      const owner = snapshot.owners.find((value) => value.ownerFiber === 99)
      expect(owner).toMatchObject({
        lane: "other",
        sqlClass: "OTHER",
        sqlFingerprint: "none",
        sqlOrigin: "Session",
        workerStage: "executing",
        workerPending: 5,
        pendingWaiters: 8,
      })
      const encoded = JSON.stringify(snapshot)
      expect(encoded).not.toContain("secret")
      expect(encoded).not.toContain("private")
      expect(encoded).not.toContain("password")
      expect(encoded).not.toContain("Home")
      expect(encoded).not.toContain("PrivateCustomerName")
    } finally { stop() }
    expect(SqlitePermitObservations.snapshot().owners.some((value) => value.ownerFiber === 99))
      .toBe(false)
  })

  test("caps output even under 24 active connection handles and ignores throwing probes", () => {
    const closers: Array<() => void> = []
    try {
      for (let i = 0; i < 24; i++) {
        closers.push(SqlitePermitObservations.register(() => ({
          lane: "control", ownerGeneration: i + 1,
          ownerFiber: 2000 + i, heldMs: 100 + i, pendingWaiters: i % 2,
          sqlClass: "TRANSACTION", sqlFingerprint: "12abcdef", sqlOrigin: "Database.begin",
        })))
      }
      closers.push(SqlitePermitObservations.register(() => { throw new Error("private-value") }))
      const snapshot = SqlitePermitObservations.snapshot(3)
      expect(snapshot.capacity).toBe(3)
      expect(snapshot.tracked).toBeGreaterThanOrEqual(24)
      expect(snapshot.omitted).toBeGreaterThanOrEqual(21)
      expect(snapshot.owners).toHaveLength(3)
      expect(snapshot.owners.every((x) => x.pendingWaiters === 1)).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(1600)
      expect(JSON.stringify(snapshot)).not.toContain("private-value")
    } finally { for (const close of closers) close() }
    expect(SqlitePermitObservations.snapshot().owners.some((value) => (value.ownerFiber ?? 0) >= 2000))
      .toBe(false)
  })

  test("a crashed worker-stage probe cannot erase a held SQLite owner from OXP diagnostics", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const permit = makeSqlitePermitTracker(yield* Semaphore.make(1), 200, "activity", {
        worker: () => { throw new Error("worker has exited with private stack") },
      })
      yield* permit.take
      const done = permit.statement("BEGIN IMMEDIATE", "OxpActivity.begin")
      try {
        const report = SqlitePermitObservations.snapshot()
        const found = report.owners.find((x) => x.lane === "activity")
        expect(found?.sqlClass).toBe("TRANSACTION")
        expect(found?.sqlOrigin).toBe("Oxp")
        expect(found?.workerStage).toBe("unknown")
        expect(JSON.stringify(found)).not.toContain("private stack")
      } finally {
        done()
        yield* permit.release
      }
    }))
  })
})
