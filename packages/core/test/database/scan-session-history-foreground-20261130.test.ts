import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { makeLeasedReaderPool } from "../../src/database/scan-read-pool"

/**
 * P7 source-only proof of a concrete 30-second class of Session history stall.
 * With 2 configured readers, the shared bulk admission gate has capacity ONE.
 * An analytics snapshot can occupy that gate for its entire callback while
 * the other SQLite connection is physically free. If execution-critical
 * history accidentally takes the bulk gate, it waits for analytics to finish
 * (up to HISTORY_SCAN_ADMISSION_MS = 30_000) despite an idle reader.
 *
 * These are in-process, disposable semaphores; NOT installed ESPACK evidence.
 */
describe("P7 execution-critical canonical Session history reader admission", () => {
  test("queued timeline claims the next released reader ahead of older queued history, without aborting active snapshots", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const pool = yield* makeLeasedReaderPool(2, (slot) => Effect.succeed(slot), 500, 1)
      const enteredBulk = yield* Deferred.make<void>()
      const releaseBulk = yield* Deferred.make<void>()
      const bulk = yield* Effect.forkScoped(pool.withLease(() => Effect.gen(function* () {
        yield* Deferred.succeed(enteredBulk, undefined)
        yield* Deferred.await(releaseBulk)
      }), { workload: "analytics" }))
      yield* Deferred.await(enteredBulk)
      const enteredFirst = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      const first = yield* Effect.forkScoped(pool.withLease(() => Effect.gen(function* () {
        yield* Deferred.succeed(enteredFirst, undefined)
        yield* Deferred.await(releaseFirst)
      }), { workload: "session-history" }))
      yield* Deferred.await(enteredFirst)
      const order: string[] = []
      // This history waiter arrives before the interactive read. It is a
      // valid 250-ms transaction and must eventually complete, not preempt.
      const olderHistory = yield* Effect.forkScoped(pool.withLease(() =>
        Effect.sleep("220 millis").pipe(Effect.tap(() => Effect.sync(() => { order.push("history") }))),
        { workload: "session-history", admissionTimeoutMs: 750 },
      ))
      yield* Effect.sleep("15 millis")
      const timeline = yield* Effect.forkScoped(pool.withLease(() => Effect.sync(() => {
        order.push("timeline")
        return "visible"
      }), { workload: "interactive-timeline", admissionTimeoutMs: 120 }))
      yield* Effect.sleep("15 millis")
      yield* Deferred.succeed(releaseFirst, undefined)
      const outcome = yield* Fiber.await(timeline)
      // In the previous FIFO gate, the earlier history job always got the
      // freed slot first and the timeline hit its 120-ms admission deadline.
      expect(Exit.isSuccess(outcome)).toBe(true)
      if (Exit.isSuccess(outcome)) expect(outcome.value).toBe("visible")
      expect(order[0]).toBe("timeline")
      yield* Fiber.join(olderHistory)
      yield* Fiber.join(first)
      yield* Deferred.succeed(releaseBulk, undefined)
      yield* Fiber.join(bulk)
    }).pipe(Effect.timeout("4 seconds"))))
  }, 6_000)

  test("session-history reaches the idle reserved slot despite a held bulk analytics lease and older queued bulk", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const pool = yield* makeLeasedReaderPool(2, (slot) => Effect.succeed(slot), 75, 1)
      const entered = yield* Deferred.make<number>()
      const release = yield* Deferred.make<void>()
      const bulk = yield* Effect.forkScoped(pool.withLease((slot) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, slot)
          yield* Deferred.await(release)
        }), { workload: "analytics" }))
      const heldSlot = yield* Deferred.await(entered)
      let secondBulkEntered = false
      const older = yield* Effect.forkScoped(pool.withLease(() => Effect.sync(() => {
        secondBulkEntered = true
      }), { workload: "analytics", admissionTimeoutMs: 300 }))
      yield* Effect.sleep("10 millis")
      const start = performance.now()
      const historical = yield* Effect.exit(pool.withLease(
        (slot) => Effect.succeed(slot),
        { workload: "session-history", admissionTimeoutMs: 90 },
      ))
      expect(Exit.isSuccess(historical)).toBe(true)
      if (Exit.isSuccess(historical)) expect(historical.value).not.toBe(heldSlot)
      expect(performance.now() - start).toBeLessThan(150)
      expect(secondBulkEntered).toBe(false)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(bulk)
      expect(Exit.isSuccess(yield* Fiber.await(older))).toBe(true)
      expect(secondBulkEntered).toBe(true)
      expect(yield* pool.withLease((slot) => Effect.succeed(slot), { workload: "session-history" }))
        .toBeGreaterThanOrEqual(0)
    }).pipe(Effect.timeout("5 seconds"))))
  }, 8_000)

  test("background/default and context-recovery remain bulk: critical history borrowing cannot turn all scans into foreground", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const pool = yield* makeLeasedReaderPool(2, (slot) => Effect.succeed(slot), 40, 1)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const bulk = yield* Effect.forkScoped(pool.withLease(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }), { workload: "analytics" }))
      yield* Deferred.await(entered)
      for (const workload of ["context-recovery", "analytics"] as const) {
        const blocked = yield* Effect.exit(pool.withLease(
          () => Effect.succeed("should stay blocked"),
          { workload, admissionTimeoutMs: 35 },
        ))
        expect(Exit.isFailure(blocked)).toBe(true)
      }
      const unclassified = yield* Effect.exit(pool.withLease(
        () => Effect.succeed("unclassified should stay bulk"),
        { admissionTimeoutMs: 35 },
      ))
      expect(Exit.isFailure(unclassified)).toBe(true)
      const history = yield* pool.withLease((slot) => Effect.succeed(slot), {
        workload: "session-history", admissionTimeoutMs: 90,
      })
      expect(history).toBeGreaterThanOrEqual(0)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(bulk)
    }).pipe(Effect.timeout("5 seconds"))))
  }, 8_000)

  test("an interrupted execution-critical history taker does not leak a slot or relax the analytics reserve", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const pool = yield* makeLeasedReaderPool(2, (slot) => Effect.succeed(slot), 2_000, 1)
      const bothEntered = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const release = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const holders = yield* Effect.forEach([0, 1], (index) => Effect.forkScoped(pool.withLease(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(bothEntered[index]!, undefined)
          yield* Deferred.await(release[index]!)
        }), { workload: index === 0 ? "analytics" : "interactive-timeline" })))
      for (const entered of bothEntered) yield* Deferred.await(entered)
      const waiting = yield* Effect.forkScoped(pool.withLease(() =>
        Effect.succeed("should not enter"), { workload: "session-history", admissionTimeoutMs: 1_500 }))
      yield* Effect.sleep("20 millis")
      const cancelledAt = performance.now()
      yield* Fiber.interrupt(waiting)
      expect(performance.now() - cancelledAt).toBeLessThan(350)
      yield* Deferred.succeed(release[0]!, undefined)
      yield* Fiber.join(holders[0]!)
      expect(yield* pool.withLease(() => Effect.succeed("bulk still owns capacity"), { workload: "analytics" }))
        .toBe("bulk still owns capacity")
      yield* Deferred.succeed(release[1]!, undefined)
      yield* Fiber.join(holders[1]!)
      expect(yield* pool.withLease(() => Effect.succeed("history recovered"), { workload: "session-history" }))
        .toBe("history recovered")
    }).pipe(Effect.timeout("5 seconds"))))
  }, 8_000)
})
