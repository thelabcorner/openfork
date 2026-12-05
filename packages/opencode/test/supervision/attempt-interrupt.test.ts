import { describe, expect, test } from "bun:test"
import { Deferred, Effect } from "effect"
import { createAttemptInterrupt, createAttemptStopSafetyLatch } from "../../src/supervision/attempt-interrupt"
import type { WorkerAttemptIdentity } from "../../src/supervision/processor-tap"

const one: WorkerAttemptIdentity = Object.freeze({
  sessionID: "ses_phys_1",
  assistantMessageID: "msg_phys_1",
  attemptID: "physical_attempt_A",
  requestSentAt: 111,
  summary: false,
})

describe("T09 private exact physical-attempt interrupt owner", () => {
  test("settled provider-executed tool and completed reasoning remain permanent attempt hazards", async () => {
    for (const [first, settled] of [
      [{ type: "tool-call", providerExecuted: true }, { type: "tool-result" }],
      [{ type: "tool-input-start" }, { type: "tool-input-end" }],
      [{ type: "reasoning-start" }, { type: "reasoning-end" }],
      [{ type: "text-delta", providerMetadata: { anthropic: { signature: "signed" } } }, { type: "text-end" }],
      [{ type: "text-delta", providerMetadata: { openai: { encrypted_content: "opaque" } } }, { type: "text-end" }],
      [{ type: "future-native-action-event" }, { type: "text-delta" }],
    ] as const) {
      await Effect.runPromise(Effect.gen(function* () {
        const safety = createAttemptStopSafetyLatch()
        safety.observe({ type: "step-start" })
        safety.observe(first)
        safety.observe(settled)
        safety.observe({ type: "text-start" })
        safety.observe({ type: "text-delta" })
        safety.observe({ type: "text-end" })
        expect(safety.isSafe()).toBe(false)
        const stop = yield* createAttemptInterrupt({ attempt: one, isSafe: safety.isSafe })
        expect(yield* stop.request(one)).toBe("unsafe")
        expect(stop.shouldStop()).toBe(false)
        yield* stop.retire()
      }))
    }
  })

  test("plain text stream stays eligible until any hazard appears, and a prior attempt cannot contaminate the next", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const safe = createAttemptStopSafetyLatch()
      for (const type of ["step-start", "text-start", "text-delta", "text-end"] as const) safe.observe({ type })
      expect(safe.isSafe()).toBe(true)
      const stop = yield* createAttemptInterrupt({ attempt: one, isSafe: safe.isSafe })
      expect(yield* stop.request(one)).toBe("requested")
      const next = createAttemptStopSafetyLatch()
      expect(next.isSafe()).toBe(true)
      next.observe({ type: "tool-result", providerExecuted: true })
      expect(next.isSafe()).toBe(false)
      expect(safe.isSafe()).toBe(true)
      yield* stop.retire()
    }))
  })


  test("stale attempt, other Session and different request time cannot issue an interrupt", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const stop = yield* createAttemptInterrupt({ attempt: one, isSafe: () => true })
      expect(yield* stop.request({ ...one, attemptID: "physical_attempt_B" })).toBe("wrong_attempt")
      expect(yield* stop.request({ ...one, sessionID: "ses_phys_other" })).toBe("wrong_attempt")
      expect(yield* stop.request({ ...one, assistantMessageID: "msg_other" })).toBe("wrong_attempt")
      expect(yield* stop.request({ ...one, requestSentAt: 112 })).toBe("wrong_attempt")
      expect(stop.shouldStop()).toBe(false)
      yield* stop.retire()
      expect(yield* stop.request(one)).toBe("retired")
    }))
  })

  test("unsafe active or unknown tool effects deny hard interruption before any stop signal", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      let safe = false
      const stop = yield* createAttemptInterrupt({ attempt: one, isSafe: () => safe })
      expect(yield* stop.request(one)).toBe("unsafe")
      expect(stop.shouldStop()).toBe(false)
      safe = true
      expect(yield* stop.request(one)).toBe("requested")
      yield* stop.wake.pipe(Effect.timeout("2 seconds"))
      expect(stop.shouldStop()).toBe(true)
      expect(yield* stop.request(one)).toBe("duplicate")
      yield* stop.retire()
      expect(stop.shouldStop()).toBe(false)
      expect(yield* stop.request(one)).toBe("retired")
    }))
  })

  test("two racing requests have one accepted attempt and a single wake", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const stop = yield* createAttemptInterrupt({ attempt: one, isSafe: () => true })
      const [left, right] = yield* Effect.all([stop.request(one), stop.request(one)], {
        concurrency: "unbounded",
      })
      expect([left, right].sort()).toEqual(["duplicate", "requested"])
      yield* stop.wake.pipe(Effect.timeout("2 seconds"))
      expect(stop.shouldStop()).toBe(true)
      yield* stop.retire()
    }))
  })

  test("retirement without request cannot wake a later replacement attempt", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const old = yield* createAttemptInterrupt({ attempt: one, isSafe: () => true })
      const replacement = yield* createAttemptInterrupt({
        attempt: { ...one, attemptID: "physical_attempt_B" },
        isSafe: () => true,
      })
      yield* old.retire()
      expect(yield* old.request(one)).toBe("retired")
      expect(replacement.shouldStop()).toBe(false)
      expect(yield* replacement.request(one)).toBe("wrong_attempt")
      expect(yield* replacement.request({ ...one, attemptID: "physical_attempt_B" })).toBe("requested")
      yield* replacement.wake.pipe(Effect.timeout("2 seconds"))
      expect(replacement.shouldStop()).toBe(true)
      yield* replacement.retire()
    }))
  })
})
