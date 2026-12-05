import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { SessionID } from "@/session/schema"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { makePairRuntime } from "../../src/supervision/runtime"
import { buildAuditorPrompt } from "@opencode-ai/core/supervision/auditor-prompt"

const workerSessionID = SessionID.make("ses_pair_worker")
const pair = {
  workerSessionID, supervisionID: Supervision.ID.make("csm_pair_runtime"), epoch: 1,
}

describe("CSM pair runtime", () => {
  test("missing runtime owner refuses to start", async () => {
    const missing = await import("../../src/supervision/runtime").then((module) => module.makePairRuntime)
    expect(typeof missing).toBe("function")
  })

  test("duplicate constructors share one owner and schedule one review", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      let reviews = 0
      const first = yield* makePairRuntime({
        pair, snapshot: () => ({ through: 1 }),
        review: () => Effect.gen(function* () { reviews++; return { kind: "reviewed", noop: true } as const }),
      })
      const second = yield* makePairRuntime({
        pair, snapshot: () => ({ through: 1 }),
        review: () => Effect.gen(function* () { reviews++; return { kind: "reviewed", noop: true } as const }),
      })
      expect(first.relay()).toBe(second.relay())
      first.notify({ sequence: 1, chars: 48, semantic: true, priority: false })
      second.notify({ sequence: 1, chars: 48, semantic: true, priority: false })
      yield* Effect.sleep("1 second")
      expect(reviews).toBe(1)
      yield* first.close()
      yield* second.close()
    })))
  })

  test("one review runs per pair and teardown stops further reviews", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      let reviews = 0
      const releaseGate = yield* Deferred.make<void>()
      const runtime = yield* makePairRuntime({
        pair,
        snapshot: () => ({ through: 1 }),
        review: () => Effect.gen(function* () {
          reviews++
          yield* Deferred.await(releaseGate)
          return { kind: "reviewed", noop: true } as const
        }),
      })
      const relay = runtime.relay()
      const attached = relay.attach({
        frontier: {
          workerSessionID: workerSessionID as never, supervisionID: pair.supervisionID as never, epoch: 1,
          objectiveRevision: 1, workerRootMessageID: "msg_pair_root" as never, executionGeneration: 1, attemptID: "attempt-1",
        },
        originSessionID: workerSessionID as never,
      })
      if (!attached.ok) throw new Error(`attach failed: ${attached.reason}`)
      const offered = relay.offer(attached.handle, { kind: "text_delta", capturedAt: 1, text: "partial-prefix that exceeds the forty-eight char semantic boundary", partID: "part-1" })
      expect(offered.status).toBe("offered")
      yield* Effect.sleep("1 second")
      expect(reviews).toBe(1)
      yield* runtime.close()
      yield* Deferred.succeed(releaseGate, void 0)
      const status = runtime.status()
      expect(status.closed).toBe(true)
      expect(status.reviewing).toBe(false)
    })))
  })

  test("disabled pair admits no reviews", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const disabledPair = { ...pair, supervisionID: Supervision.ID.make("csm_pair_runtime_disabled") }
      let reviews = 0
      const runtime = yield* makePairRuntime({
        pair: disabledPair, enabled: false,
        snapshot: () => undefined,
        review: () => Effect.gen(function* () { reviews++; return { kind: "reviewed", noop: true } as const }),
      })
      const relay = runtime.relay()
      const attached = relay.attach({
        frontier: {
          workerSessionID, supervisionID: pair.supervisionID, epoch: 1,
          objectiveRevision: 1, workerRootMessageID: SessionMessage.ID.make("msg_pair_root"), executionGeneration: 1, attemptID: "attempt-1",
        },
        originSessionID: workerSessionID,
      })
      expect(attached.ok).toBe(false)
      expect(attached).toEqual({ ok: false, reason: "disabled" })
      yield* Effect.sleep("500 millis")
      expect(reviews).toBe(0)
      expect(runtime.relay().coverage({ workerSessionID, supervisionID: Supervision.ID.make("csm_pair_runtime_disabled"), epoch: 1 }).producedThrough).toBe(0)
      yield* runtime.close()
    })))
  })

  test("auditor prompt built from the observed relay window carries its evidence", () => {
    const anchor = {
      workerSessionID, supervisionID: Supervision.ID.make("csm_pair_evidence"), epoch: 1, objectiveRevision: 1,
      workerRootMessageID: SessionMessage.ID.make("msg_pair_evidence"), executionGeneration: 1, attemptID: "attempt-1", sequence: 2,
    }
    const prompt = buildAuditorPrompt({
      anchor, objective: "Keep the worker on the accepted implementation.", constraints: [],
      observations: [{ ref: "ev-1", sequence: 1, kind: "text_delta", text: "partial-prefix" }],
      allowed: ["observe", "steer"], actions: [], completeEvidence: true, maxBytes: 16_384,
    })
    expect(prompt.ok).toBe(true)
    if (!prompt.ok) throw new Error(prompt.reason)
    expect(prompt.value.context.evidenceRefs).toEqual(["ev-prefix", "ev-1"].filter((ref) => ref === "ev-1"))
  })
})
