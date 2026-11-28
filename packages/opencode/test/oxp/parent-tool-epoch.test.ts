import { describe, expect, test } from "bun:test"
import { OxpParentToolEpoch } from "@/oxp/parent-tool-epoch"

const MINUTE = 60_000
const chat = (value: string) =>
  ({
    scheme: "openai/session",
    value,
    scope: "conversation",
  }) as const

describe("OXP parent tool observation spans", () => {
  test("keeps the original anchor and emits only one 20-minute handoff advisory", () => {
    let now = 0
    const tracker = OxpParentToolEpoch.makeTracker({ now: () => now })
    const session = chat("chatgpt-parent-a")

    const first = tracker.observe(session)
    expect(first).toMatchObject({ state: "active", epoch: 1, observedAgeMs: 0, shouldRemind: false })

    for (const minutes of [5, 10, 19]) {
      now = minutes * MINUTE
      expect(tracker.observe(session)).toMatchObject({
        epoch: 1,
        observedAgeMs: minutes * MINUTE,
        shouldRemind: false,
      })
    }
    now = OxpParentToolEpoch.HANDOFF_AFTER_MS
    expect(tracker.observe(session)).toMatchObject({
      state: "handoff-recommended",
      epoch: 1,
      observedAgeMs: 20 * MINUTE,
      shouldRemind: true,
    })
    now += 30_000
    expect(tracker.observe(session)).toMatchObject({ epoch: 1, shouldRemind: false })
    expect(tracker.stats()).toMatchObject({ parentEpochs: 1, parentEpochReminders: 1, trackedParents: 1 })
  })

  test("does not invent a new host epoch after 25/30/45/60/90 minutes", () => {
    let now = 0
    const tracker = OxpParentToolEpoch.makeTracker({ now: () => now })
    const session = chat("extended-mcp-calls")
    tracker.observe(session)
    for (const minutes of [25, 30, 45, 60, 90, 103]) {
      now = minutes * MINUTE
      const observation = tracker.observe(session)
      expect(observation).toMatchObject({
        epoch: 1,
        observedAgeMs: minutes * MINUTE,
        observedBeyondPriorBaseline: true,
      })
      expect(tracker.markSuccessfulCall(session, observation)).toBe(true)
    }
    expect(tracker.stats()).toMatchObject({
      parentEpochs: 1,
      parentEpochReminders: 1,
      callsStartedAfterPriorBaseline: 6,
      successfulCallsStartedAfterPriorBaseline: 6,
      maxSuccessfulCallStartAgeMs: 103 * MINUTE,
      successfulCallStartMilestones: { "25m": 1, "30m": 1, "45m": 1, "60m": 1, "90m": 1 },
    })
  })

  test("milestones require successful calls STARTING after thresholds, never slow completions", () => {
    let now = 0
    const tracker = OxpParentToolEpoch.makeTracker({ now: () => now })
    const session = chat("long-tool-call")
    const before = tracker.observe(session)
    now = 50 * MINUTE
    expect(tracker.markSuccessfulCall(session, before)).toBe(true)
    expect(tracker.stats()).toMatchObject({
      successfulCallsStartedAfterPriorBaseline: 0,
      maxSuccessfulCallStartAgeMs: 0,
      successfulCallStartMilestones: { "25m": 0, "30m": 0, "45m": 0, "60m": 0, "90m": 0 },
    })
    const after = tracker.observe(session)
    expect(tracker.stats().callsStartedAfterPriorBaseline).toBe(1)
    // Failed dispatch does not qualify as a successful call.
    expect(tracker.stats().successfulCallsStartedAfterPriorBaseline).toBe(0)
    expect(tracker.markSuccessfulCall(session, after)).toBe(true)
    expect(tracker.stats().successfulCallStartMilestones).toEqual({
      "25m": 1, "30m": 1, "45m": 1, "60m": 0, "90m": 0,
    })
    // Retried successful calls in this span do not inflate the span milestone.
    now += 1
    expect(tracker.markSuccessfulCall(session, tracker.observe(session))).toBe(true)
    expect(tracker.stats().successfulCallStartMilestones["45m"]).toBe(1)
  })

  test("out-of-order completions preserve successful start ordering", () => {
    let now = 0
    const tracker = OxpParentToolEpoch.makeTracker({ now: () => now })
    const session = chat("concurrent")
    const early = tracker.observe(session)
    now = 31 * MINUTE
    const late = tracker.observe(session)
    expect(tracker.markSuccessfulCall(session, late)).toBe(true)
    expect(tracker.markSuccessfulCall(session, early)).toBe(true)
    expect(tracker.stats()).toMatchObject({
      longestSuccessfulCallStartSpanMs: 31 * MINUTE,
      successfulCallStartMilestones: { "25m": 1, "30m": 1 },
    })
  })

  test("does not infer renewal after idle eviction; rejects late results from an old span", () => {
    let now = 0
    const tracker = OxpParentToolEpoch.makeTracker({ now: () => now })
    const session = chat("parent-a")
    const old = tracker.observe(session)
    expect(tracker.markDurableContinuation(session, old)).toBe(true)
    now = 2 * 60 * MINUTE
    const current = tracker.observe(session)
    expect(current).toMatchObject({ epoch: 2, observedAgeMs: 0, durableContinuationEstablished: false })
    expect(tracker.stats().parentEpochs).toBe(2)
    expect(tracker.markSuccessfulCall(session, old)).toBe(false)
    expect(tracker.markDurableContinuation(session, old)).toBe(false)
    expect(tracker.hasDurableContinuation(session)).toBe(false)
    expect(tracker.markSuccessfulCall(session, current)).toBe(true)
    expect(tracker.stats().successfulCallsStartedAfterPriorBaseline).toBe(0)
  })

  test("tracks conversations independently, without synthesizing identity", () => {
    let now = 0
    const tracker = OxpParentToolEpoch.makeTracker({ now: () => now })
    tracker.observe(chat("parent-a"))
    now = OxpParentToolEpoch.HANDOFF_AFTER_MS
    expect(tracker.observe(chat("parent-a"))).toMatchObject({ shouldRemind: true, epoch: 1 })
    expect(tracker.observe(chat("parent-b"))).toMatchObject({ shouldRemind: false, epoch: 2, observedAgeMs: 0 })
    expect(tracker.observe(undefined)).toEqual({ state: "unattributed", shouldRemind: false })
    expect(tracker.markSuccessfulCall(undefined, { state: "unattributed", shouldRemind: false })).toBe(false)
    expect(tracker.markDurableContinuation(undefined, { state: "unattributed", shouldRemind: false })).toBe(false)
    expect(tracker.stats()).toMatchObject({
      parentEpochs: 2,
      conversationCorrelatedCalls: 3,
      unattributedParentCalls: 1,
      trackedParents: 2,
    })
  })

  test("durable continuation remains established across the prior 25m baseline", () => {
    let now = 0
    const tracker = OxpParentToolEpoch.makeTracker({ now: () => now })
    const session = chat("parent-a")
    const first = tracker.observe(session)
    expect(tracker.markDurableContinuation(session, first)).toBe(true)
    now = OxpParentToolEpoch.HANDOFF_AFTER_MS
    expect(tracker.observe(session)).toMatchObject({ shouldRemind: true, durableContinuationEstablished: true })
    now = 90 * MINUTE
    expect(tracker.observe(session)).toMatchObject({ epoch: 1, durableContinuationEstablished: true })
    expect(tracker.hasDurableContinuation(session)).toBe(true)
  })

  test("only documented conversation metadata is accepted as parent identity", () => {
    expect(OxpParentToolEpoch.parentCorrelation({ "openai/session": "conversation-a" }))
      .toEqual(chat("conversation-a"))
    expect(OxpParentToolEpoch.parentCorrelation({ "openai/session": "x".repeat(1025) })).toBeUndefined()
    expect(OxpParentToolEpoch.parentCorrelation({})).toBeUndefined()
    expect(OxpParentToolEpoch.parentCorrelation({ "openai/subject": "same-user-across-conversations" }))
      .toBeUndefined()
  })

  test("bounds correlation and parent cardinality without a timer", () => {
    let now = 0
    const tracker = OxpParentToolEpoch.makeTracker({ now: () => now })
    expect(OxpParentToolEpoch.parentCorrelation({ "openai/session": "x".repeat(1025) })).toBeUndefined()
    tracker.observe(undefined)
    for (let index = 0; index < 300; index++) {
      now += 1
      tracker.observe(chat("parent-" + index))
    }
    expect(tracker.stats().trackedParents).toBeLessThanOrEqual(256)
  })

  test("metrics retain no raw session identifiers and can be snapshotted safely", () => {
    const tracker = OxpParentToolEpoch.makeTracker()
    tracker.markSuccessfulCall(chat("conversation-a"), tracker.observe(chat("conversation-a")))
    tracker.observe(chat("conversation-a"))
    tracker.observe(undefined)
    const stats = tracker.stats()
    expect(stats).toMatchObject({
      conversationCorrelatedCalls: 2,
      unattributedParentCalls: 1,
      trackedParents: 1,
    })
    expect(JSON.stringify(stats)).not.toContain("conversation-a")
    const prior = stats.successfulCallStartMilestones
    expect(Object.keys(prior)).toEqual(["25m", "30m", "45m", "60m", "90m"])
  })
})
