import { describe, expect, test } from "bun:test"
import {
  beginWorkerAttempt,
  observeWorkerAttempt,
  tapWorkerSessionEvent,
} from "../../src/supervision/processor-tap"

const identity = {
  sessionID: "ses_csm_attempt",
  assistantMessageID: "msg_csm_attempt",
  attemptID: "attempt_1",
  requestSentAt: 1234,
} as const

describe("CSM physical-attempt tap", () => {
  test("observer sees the exact started/delta/finished sequence before a request finishes", () => {
    const observed: Array<{ kind: string; attemptID: string; text?: string }> = []
    const unobserve = observeWorkerAttempt(identity.sessionID, (signal) => {
      observed.push({
        kind: signal.kind,
        attemptID: signal.attempt.attemptID,
        ...(signal.kind === "event" && signal.event.kind === "text_delta" ? { text: signal.event.text } : {}),
      })
    })
    try {
      const active = beginWorkerAttempt(identity)
      tapWorkerSessionEvent(identity.sessionID, {
        kind: "text_delta", text: "partial-first-prefix", partID: "prt_a",
      })
      expect(observed).toEqual([
        { kind: "started", attemptID: identity.attemptID },
        { kind: "event", attemptID: identity.attemptID, text: "partial-first-prefix" },
      ])
      active.finish()
      active.finish()
      tapWorkerSessionEvent(identity.sessionID, {
        kind: "text_delta", text: "late-should-be-ignored", partID: "prt_a",
      })
      expect(observed).toEqual([
        { kind: "started", attemptID: identity.attemptID },
        { kind: "event", attemptID: identity.attemptID, text: "partial-first-prefix" },
        { kind: "finished", attemptID: identity.attemptID },
      ])
    } finally { unobserve() }
  })

  test("a stale finish cannot detach a newer physical retry or misattribute its deltas", () => {
    const observed: string[] = []
    const unobserve = observeWorkerAttempt(identity.sessionID, (signal) => {
      observed.push(signal.kind + ":" + signal.attempt.attemptID)
    })
    try {
      const old = beginWorkerAttempt(identity)
      const newer = beginWorkerAttempt({ ...identity, attemptID: "attempt_2", requestSentAt: 2345 })
      old.finish()
      tapWorkerSessionEvent(identity.sessionID, {
        kind: "reasoning_delta", reasoning: "provider-visible summary", partID: "prt_r",
      })
      newer.finish()
      expect(observed).toEqual([
        "started:attempt_1",
        "finished:attempt_1",
        "started:attempt_2",
        "event:attempt_2",
        "finished:attempt_2",
      ])
    } finally { unobserve() }
  })

  test("attempts for unrelated sessions and unsubscribed observers stay isolated", () => {
    const observed: string[] = []
    const stop = observeWorkerAttempt(identity.sessionID, (signal) => observed.push(signal.kind))
    const foreign = beginWorkerAttempt({ ...identity, sessionID: "ses_foreign" })
    tapWorkerSessionEvent("ses_foreign", { kind: "text_delta", text: "foreign", partID: "prt_f" })
    foreign.finish()
    stop()
    const own = beginWorkerAttempt(identity)
    tapWorkerSessionEvent(identity.sessionID, { kind: "text_delta", text: "after-unsubscribe", partID: "prt_a" })
    own.finish()
    expect(observed).toEqual([])
  })
})
