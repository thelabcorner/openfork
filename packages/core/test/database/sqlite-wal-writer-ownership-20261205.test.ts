import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Deferred, Effect, Fiber, Semaphore } from "effect"
import * as Client from "effect/unstable/sql/SqlClient"
import { layer as nodeLayer } from "../../src/database/sqlite.node"
import { synchronousLayer } from "../../src/database/sqlite.bun"
import { layer as bunWorkerLayer } from "../../src/database/sqlite.bun-worker"
import { SqlitePermitObservations } from "../../src/database/sqlite-permit-observations"
import { makeSqlitePermitTracker } from "../../src/database/sqlite-permit-tracker"

/**
 * Real Node worker / real two-connection WAL arbitration; never the user's DB.
 *
 * A WAITING BEGIN IMMEDIATE is not the WAL writer. A positive writer label
 * must follow only an acknowledged successful BEGIN on another connection.
 * This test intentionally fails before ACK-derived instrumentation exists.
 */
test("live snapshot distinguishes ACKED local WAL writer from blocked BEGIN contender", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openfork-wal-writer-observer-"))
  const filename = join(dir, "probe.sqlite")
  try {
    const writerLayer = () => nodeLayer({ filename, permitLane: "control", checkpointOnClose: false, timeout: 75 })
    const waiterLayer = () => nodeLayer({ filename, permitLane: "activity-admission", checkpointOnClose: false, timeout: 75 })
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const client = yield* Client.SqlClient
        yield* client`CREATE TABLE writer_ownership_probe(id INTEGER PRIMARY KEY)`
      }).pipe(Effect.provide(writerLayer()))
      const hasWriter = yield* Deferred.make<void>()
      const releaseWriter = yield* Deferred.make<void>()
      const writer = yield* Effect.scoped(Effect.gen(function* () {
        const client = yield* Client.SqlClient
        const conn = yield* client.reserve
        yield* conn.executeUnprepared("BEGIN IMMEDIATE", [], undefined)
        yield* conn.executeUnprepared("INSERT INTO writer_ownership_probe VALUES (1)", [], undefined)
        yield* Deferred.succeed(hasWriter, undefined)
        yield* Deferred.await(releaseWriter)
        yield* conn.executeUnprepared("COMMIT", [], undefined)
      })).pipe(Effect.provide(writerLayer()), Effect.forkScoped)
      yield* Deferred.await(hasWriter)
      const contender = yield* Effect.scoped(Effect.gen(function* () {
        const client = yield* Client.SqlClient
        const conn = yield* client.reserve
        yield* conn.executeUnprepared("BEGIN IMMEDIATE", [], undefined)
        yield* conn.executeUnprepared("INSERT INTO writer_ownership_probe VALUES (2)", [], undefined)
        yield* conn.executeUnprepared("COMMIT", [], undefined)
      })).pipe(Effect.provide(waiterLayer()), Effect.forkScoped)
      yield* Effect.sleep("80 millis")
      const snapshot = SqlitePermitObservations.snapshot(12)
      const holder = snapshot.owners.find((x) => x.lane === "control")
      const waiting = snapshot.owners.find((x) => x.lane === "activity-admission")
      expect(holder).toBeDefined()
      expect(waiting).toBeDefined()
      expect(holder?.writerState).toBe("acked-immediate")
      expect((holder?.writerHeldMs ?? 0)).toBeGreaterThan(0)
      expect(waiting?.writerState).toBe("none")
      yield* Deferred.succeed(releaseWriter, undefined)
      yield* Fiber.join(writer)
      yield* Fiber.join(contender).pipe(Effect.timeout("6 seconds"))
      const final = SqlitePermitObservations.snapshot(12)
      expect(final.owners.some((x) => x.writerState === "acked-immediate")).toBe(false)
      const rows = yield* Effect.gen(function* () {
        const client = yield* Client.SqlClient
        return yield* client`SELECT id FROM writer_ownership_probe ORDER BY id`
      }).pipe(Effect.provide(writerLayer()))
      expect(rows).toEqual([{ id: 1 }, { id: 2 }])
    })))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}, 25_000)

test("synchronous Bun driver registers only acknowledged writer boundaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openfork-bun-writer-ack-"))
  const filename = join(dir, "test.sqlite")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const client = yield* Client.SqlClient
      const conn = yield* client.reserve
      yield* conn.executeUnprepared("BEGIN IMMEDIATE", [], undefined)
      const current = () => SqlitePermitObservations.snapshot().owners.find((x) => x.lane === "primary")
      expect(current()?.writerState).toBe("acked-immediate")
      yield* conn.executeUnprepared("COMMIT", [], undefined)
      expect(current()?.writerState).toBe("none")
    }).pipe(Effect.provide(synchronousLayer({
      filename, permitLane: "primary", checkpointOnClose: false,
    })))))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}, 15_000)

test("asynchronous Bun worker registers writer ACK without confusing waiting SQL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openfork-bunworker-writer-ack-"))
  const filename = join(dir, "test.sqlite")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const client = yield* Client.SqlClient
      const conn = yield* client.reserve
      yield* conn.executeUnprepared("BEGIN IMMEDIATE", [], undefined)
      const current = () => SqlitePermitObservations.snapshot().owners.find((x) => x.lane === "control")
      expect(current()?.writerState).toBe("acked-immediate")
      yield* conn.executeUnprepared("ROLLBACK", [], undefined)
      expect(current()?.writerState).toBe("none")
    }).pipe(Effect.provide(bunWorkerLayer({
      filename, permitLane: "control", checkpointOnClose: false,
    })))))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}, 20_000)

test("bounded OXP incident snapshots keep an ACKed local writer visible ahead of waiting permits", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const permit = makeSqlitePermitTracker(yield* Semaphore.make(1), 250, "control")
    yield* permit.take
    permit.statement("BEGIN IMMEDIATE")(true)
    const unregister = Array.from({ length: 18 }, () =>
      SqlitePermitObservations.register(() => ({
        lane: "scan-pool",
        pendingWaiters: 8,
        heldMs: 30_000,
        sqlClass: "TRANSACTION",
        sqlFingerprint: "58421454",
      })),
    )
    try {
      const snapshot = SqlitePermitObservations.snapshot(6)
      expect(snapshot.tracked).toBeGreaterThan(6)
      expect(snapshot.omitted).toBeGreaterThan(0)
      expect(snapshot.owners).toHaveLength(6)
      expect(snapshot.owners[0]?.lane).toBe("control")
      expect(snapshot.owners[0]?.writerState).toBe("acked-immediate")
      expect(snapshot.owners.slice(1).every((row) => row.writerState === "none")).toBe(true)
    } finally {
      for (const cancel of unregister) cancel()
      permit.statement("ROLLBACK")(true)
      yield* permit.release
    }
  }))
})

test("ACK state never fabricates a WAL writer from a waiting BEGIN or a lost COMMIT ACK", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const permit = makeSqlitePermitTracker(yield* Semaphore.make(1), 250, "control")
    yield* permit.take
    const current = () => SqlitePermitObservations.snapshot().owners.find((x) => x.lane === "control")
    expect(current()?.writerState).toBe("none")

    const refusedBegin = permit.statement("BEGIN IMMEDIATE")
    refusedBegin(false)
    expect(current()?.writerState).toBe("none")

    const acknowledgedBegin = permit.statement("BEGIN EXCLUSIVE")
    acknowledgedBegin(true)
    expect(current()?.writerState).toBe("acked-exclusive")
    yield* Effect.sleep("3 millis")
    expect(current()?.writerHeldMs).toBeGreaterThan(0)

    const unacknowledgedCommit = permit.statement("COMMIT")
    unacknowledgedCommit(false)
    expect(current()?.writerState).toBe("terminal-unknown")
    // The original terminal outcome is not inferable from a failed RPC.
    unacknowledgedCommit(true)
    expect(current()?.writerState).toBe("terminal-unknown")

    const acknowledgedRollback = permit.statement("ROLLBACK")
    acknowledgedRollback(true)
    expect(current()?.writerState).toBe("none")

    // Deferred BEGIN and an arbitrary DML callback do not prove a persistent
    // local WAL writer. Avoid false positive labels from autocommit statements.
    const deferredBegin = permit.statement("BEGIN DEFERRED")
    deferredBegin(true)
    const write = permit.statement("UPDATE t SET x = 1")
    write(true)
    expect(current()?.writerState).toBe("none")
    const done = permit.statement("ROLLBACK")
    done(true)
    yield* permit.release
    expect(current()).toBeUndefined()
  }))
})
