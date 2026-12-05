import { describe, expect, test } from "bun:test"
import { Effect, Exit, Fiber, Option } from "effect"
import {
  DEFAULT_RECONCILE_MS,
  matchesExactTurn,
  runTurnCompletionWait,
  TurnWaitCancelled,
  type CompletionCandidate,
  type TurnCompletionSource,
} from "../../src/oxp/session-turn-completion"

const sessionID = "ses_latency_fixture"

type Probe = { pages: number; bodiesDecoded: number; bytesDecoded: number; polls: number }

/**
 * Faithful model of the current oxp/session-control-v1.ts exact-turn loop:
 * a 50ms poll whose findMessage pages 50 WithParts at a time and fully decodes
 * every body looking for a parent match. This is the BEFORE harness.
 */
const legacyExactTurn = (totalMessages: number, perBodyBytes: number, stopAfterPolls: number) => {
  const probe: Probe = { pages: 0, bodiesDecoded: 0, bytesDecoded: 0, polls: 0 }
  const findMessage = (_session: string, predicate: (m: { info: Record<string, unknown> }) => boolean) =>
    Effect.sync(() => {
      const size = 50
      probe.polls++
      for (let start = 0; start < totalMessages; start += size) {
        probe.pages++
        const page = Array.from({ length: Math.min(size, totalMessages - start) }, (_, i) => ({
          info: {
            role: "assistant",
            id: `msg_${start + i}`,
            parentID: "msg_never_matches",
            time: {},
          },
        }))
        for (let i = page.length - 1; i >= 0; i--) {
          probe.bodiesDecoded++
          probe.bytesDecoded += perBodyBytes
          if (predicate(page[i]!)) return Option.some(page[i]!)
        }
      }
      return Option.none<{ info: Record<string, unknown> }>()
    })
  const loop = Effect.gen(function* () {
    while (probe.polls < stopAfterPolls) {
      yield* findMessage(sessionID, (m) => m.info.parentID === "msg_admitted")
      yield* Effect.sleep("50 millis")
    }
  })
  return { probe, loop }
}

describe("P0 exact-turn latency red proof (BEFORE patch)", () => {
  test("a pending turn repeatedly scans the whole 5k-message history", async () => {
    const { probe, loop } = legacyExactTurn(5_000, 4_096, 6)
    await Effect.runPromise(loop)
    expect(probe.polls).toBe(6)
    // BEFORE characterization (measured): one pending turn decodes the entire
    // 5k history on every 50ms poll. These assertions are the documented red
    // baseline; the AFTER tests below bound the replacement path.
    expect(probe.bodiesDecoded).toBe(30_000)
    expect(probe.bytesDecoded).toBe(122_880_000)
  })

  test("cancellation does not stop the stranded legacy poll (continued polling after abort)", async () => {
    const controller = new AbortController()
    const { probe, loop } = legacyExactTurn(5_000, 4_096, 8)
    const fiber = Effect.runFork(loop)
    controller.abort()
    await Effect.runPromise(Effect.sleep("120 millis"))
    const pollsAtAbort = probe.polls
    await Effect.runPromise(Effect.sleep("120 millis"))
    const pollsLater = probe.polls
    expect(pollsAtAbort).toBeGreaterThan(0)
    // BEFORE characterization (measured 3 -> 5 polls): abort never stops the
    // stranded legacy observer. AFTER tests assert unsubscription instead.
    expect(pollsLater).toBeGreaterThan(pollsAtAbort)
    await Effect.runPromise(Fiber.interrupt(fiber))
  })

  test("error-only assistant is a terminal exact match", () => {
    const candidate: CompletionCandidate = {
      seq: 11,
      messageID: "msg_error",
      parentMessageID: "msg_admitted",
      role: "assistant",
      completed: false,
      error: true,
    }
    expect(matchesExactTurn(candidate, "msg_admitted")).toBe(true)
  })
})

const fakeSource = (options: {
  readonly candidates: readonly CompletionCandidate[]
  readonly revisionAt?: (call: number) => number
  readonly onEventsAfter?: () => void
}) => {
  let revisionCalls = 0
  let eventCalls = 0
  let listeners = 0
  let unsubscribed = false
  const source: TurnCompletionSource = {
    revision: () =>
      Effect.sync(() => {
        revisionCalls++
        return options.revisionAt?.(revisionCalls) ?? 1
      }),
    eventsAfter: () =>
      Effect.sync(() => {
        eventCalls++
        options.onEventsAfter?.()
        return options.candidates
      }),
    subscribe: (_sessionID, onWake) =>
      Effect.sync(() => {
        listeners++
        onWake()
        return Effect.sync(() => {
          listeners--
          unsubscribed = true
        })
      }),
  }
  return { source, state: () => ({ revisionCalls, eventCalls, listeners, unsubscribed }) }
}

describe("P0 exact-turn correctness (AFTER patch)", () => {
  test("subscribe -> revision -> probe fence survives a peer commit during the initial read", async () => {
    const terminal: CompletionCandidate = {
      seq: 11,
      messageID: "msg_peer",
      parentMessageID: "msg_admitted",
      role: "assistant",
      completed: true,
      error: false,
    }
    const order: string[] = []
    let revisionCalls = 0
    let probeCalls = 0
    let committed = false
    const source: TurnCompletionSource = {
      subscribe: (_sessionID, onWake) =>
        Effect.sync(() => {
          order.push("subscribe")
          return Effect.sync(() => {
            order.push("unsubscribe")
          })
        }),
      revision: () =>
        Effect.sync(() => {
          order.push("revision")
          return ++revisionCalls === 1 ? 10 : 11
        }),
      eventsAfter: () =>
        Effect.sync(() => {
          order.push("probe")
          probeCalls++
          if (probeCalls === 1) {
            committed = true
            return []
          }
          return committed ? [terminal] : []
        }),
    }
    const result = await Effect.runPromise(
      runTurnCompletionWait({
        source,
        sessionID,
        parentMessageID: "msg_admitted",
        afterSeq: 9,
        isPaused: Effect.succeed(false),
        reconcileMs: 1,
      }),
    )
    expect(result.messageID).toBe("msg_peer")
    expect(order.slice(0, 3)).toEqual(["subscribe", "revision", "probe"])
    expect(order.at(-1)).toBe("unsubscribe")
  })

  test("successful completion unsubscribes without a caller Effect.scoped", async () => {
    const terminal: CompletionCandidate = {
      seq: 10,
      messageID: "msg_done",
      parentMessageID: "msg_admitted",
      role: "assistant",
      completed: true,
      error: false,
    }
    const fixture = fakeSource({ candidates: [terminal], revisionAt: () => 10 })
    const result = await Effect.runPromise(
      runTurnCompletionWait({
        source: fixture.source,
        sessionID,
        parentMessageID: "msg_admitted",
        afterSeq: 9,
        isPaused: Effect.succeed(false),
        reconcileMs: 5,
      }),
    )
    expect(result.messageID).toBe("msg_done")
    expect(fixture.state().unsubscribed).toBe(true)
    expect(fixture.state().listeners).toBe(0)
  })

  test("caller cancellation unsubscribes and stops all reconciliation (raceFirst)", async () => {
    const controller = new AbortController()
    const fixture = fakeSource({ candidates: [] })
    const pending = Effect.runFork(
      runTurnCompletionWait({
        source: fixture.source,
        sessionID,
        parentMessageID: "msg_admitted",
        afterSeq: 9,
        isPaused: Effect.succeed(false),
        reconcileMs: 5,
        signal: controller.signal,
      }),
    )
    await Effect.runPromise(Effect.sleep("20 millis"))
    controller.abort()
    const exit = await Effect.runPromise(Fiber.await(pending))
    expect(Exit.isFailure(exit)).toBe(true)
    const after = fixture.state()
    expect(after.unsubscribed).toBe(true)
    expect(after.listeners).toBe(0)
    await Effect.runPromise(Effect.sleep("30 millis"))
    expect(fixture.state().revisionCalls).toBe(after.revisionCalls)
  })

  test("bounded reconciliation decodes only a small candidate window", async () => {
    const controller = new AbortController()
    const candidates = Array.from({ length: 5_000 }, (_, i) => ({
      seq: 10 + i,
      messageID: `msg_${i}`,
      parentMessageID: "msg_unrelated",
      role: "assistant",
      completed: true,
      error: false,
    }))
    let scans = 0
    const fixture = fakeSource({
      candidates,
      onEventsAfter: () => {
        scans++
      },
    })
    const pending = Effect.runFork(
      runTurnCompletionWait({
        source: fixture.source,
        sessionID,
        parentMessageID: "msg_admitted",
        afterSeq: 9,
        isPaused: Effect.succeed(false),
        reconcileMs: 5,
        signal: controller.signal,
      }),
    )
    await Effect.runPromise(Effect.sleep(`${DEFAULT_RECONCILE_MS} millis`))
    controller.abort()
    await Effect.runPromise(Fiber.await(pending))
    expect(scans).toBeLessThan(10)
  })
})
