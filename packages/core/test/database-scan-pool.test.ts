import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Ref } from "effect"
import { makeLeasedReaderPool } from "@opencode-ai/core/database/scan-read-pool"

test("a late bounded timeline page can acquire the reserved capacity while bulk work is queued", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const pool = yield* makeLeasedReaderPool(2, (slot) => Effect.succeed(slot), 150, 1)
    const held = yield* Deferred.make<number>()
    const release = yield* Deferred.make<void>()
    const bulk = yield* Effect.forkScoped(pool.withLease((slot) => Effect.gen(function* () {
      yield* Deferred.succeed(held, slot)
      yield* Deferred.await(release)
    }), { workload: "analytics" }))
    const bulkSlot = yield* Deferred.await(held)
    let secondStarted = false
    const second = yield* Effect.forkScoped(pool.withLease(() => Effect.gen(function* () {
      secondStarted = true
      yield* Deferred.await(release)
    }), { workload: "context-recovery", admissionTimeoutMs: 1000 }))
    yield* Effect.sleep(20)
    const page = yield* Effect.exit(pool.withLease((slot) => Effect.succeed(slot), { workload: "interactive-timeline" }))
    expect(Exit.isSuccess(page)).toBe(true)
    if (Exit.isSuccess(page)) expect(page.value).not.toBe(bulkSlot)
    expect(secondStarted).toBe(false)
    const cancelStarted = performance.now()
    yield* Fiber.interrupt(second)
    expect(performance.now() - cancelStarted).toBeLessThan(250)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(bulk)
    // Cancelling a bulk waiter must not leak either reservation.
    expect(yield* pool.withLease(() => Effect.succeed(42), { workload: "analytics" })).toBe(42)
  })))
})

test("cancelling a bulk reader waiting at the shared gate releases the first gate promptly", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const pool = yield* makeLeasedReaderPool(2, (slot) => Effect.succeed(slot), 1000, 1)
    const entered = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    const releases = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
    const holders = yield* Effect.forEach([0, 1], (i) => Effect.forkScoped(pool.withLease(() => Effect.gen(function* () {
      yield* Deferred.succeed(entered[i]!, undefined)
      yield* Deferred.await(releases[i]!)
    }), { workload: "interactive-timeline" })))
    for (const signal of entered) yield* Deferred.await(signal)
    const waiting = yield* Effect.forkScoped(pool.withLease(() => Effect.succeed("unexpected"), { workload: "analytics" }))
    yield* Effect.sleep(20)
    const start = performance.now()
    yield* Fiber.interrupt(waiting)
    expect(performance.now() - start).toBeLessThan(250)
    yield* Deferred.succeed(releases[0]!, undefined)
    yield* Fiber.join(holders[0]!)
    expect(yield* pool.withLease(() => Effect.succeed("admitted"), { workload: "analytics", admissionTimeoutMs: 250 })).toBe("admitted")
    yield* Deferred.succeed(releases[1]!, undefined)
    yield* Fiber.join(holders[1]!)
  })))
})

test("release and interruption races do not leak or over-release reader reservations", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const pool = yield* makeLeasedReaderPool(2, (slot) => Effect.succeed(slot), 250, 1)
    for (let i = 0; i < 100; i++) {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const owner = yield* Effect.forkScoped(pool.withLease(() => Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
      }), { workload: "analytics" }))
      yield* Deferred.await(entered)
      const contender = yield* Effect.forkScoped(pool.withLease(() => Effect.void, { workload: "analytics" }))
      yield* Effect.yieldNow
      yield* Effect.all([Deferred.succeed(release, undefined), Fiber.interrupt(contender)], { concurrency: "unbounded" })
      yield* Fiber.join(owner)
      // Both a new bulk read and a foreground read must still be admitted.
      expect(yield* pool.withLease((slot) => Effect.succeed(slot), { workload: "analytics" })).toBe(0)
    }
  })))
})

test("foreground reads can use all idle slots; the reserve does not impose a fixed foreground lane", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const pool = yield* makeLeasedReaderPool(2, (slot) => Effect.succeed(slot), 150, 1)
    const entered = yield* Deferred.make<number>()
    const release = yield* Deferred.make<void>()
    const first = yield* Effect.forkScoped(pool.withLease((slot) => Effect.gen(function* () {
      yield* Deferred.succeed(entered, slot)
      yield* Deferred.await(release)
    }), { workload: "interactive-timeline" }))
    const slot = yield* Deferred.await(entered)
    const other = yield* pool.withLease(Effect.succeed, { workload: "interactive-timeline" })
    expect(other).not.toBe(slot)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(first)
  })))
})

test("read pool bounds active callbacks and never shares an active connection", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const active = yield* Ref.make(0)
    const peak = yield* Ref.make(0)
    const finished = yield* Ref.make(0)
    const live = yield* Ref.make(new Set<number>())
    const pool = yield* makeLeasedReaderPool(3, (slot) => Effect.sync(() => ({ slot })))
    const jobs = yield* Effect.forEach(Array.from({ length: 30 }, (_, i) => i), (i) =>
      Effect.forkScoped(pool.withLease((reader) => Effect.gen(function* () {
        const occupied = yield* Ref.get(live)
        expect(occupied.has(reader.slot)).toBe(false)
        yield* Ref.set(live, new Set([...occupied, reader.slot]))
        const running = yield* Ref.updateAndGet(active, (n) => n + 1)
        yield* Ref.update(peak, (n) => Math.max(n, running))
        yield* Effect.sleep("3 millis")
        const current = yield* Ref.get(live)
        expect(current.has(reader.slot)).toBe(true)
        yield* Ref.set(live, new Set([...current].filter((slot) => slot !== reader.slot)))
        yield* Ref.update(active, (n) => n - 1)
        yield* Ref.update(finished, (n) => n + 1)
        return reader.slot
      }))),
    )
    const result = yield* Fiber.joinAll(jobs)
    expect(result).toHaveLength(30)
    expect(new Set(result).size).toBe(3)
    expect(yield* Ref.get(finished)).toBe(30)
    expect((yield* Ref.get(live)).size).toBe(0)
    expect(yield* Ref.get(peak)).toBe(3)
  })))
})

test("cancelled queued reader leaves no reservation; exceptions release the acquired slot", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    let opens = 0
    const pool = yield* makeLeasedReaderPool(1, () => Effect.sync(() => ({ id: ++opens })))
    const occupied = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const first = yield* Effect.forkScoped(pool.withLease((reader) => Effect.gen(function* () {
      yield* Deferred.succeed(occupied, undefined)
      yield* Deferred.await(release)
      return reader.id
    })))
    yield* Deferred.await(occupied)
    const queued = yield* Effect.forkScoped(pool.withLease(() => Effect.succeed("should not start")))
    yield* Fiber.interrupt(queued)
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(first)).toBe(1)
    const failed = yield* Effect.exit(pool.withLease(() => Effect.fail("test error")))
    expect(Exit.isFailure(failed)).toBe(true)
    const fresh = yield* pool.withLease((reader) => Effect.succeed(reader.id))
    expect(fresh).toBe(1)
    expect(opens).toBe(1)
  })))
})

test("failed and interrupted reader initialization release their slots for retry", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    let attempts = 0
    const entered = yield* Deferred.make<void>()
    const never = yield* Deferred.make<void>()
    const pool = yield* makeLeasedReaderPool(1, () => Effect.gen(function* () {
      attempts++
      if (attempts === 1) return yield* Effect.die(new Error("synthetic open failure"))
      if (attempts === 2) {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(never)
      }
      return { id: 17 }
    }))
    const failed = yield* Effect.exit(pool.withLease((reader) => Effect.succeed(reader.id)))
    expect(Exit.isFailure(failed)).toBe(true)
    const interrupted = yield* pool.withLease((reader) => Effect.succeed(reader.id)).pipe(Effect.forkScoped)
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(interrupted)
    expect(yield* pool.withLease((reader) => Effect.succeed(reader.id))).toBe(17)
    expect(attempts).toBe(3)
  })))
})
