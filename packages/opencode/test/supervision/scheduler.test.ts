import { expect } from "bun:test"
import { Clock, Deferred, Effect } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { it } from "../lib/effect"
import { makeReviewScheduler, type ReviewResult, type ReviewWindow } from "../../src/supervision/scheduler"

type Window = ReviewWindow & { readonly text: string }
const reviewed = (noop = false): ReviewResult => ({ kind: "reviewed", noop })
const unavailable = (retryable: boolean): ReviewResult => ({ kind: "unavailable", retryable, reason: "route_unavailable" })
function fixture(run?: (window: Window) => Effect.Effect<ReviewResult>) {
  return Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const calls: number[] = []
    const errors: string[] = []
    let latest = 0
    const scheduler = yield* makeReviewScheduler<Window>({
      now: () => clock.currentTimeMillisUnsafe(),
      snapshot: after => latest > after ? { through: latest, text: "evidence" } : undefined,
      review: window => Effect.gen(function* () {
        calls.push(window.through)
        return run ? yield* run(window) : reviewed()
      }),
      onUnavailable: reason => Effect.sync(() => { errors.push(reason) }),
    })
    function notify(sequence: number, chars = 48, semantic = true, priority = false) {
      latest = Math.max(latest, sequence)
      scheduler.notify({ sequence, chars, semantic, priority })
    }
    return { scheduler, calls, errors, notify }
  })
}
it.effect("normal cadence, maximum age, no empty work or duplicate wake", () => Effect.gen(function* () {
  const f = yield* fixture()
  yield* TestClock.adjust(2000)
  expect(f.calls).toEqual([])
  f.notify(1, 1, false)
  yield* TestClock.adjust(1499)
  expect(f.calls).toEqual([])
  yield* TestClock.adjust(1)
  expect(f.calls).toEqual([1])
  f.notify(1)
  yield* TestClock.adjust(250)
  expect(f.calls).toEqual([1])
  f.notify(2)
  yield* TestClock.adjust(1)
  expect(f.calls).toEqual([1,2])
  f.notify(3)
  yield* TestClock.adjust(248)
  expect(f.calls).toEqual([1,2])
  yield* TestClock.adjust(1)
  expect(f.calls).toEqual([1,2,3])
}))
it.effect("one in-flight review and one coalesced dirty wake, separate watermarks", () => Effect.gen(function* () {
  const release = yield* Deferred.make<void>()
  const f = yield* fixture(w => w.through === 1 ? Deferred.await(release).pipe(Effect.as(reviewed())) : Effect.succeed(reviewed()))
  f.notify(1)
  yield* TestClock.adjust(1)
  expect(f.calls).toEqual([1])
  expect(f.scheduler.status()).toMatchObject({ observedThrough: 1, reviewedThrough: 0, reviewing: true })
  for (let i=2; i<=1001; i++) f.notify(i, 1, false, i===1001)
  yield* TestClock.adjust(1000)
  expect(f.calls).toEqual([1])
  yield* Deferred.succeed(release, undefined)
  yield* TestClock.adjust(1)
  expect(f.calls).toEqual([1,1001])
  expect(f.scheduler.status()).toMatchObject({ observedThrough: 1001, reviewedThrough: 1001, reviewing: false })
}))
it.effect("no-op cooldown and priority bypass", () => Effect.gen(function* () {
  const f = yield* fixture(() => Effect.succeed(reviewed(true)))
  f.notify(1)
  yield* TestClock.adjust(1)
  f.notify(2)
  yield* TestClock.adjust(500)
  expect(f.calls).toEqual([1])
  f.notify(3, 0, false, true)
  yield* TestClock.adjust(1)
  expect(f.calls).toEqual([1,3])
}))
it.effect("bounded retry, unavailable does not manufacture reviewed coverage", () => Effect.gen(function* () {
  const f = yield* fixture(() => Effect.succeed(unavailable(true)))
  f.notify(1)
  yield* TestClock.adjust(1)
  expect(f.calls).toEqual([1])
  yield* TestClock.adjust(500)
  expect(f.calls).toEqual([1,1])
  yield* TestClock.adjust(5000)
  expect(f.calls).toEqual([1,1])
  expect(f.errors).toEqual(["route_unavailable"])
  expect(f.scheduler.status()).toMatchObject({ observedThrough: 1, reviewedThrough: 0, reviewing: false })
}))
it.effect("close interrupts the actual scoped review and makes late wakes inert", () => Effect.gen(function* () {
  let interrupted = false
  const f = yield* fixture(() => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted = true }))))
  f.notify(1)
  yield* TestClock.adjust(1)
  expect(f.calls).toEqual([1])
  yield* f.scheduler.close()
  expect(interrupted).toBe(true)
  f.notify(2, 48, true, true)
  yield* TestClock.adjust(5000)
  expect(f.calls).toEqual([1])
  expect(f.scheduler.status()).toMatchObject({ reviewedThrough: 0, reviewing: false, closed: true })
}))
