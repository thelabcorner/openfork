import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { consumeWithFlushDeadline } from "../../src/session/stream-flush-deadline"

/**
 * T09 physical-stream cancellation discriminator.
 *
 * This is a host/runtime primitive test, not a claim that model-issued hard
 * interruption is currently authorized, admitted or available in the UI.
 */
describe("CSM T09 independent provider interruption wake", () => {
  test("a held silent provider is closed promptly on a separate wake, with one final pending flush", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const opened = yield* Deferred.make<void>()
      const consumed = yield* Deferred.make<void>()
      const wake = yield* Deferred.make<void>()
      let stopped = false
      let disposed = 0
      let pending = false
      let flushes = 0
      let events = 0
      const provider = Stream.scoped(Stream.unwrap(Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => new AbortController()),
          (controller) => Effect.sync(() => {
            controller.abort()
            disposed++
          }),
        )
        yield* Deferred.succeed(opened, undefined)
        return Stream.make("before-silence").pipe(Stream.concat(Stream.never))
      })))
      const fiber = yield* consumeWithFlushDeadline(provider, {
        delayMs: 60_000,
        consume: () => Effect.gen(function* () {
          events++
          pending = true
          yield* Deferred.succeed(consumed, undefined)
        }),
        pending: () => pending,
        flush: Effect.sync(() => {
          if (!pending) return
          pending = false
          flushes++
        }),
        stop: () => stopped,
        stopWake: Deferred.await(wake),
      }).pipe(Effect.forkChild)
      yield* Deferred.await(opened)
      yield* Deferred.await(consumed).pipe(Effect.timeout("3 seconds"))
      // Wait for the first fragment to fully traverse takeUntil before
      // changing stop(), otherwise an event-boundary stop is a false GREEN.
      yield* Effect.sleep("40 millis")
      expect(disposed).toBe(0)
      stopped = true
      yield* Deferred.succeed(wake, undefined)
      yield* Fiber.join(fiber).pipe(Effect.timeout("3 seconds"))
      expect(events).toBe(1)
      expect(disposed).toBe(1)
      expect(flushes).toBe(1)
      expect(pending).toBe(false)
      // A late second notification cannot wake an already retired provider.
      yield* Deferred.succeed(wake, undefined)
      expect(disposed).toBe(1)
    }))
  })

  test("already-queued provider event is not handled after the stop becomes true", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const first = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const wake = yield* Deferred.make<void>()
      let stopped = false
      const seen: string[] = []
      const stream = Stream.make("text-delta").pipe(
        Stream.concat(Stream.fromEffect(Deferred.await(release).pipe(Effect.as("tool-input-start")))),
      )
      const fiber = yield* consumeWithFlushDeadline(stream, {
        delayMs: 10,
        consume: (event) => Effect.gen(function* () {
          seen.push(event)
          if (event === "text-delta") yield* Deferred.succeed(first, undefined)
        }),
        flush: Effect.void,
        pending: () => false,
        stop: () => stopped,
        stopWake: Deferred.await(wake),
      }).pipe(Effect.forkChild)
      yield* Deferred.await(first).pipe(Effect.timeout("3 seconds"))
      // After the first event's takeUntil predicate ran, update host state
      // while the next event remains queued at the provider. Crucially do
      // NOT signal wake yet: force the provider event, not wake, to win merge.
      yield* Effect.sleep("20 millis")
      stopped = true
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(fiber).pipe(Effect.timeout("3 seconds"))
      expect(seen).toEqual(["text-delta"])
    }))
  })

  test("a wake without a matching stop predicate cannot cancel the provider", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const first = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const wake = yield* Deferred.make<void>()
      const calls: string[] = []
      let stopped = false
      const stream = Stream.make("first").pipe(
        Stream.concat(Stream.fromEffect(Deferred.await(release).pipe(Effect.as("second")))),
      )
      const fiber = yield* consumeWithFlushDeadline(stream, {
        delayMs: 5,
        consume: (event) => Effect.gen(function* () {
          calls.push(event)
          if (event === "first") yield* Deferred.succeed(first, undefined)
        }),
        pending: () => false,
        flush: Effect.void,
        stop: () => stopped,
        stopWake: Deferred.await(wake),
      }).pipe(Effect.forkChild)
      yield* Deferred.await(first)
      yield* Deferred.succeed(wake, undefined)
      // A spurious, stale wake is not an interrupt authority.
      expect(calls).toEqual(["first"])
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(fiber).pipe(Effect.timeout("3 seconds"))
      expect(calls).toEqual(["first", "second"])
    }))
  })
})
