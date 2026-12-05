import { test, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { makeLeasedReaderPool } from "../../src/database/scan-read-pool"

test("bounded scanner backlog fails while the only lease is held, then recovers with no permit leak", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let created = 0
        const pool = yield* makeLeasedReaderPool(1, () => Effect.sync(() => ++created), 75)
        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const first = yield* pool
          .withLease((value) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(held, undefined)
              yield* Deferred.await(release)
              return value
            }),
          )
          .pipe(Effect.forkScoped)
        yield* Deferred.await(held)
        const began = performance.now()
        const timedOut = yield* Effect.exit(pool.withLease((value) => Effect.succeed(value)))
        expect(Exit.isFailure(timedOut)).toBe(true)
        expect(performance.now() - began).toBeLessThan(1_000)
        expect(created).toBe(1)
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(first)).toBe(1)
        // Timeout must never install a release finalizer for a permit it did not
        // receive; the next admitted request must reuse the owned reader slot.
        expect(yield* pool.withLease((value) => Effect.succeed(value))).toBe(1)
        expect(created).toBe(1)
      }),
    ),
  )
}, 7_000)

test("execution-critical reads can outwait the analytics admission budget without leaking a lease", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let created = 0
        const pool = yield* makeLeasedReaderPool(1, () => Effect.sync(() => ++created), 75)
        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const first = yield* Effect.forkScoped(
          pool.withLease((value) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(held, undefined)
              yield* Deferred.await(release)
              return value
            }),
          ),
        )
        yield* Deferred.await(held)

        // Default analytics preserve the fast-fail overload contract.
        const rejected = yield* Effect.exit(pool.withLease((value) => Effect.succeed(value)))
        expect(Exit.isFailure(rejected)).toBe(true)

        // Canonical agent history may queue longer, but only while the existing
        // pool owns a slot; this does not start an extra SQLite connection.
        const queued = yield* Effect.forkScoped(
          pool.withLease((value) => Effect.succeed(value), { admissionTimeoutMs: 1_000 }),
        )
        yield* Effect.sleep("125 millis")
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(first)).toBe(1)
        expect(yield* Fiber.join(queued)).toBe(1)
        expect(created).toBe(1)
        expect(yield* pool.withLease((value) => Effect.succeed(value))).toBe(1)
      }),
    ),
  )
}, 7_000)

test("a permit deadline names the actual leased workload and fiber without exposing Session data", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const pool = yield* makeLeasedReaderPool(1, () => Effect.succeed({ id: 1 }), 35)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const holding = yield* Effect.forkScoped(
          pool.withLease(
            () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
                return 1
              }),
            { workload: "session-history" },
          ),
        )
        yield* Deferred.await(entered)
        const refused = yield* Effect.exit(
          pool.withLease(() => Effect.succeed(2), {
            workload: "analytics",
          }),
        )
        expect(Exit.isFailure(refused)).toBe(true)
        if (Exit.isFailure(refused)) {
          const details = Cause.pretty(refused.cause)
          expect(details).toContain("scanPoolCapacity=1")
          expect(details).toContain("workload=session-history")
          expect(details).toContain("leaseMs=")
          expect(details).toMatch(/fiber=\d+/)
          expect(details).not.toContain("workload=analytics")
          expect(details).not.toContain("ses_")
        }
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(holding)).toBe(1)
        expect(yield* pool.withLease(() => Effect.succeed(3))).toBe(3)
      }),
    ),
  )
}, 7_000)
