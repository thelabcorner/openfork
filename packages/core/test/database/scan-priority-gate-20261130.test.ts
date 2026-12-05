import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { makeLeasedReaderPool } from "../../src/database/scan-read-pool"

/**
 * Priority affects ONLY allocation of the next free scan reader. It does not
 * cancel an in-flight SQLite statement, change a read snapshot, bypass the
 * ordinary connection permit, or grant bulk scans reserved capacity.
 */
describe("P7 priority-aware scan reader handoff under 1/3/6/12 mixed pressure", () => {
  test("interactive waiters win the next two grants; same-priority FIFO and older history eventually complete", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const pool = yield* makeLeasedReaderPool(1, (slot) => Effect.succeed(slot), 1_500)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const owner = yield* Effect.forkScoped(pool.withLease(() => Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
      }), { workload: "session-history" }))
      yield* Deferred.await(entered)
      const order: string[] = []
      const history = yield* Effect.forEach([1, 2, 3], (id) => Effect.forkScoped(
        pool.withLease(() => Effect.sync(() => { order.push("history-" + id) }),
          { workload: "session-history", admissionTimeoutMs: 1_500 }),
      ))
      yield* Effect.sleep("10 millis")
      const timeline = yield* Effect.forEach([1, 2], (id) => Effect.forkScoped(
        pool.withLease(() => Effect.sync(() => { order.push("timeline-" + id) }),
          { workload: "interactive-timeline", admissionTimeoutMs: 500 }),
      ))
      yield* Effect.sleep("10 millis")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(owner)
      yield* Fiber.joinAll([...history, ...timeline])
      expect(order).toEqual(["timeline-1", "timeline-2", "history-1", "history-2", "history-3"])
      expect(yield* pool.withLease((slot) => Effect.succeed(slot))).toBe(0)
    }).pipe(Effect.timeout("4 seconds"))))
  }, 6_000)

  test("cancelling a queued interactive read cannot steal the next grant from valid session history", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const pool = yield* makeLeasedReaderPool(1, () => Effect.succeed("reader"), 800)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const owner = yield* Effect.forkScoped(pool.withLease(() => Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
      }), { workload: "session-history" }))
      yield* Deferred.await(entered)
      const order: string[] = []
      const history = yield* Effect.forkScoped(pool.withLease(() => Effect.sync(() => {
        order.push("history")
        return "history"
      }), { workload: "session-history" }))
      const timeline = yield* Effect.forkScoped(pool.withLease(() => Effect.sync(() => {
        order.push("cancelled-timeline")
        return "must not run"
      }), { workload: "interactive-timeline" }))
      yield* Effect.sleep("10 millis")
      yield* Fiber.interrupt(timeline)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(owner)
      expect(yield* Fiber.join(history)).toBe("history")
      expect(order).toEqual(["history"])
      expect(yield* pool.withLease(() => Effect.succeed("reused"))).toBe("reused")
    }).pipe(Effect.timeout("4 seconds"))))
  }, 6_000)

  test("an expired timeline waiter does not retain priority or consume a future reader", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const pool = yield* makeLeasedReaderPool(1, () => Effect.succeed(17), 100)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const owner = yield* Effect.forkScoped(pool.withLease(() => Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
      }), { workload: "session-history" }))
      yield* Deferred.await(entered)
      const denied = yield* Effect.exit(pool.withLease(() => Effect.succeed("unexpected"), {
        workload: "interactive-timeline", admissionTimeoutMs: 25,
      }))
      expect(Exit.isFailure(denied)).toBe(true)
      const next = yield* Effect.forkScoped(pool.withLease((reader) => Effect.succeed(reader), {
        workload: "session-history", admissionTimeoutMs: 400,
      }))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(owner)
      expect(yield* Fiber.join(next)).toBe(17)
      expect(yield* pool.withLease((reader) => Effect.succeed(reader))).toBe(17)
    }).pipe(Effect.timeout("4 seconds"))))
  }, 6_000)

  test("80 grant-versus-interrupt races keep every permit and physical slot accounted for", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const pool = yield* makeLeasedReaderPool(1, (slot) => Effect.succeed(slot), 2_000)
      let completed = 0
      for (let index = 0; index < 80; index++) {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const owner = yield* Effect.forkScoped(pool.withLease(() => Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }), { workload: "session-history" }))
        yield* Deferred.await(entered)
        const contender = yield* Effect.forkScoped(pool.withLease(() => Effect.sync(() => {
          completed++
          return index
        }), { workload: "interactive-timeline", admissionTimeoutMs: 1_000 }))
        yield* Effect.yieldNow
        yield* Effect.all([
          Deferred.succeed(release, undefined),
          Fiber.interrupt(contender),
        ], { concurrency: "unbounded" })
        yield* Fiber.join(owner)
        expect(yield* pool.withLease((slot) => Effect.succeed(slot), {
          workload: "session-history", admissionTimeoutMs: 150,
        })).toBe(0)
      }
      expect(completed).toBeLessThanOrEqual(80)
      expect(yield* pool.withLease((slot) => Effect.succeed(slot))).toBe(0)
    }).pipe(Effect.timeout("12 seconds"))))
  }, 15_000)

  test("1/3/6/12 workloads use at most the configured reader count, never reuse a leased connection", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      for (const capacity of [1, 2, 4]) {
        const pool = yield* makeLeasedReaderPool(capacity, (slot) => Effect.succeed({ slot }), 4_000, capacity > 1 ? 1 : 0)
        for (const workers of [1, 3, 6, 12]) {
          const occupied = new Set<number>()
          const finished: number[] = []
          const results = yield* Effect.forEach(Array.from({ length: workers }, (_, i) => i), (index) =>
            pool.withLease(({ slot }) => Effect.gen(function* () {
              expect(occupied.has(slot)).toBe(false)
              occupied.add(slot)
              expect(occupied.size).toBeLessThanOrEqual(capacity)
              yield* Effect.sleep("4 millis")
              expect(occupied.delete(slot)).toBe(true)
              finished.push(index)
              return slot
            }), {
              workload: index % 4 === 0 ? "interactive-timeline"
                : index % 4 === 1 ? "analytics" : "session-history",
              admissionTimeoutMs: 4_000,
            }), { concurrency: "unbounded" })
          expect(results).toHaveLength(workers)
          expect(finished).toHaveLength(workers)
          expect(occupied.size).toBe(0)
        }
      }
    }).pipe(Effect.timeout("15 seconds"))))
  }, 17_000)
})
