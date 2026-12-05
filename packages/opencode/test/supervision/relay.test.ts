import { describe, expect, test } from "bun:test"
import { utf8Bytes } from "@opencode-ai/core/supervision/observation"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { createObservationRelay, type RelayWake } from "../../src/supervision/observation-relay"

const WORKER = SessionID.make("ses_relay_worker")
const AUDITOR = SessionID.make("ses_relay_auditor")
const OTHER_WORKER = SessionID.make("ses_relay_other_worker")
const pair = (epoch = 1): Supervision.PairKey => ({
  workerSessionID: WORKER,
  supervisionID: Supervision.ID.make("csm_relay"),
  epoch,
})
const otherPair = (): Supervision.PairKey => ({
  workerSessionID: OTHER_WORKER,
  supervisionID: Supervision.ID.make("csm_relay"),
  epoch: 1,
})
const base = (key: Supervision.PairKey = pair(), attemptID = "attempt-1", executionGeneration = 1) => ({
  ...key,
  objectiveRevision: 1,
  workerRootMessageID: SessionMessage.ID.make("msg_relay_root"),
  executionGeneration,
  attemptID,
})
const text = (value: string, partID = "part-1") => ({ kind: "text_delta" as const, capturedAt: 1, text: value, partID })
const attach = (relay: ReturnType<typeof createObservationRelay>, attemptID = "attempt-1", generation = 1) =>
  relay.attach({ frontier: base(pair(), attemptID, generation), originSessionID: WORKER })

function manualScheduler() {
  const tasks: Array<() => void> = []
  return {
    schedule: (task: () => void) => {
      tasks.push(task)
    },
    flush: () => {
      while (tasks.length > 0) tasks.shift()!()
    },
    pending: () => tasks.length,
  }
}

describe("CSM observation relay", () => {
  test("orders chunks, reasoning, part boundaries and control events with one monotonic sequence", () => {
    const scheduler = manualScheduler()
    const wakes: RelayWake[] = []
    const relay = createObservationRelay({
      schedule: scheduler.schedule,
      notify: (items) => {
        wakes.push(...items)
      },
    })
    const handle = attach(relay)
    expect(handle.ok).toBe(true)
    if (!handle.ok) return

    const results = [
      relay.offer(handle.handle, text("Hel")),
      relay.offer(handle.handle, { kind: "reasoning_delta", capturedAt: 1, reasoning: "consider", partID: "reasoning-1" }),
      relay.offer(handle.handle, { kind: "part_boundary", capturedAt: 1, partID: "part-1" }),
      relay.offer(handle.handle, text("lo")),
      relay.offer(handle.handle, { kind: "tool_proposed", capturedAt: 1, partID: "part-2", detail: "read fixture" }),
    ]

    expect(results.map((result) => result.status)).toEqual([
      "offered",
      "offered",
      "offered",
      "offered",
      "offered",
    ])
    expect(results.map((result) => (result.status === "offered" ? result.sequence : -1))).toEqual([1, 2, 3, 4, 5])

    const produced = relay.coverage(pair())
    expect(produced.producedThrough).toBe(5)
    expect(produced.relayedThrough).toBe(0)
    expect(produced.observedThrough).toBe(0)
    expect(produced.reviewedThrough).toBe(0)

    expect(scheduler.pending()).toBe(1)
    expect(wakes).toHaveLength(0)
    scheduler.flush()
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.producedThrough).toBe(5)
    expect(wakes[0]?.pair).toEqual(pair())

    const window = relay.snapshot(pair(), 0)
    expect(window.events.map((event) => event.kind)).toEqual([
      "text_delta",
      "reasoning_delta",
      "part_boundary",
      "text_delta",
      "tool_proposed",
    ])
    expect(window.events.map((event) => event.frontier.sequence)).toEqual([1, 2, 3, 4, 5])
    expect(window.events[0]?.text).toBe("Hel")
    expect(window.events[3]?.text).toBe("lo")
    expect(window.events.every((event) => event.frontier.workerSessionID === WORKER)).toBe(true)
    expect(relay.coverage(pair()).relayedThrough).toBe(5)

    expect(relay.acknowledge(pair(), { observedThrough: 3 })).toEqual({ observed: true, reviewed: false })
    expect(relay.acknowledge(pair(), { reviewedThrough: 2 })).toEqual({ observed: false, reviewed: true })
    const covered = relay.coverage(pair())
    expect([covered.producedThrough, covered.relayedThrough, covered.observedThrough, covered.reviewedThrough]).toEqual([
      5,
      5,
      3,
      2,
    ])
  })

  test("fences superseded and detached attempts without renumbering the pair sequence", () => {
    const relay = createObservationRelay()
    const first = attach(relay, "attempt-1", 1)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(relay.offer(first.handle, text("first"))).toMatchObject({ status: "offered", sequence: 1 })

    const second = attach(relay, "attempt-2", 2)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(relay.offer(first.handle, text("late"))).toEqual({ status: "stale" })
    expect(relay.offer(second.handle, text("second"))).toMatchObject({ status: "offered", sequence: 2 })
    expect(relay.detach(second.handle)).toBe(true)
    expect(relay.offer(second.handle, text("after detach"))).toEqual({ status: "stale" })
    expect(relay.detach(second.handle)).toBe(false)
    expect(relay.coverage(pair()).producedThrough).toBe(2)

    const window = relay.snapshot(pair(), 0)
    expect(window.events.map((event) => event.frontier.attemptID)).toEqual(["attempt-1", "attempt-2"])
    expect(window.events.map((event) => event.frontier.executionGeneration)).toEqual([1, 2])
  })

  test("retiring an epoch never resurrects old handles or resets its sequence", () => {
    const relay = createObservationRelay()
    const first = attach(relay)
    if (!first.ok) throw new Error("attach failed")
    expect(relay.offer(first.handle, text("first"))).toMatchObject({status:"offered",sequence:1})
    expect(relay.closePair(pair())).toBe(true)
    expect(attach(relay)).toEqual({ok:false,reason:"stale"})
    const next = relay.attach({frontier:base(pair(2),"attempt-2",2),originSessionID:WORKER})
    if (!next.ok) throw new Error("new epoch attach failed")
    expect(relay.offer(first.handle,text("late"))).toEqual({status:"stale"})
    expect(relay.offer(next.handle,text("next"))).toMatchObject({status:"offered",sequence:1})
  })

  test("rejects auditor self-feed and non-worker origins at authoritative attach", () => {
    const relay = createObservationRelay()
    expect(
      relay.attach({ frontier: base(pair()), originSessionID: AUDITOR, auditorSessionID: AUDITOR }),
    ).toEqual({ ok: false, reason: "self_feed" })
    expect(relay.attach({ frontier: base(pair()), originSessionID: AUDITOR })).toEqual({
      ok: false,
      reason: "foreign_origin",
    })
    expect(
      relay.attach({ frontier: base(pair()), originSessionID: WORKER, auditorSessionID: WORKER }),
    ).toEqual({ ok: false, reason: "self_feed" })
    expect(relay.coverage(pair()).producedThrough).toBe(0)

    const accepted = relay.attach({ frontier: base(pair()), originSessionID: WORKER, auditorSessionID: AUDITOR })
    expect(accepted.ok).toBe(true)
  })

  test("keeps disabled relays entirely unused and scopes snapshots to the exact pair", () => {
    const scheduler = manualScheduler()
    let notifications = 0
    const disabled = createObservationRelay({
      enabled: false,
      schedule: scheduler.schedule,
      notify: () => {
        notifications++
      },
    })
    expect(disabled.attach({ frontier: base(pair()), originSessionID: WORKER })).toEqual({
      ok: false,
      reason: "disabled",
    })
    expect(disabled.snapshot(pair(), 0).events).toEqual([])
    scheduler.flush()
    expect(notifications).toBe(0)

    const relay = createObservationRelay()
    const handle = attach(relay)
    if (!handle.ok) throw new Error("attach failed")
    relay.offer(handle.handle, text("scoped"))
    expect(relay.coverage(otherPair()).producedThrough).toBe(0)
    expect(relay.snapshot(otherPair(), 0).events).toEqual([])
    expect(relay.coverage(pair(2)).producedThrough).toBe(0)
    expect(relay.snapshot(pair(2), 0).events).toEqual([])
  })

  test("bounds the data lane to 512 records and reports an explicit recoverable gap", () => {
    const relay = createObservationRelay()
    const handle = attach(relay)
    if (!handle.ok) throw new Error("attach failed")
    for (let index = 0; index < 600; index++) {
      expect(relay.offer(handle.handle, text("x"))).toMatchObject({ status: "offered" })
    }
    const covered = relay.coverage(pair())
    expect(covered.producedThrough).toBe(600)
    expect(covered.dataRecords).toBe(512)
    expect(covered.lostRecords).toBe(88)
    expect(covered.gap).toEqual({ from: 1, to: 88 })

    const window = relay.snapshot(pair(), 0, { maxEvents: 1 })
    expect(window.gap).toEqual({ from: 1, to: 88 })
    expect(window.recovery?.ref).toContain("csm_gap")
    expect(window.events[0]?.frontier.sequence).toBe(89)
  })

  test("bounds the data lane to 64 KiB of sanitized UTF-8 payload", () => {
    const relay = createObservationRelay()
    const handle = attach(relay)
    if (!handle.ok) throw new Error("attach failed")
    for (let index = 0; index < 5; index++) {
      expect(relay.offer(handle.handle, text("a".repeat(16000)))).toMatchObject({
        status: "offered",
        bytes: 16000,
      })
    }
    const covered = relay.coverage(pair())
    expect(covered.producedThrough).toBe(5)
    expect(covered.dataBytes).toBeLessThanOrEqual(64 * 1024)
    expect(covered.dataRecords).toBe(4)
    expect(covered.lostRecords).toBe(1)
    expect(covered.gap).toEqual({ from: 1, to: 1 })
    expect(relay.snapshot(pair(), 0).events[0]?.frontier.sequence).toBe(2)
  })

  test("truncates a single sanitized event at 16 KiB without splitting UTF-8", () => {
    const relay = createObservationRelay()
    const handle = attach(relay)
    if (!handle.ok) throw new Error("attach failed")

    const ascii = relay.offer(handle.handle, text("a".repeat(20000)))
    expect(ascii).toMatchObject({ status: "offered", bytes: 16 * 1024, truncated: true })
    const unicode = relay.offer(handle.handle, text("€".repeat(6000)))
    expect(unicode).toMatchObject({ status: "offered", truncated: true })

    const window = relay.snapshot(pair(), 0)
    const first = window.events[0]
    const second = window.events[1]
    expect(first?.truncated).toBe(true)
    expect(first?.originalBytes).toBe(20000)
    expect(utf8Bytes(first?.text ?? "")).toBe(16 * 1024)
    expect(second?.truncated).toBe(true)
    expect(utf8Bytes(second?.text ?? "")).toBeLessThanOrEqual(16 * 1024)
    expect((second?.text ?? "").endsWith("\uFFFD")).toBe(false)
  })

  test("bounds the control lane to 32 records and fails a 33rd critical event visibly", () => {
    const relay = createObservationRelay()
    const handle = attach(relay)
    if (!handle.ok) throw new Error("attach failed")
    for (let index = 0; index < 32; index++) {
      expect(
        relay.offer(handle.handle, { kind: "tool_proposed", capturedAt: 1, partID: `call-${index}`, detail: "fixture" }),
      ).toMatchObject({ status: "offered", sequence: index + 1 })
    }
    const overflow = relay.offer(handle.handle, {
      kind: "tool_proposed",
      capturedAt: 1,
      partID: "call-overflow",
      detail: "critical",
    })
    expect(overflow.status).toBe("control_overflow")
    if (overflow.status !== "control_overflow") return
    expect(overflow.sequence).toBe(33)
    expect(overflow.gap).toEqual({ from: 33, to: 33 })
    expect(overflow.recovery.ref).toContain("csm_gap")

    const covered = relay.coverage(pair())
    expect(covered.producedThrough).toBe(33)
    expect(covered.controlRecords).toBe(32)
    expect(covered.controlOverflow).toBe(1)
    expect(covered.lostRecords).toBe(1)

    const window = relay.snapshot(pair(), 0)
    expect(window.events).toHaveLength(32)
    expect(window.events[0]?.frontier.sequence).toBe(1)
    expect(window.gap).toEqual({ from: 33, to: 33 })
  })

  test("rejects opaque provider metadata, raw tool inputs and kind-incompatible payloads", () => {
    const relay = createObservationRelay()
    const handle = attach(relay)
    if (!handle.ok) throw new Error("attach failed")

    expect(
      relay.offer(handle.handle, {
        kind: "text_delta",
        capturedAt: 1,
        text: "hello",
        providerMetadata: { signature: "opaque" },
      } as never),
    ).toEqual({ status: "rejected", reason: "invalid_event_shape" })
    expect(
      relay.offer(handle.handle, {
        kind: "leftover",
        capturedAt: 1,
        detail: "fixture",
        rawToolInput: { path: "secret" },
      } as never),
    ).toEqual({ status: "rejected", reason: "invalid_event_shape" })
    expect(
      relay.offer(handle.handle, { kind: "tool_started", capturedAt: 1, text: "raw tool arguments" } as never),
    ).toEqual({ status: "rejected", reason: "unexpected_text" })
    expect(relay.offer(handle.handle, text(""))).toEqual({ status: "rejected", reason: "text_required" })
    expect(relay.coverage(pair()).producedThrough).toBe(0)

    expect(
      relay.offer(handle.handle, text("Authorization: Bearer abcdef1234567890 key sk-ABCDEFGHIJKLMNOPQRST")),
    ).toMatchObject({ status: "offered" })
    const event = relay.snapshot(pair(), 0).events[0]
    expect(event?.text).not.toContain("abcdef1234567890")
    expect(event?.text).not.toContain("sk-ABCDEFGHIJKLMNOPQRST")
    expect(event?.text).toContain("[redacted]")
    expect(event && "providerMetadata" in event).toBe(false)
    expect(event && "rawToolInput" in event).toBe(false)
  })

  test("notifies once per coalesced turn without awaiting the wake callback", async () => {
    const scheduler = manualScheduler()
    let syncCalls = 0
    const throwing = createObservationRelay({
      schedule: scheduler.schedule,
      notify: () => {
        syncCalls++
        throw new Error("notify failure")
      },
    })
    const throwingHandle = attach(throwing)
    if (!throwingHandle.ok) throw new Error("attach failed")
    const first = throwing.offer(throwingHandle.handle, text("a"))
    const second = throwing.offer(throwingHandle.handle, text("b"))
    expect(first).not.toBeInstanceOf(Promise)
    expect(second).not.toBeInstanceOf(Promise)
    expect(syncCalls).toBe(0)
    expect(scheduler.pending()).toBe(1)
    expect(() => scheduler.flush()).not.toThrow()
    expect(syncCalls).toBe(1)
    expect(throwing.offer(throwingHandle.handle, text("c"))).toMatchObject({ status: "offered" })

    const asyncScheduler = manualScheduler()
    let asyncCalls = 0
    const pending = createObservationRelay({
      schedule: asyncScheduler.schedule,
      notify: () => {
        asyncCalls++
        return new Promise<void>(() => {})
      },
    })
    const pendingHandle = attach(pending)
    if (!pendingHandle.ok) throw new Error("attach failed")
    expect(pending.offer(pendingHandle.handle, text("x"))).toMatchObject({ status: "offered" })
    asyncScheduler.flush()
    expect(asyncCalls).toBe(1)
    await Promise.resolve()
  })

  test("snapshots within an explicit budget and advances relayed, observed and reviewed watermarks separately", () => {
    const relay = createObservationRelay()
    const handle = attach(relay)
    if (!handle.ok) throw new Error("attach failed")
    for (let index = 0; index < 5; index++) relay.offer(handle.handle, text(`chunk-${index}`))

    const first = relay.snapshot(pair(), 0, { maxEvents: 2 })
    expect(first.events.map((event) => event.frontier.sequence)).toEqual([1, 2])
    expect(first.hasMore).toBe(true)
    expect(relay.coverage(pair()).relayedThrough).toBe(2)

    const second = relay.snapshot(pair(), first.throughSequence, { maxEvents: 2 })
    expect(second.events.map((event) => event.frontier.sequence)).toEqual([3, 4])
    expect(relay.coverage(pair()).relayedThrough).toBe(4)
    expect(relay.acknowledge(pair(), { observedThrough: 4 })).toEqual({ observed: true, reviewed: false })
    expect(relay.acknowledge(pair(), { reviewedThrough: 4 })).toEqual({ observed: false, reviewed: true })

    const third = relay.snapshot(pair(), second.throughSequence, { maxEvents: 2 })
    expect(third.events.map((event) => event.frontier.sequence)).toEqual([5])
    expect(third.hasMore).toBe(false)
    expect(relay.coverage(pair()).relayedThrough).toBe(5)
  })

  test("reports reasoning availability honestly and makes it exposed only when reasoning arrives", () => {
    const unavailable = createObservationRelay()
    const handle = attach(unavailable)
    if (!handle.ok) throw new Error("attach failed")
    unavailable.offer(handle.handle, text("plain text"))
    expect(unavailable.coverage(pair()).availableReasoning).toBe("unavailable")
    unavailable.offer(handle.handle, { kind: "reasoning_delta", capturedAt: 1, reasoning: "visible" })
    expect(unavailable.coverage(pair()).availableReasoning).toBe("exposed")

    const summary = createObservationRelay()
    const summaryHandle = summary.attach({
      frontier: base(pair()),
      originSessionID: WORKER,
      reasoning: "summary",
    })
    expect(summaryHandle.ok).toBe(true)
    expect(summary.coverage(pair()).availableReasoning).toBe("summary")
  })
})
