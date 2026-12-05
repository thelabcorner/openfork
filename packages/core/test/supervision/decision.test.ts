import { describe, expect, test } from "bun:test"
import { Supervision, validateCoverage } from "@opencode-ai/schema/supervision"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { materializeDecision, validateDecision, type ReviewContext } from "../../src/supervision/decision"

const anchor: Supervision.Frontier = {
  workerSessionID: SessionID.make("ses_worker"),
  supervisionID: Supervision.ID.make("csm_test"),
  epoch: 1,
  objectiveRevision: 2,
  workerRootMessageID: SessionMessage.ID.make("msg_root"),
  executionGeneration: 3,
  attemptID: "attempt-4",
  sequence: 10,
}
const action: Supervision.ActionKey = {
  ...anchor, sequence: 8, callID: "call-5", leaf: "fixture", argsDigest: "a".repeat(64), proposalNonce: "nonce-6",
}
const context: ReviewContext = {
  anchor, evidenceRefs: ["ev1", "ev2"],
  offeredActions: [{ targetID: "target-1", action, expiresAt: 200 }],
  allowed: ["observe", "advise", "steer", "approve_action", "veto"],
}
const report = { confidence: "high", reason: "Observed incorrect assumption", evidenceRefs: ["ev1"] } as const

describe("CSM decision boundary", () => {
  test("materializes host identity and actionable guidance from a strictly decoded model verdict", () => {
    const result = materializeDecision({ ...report, kind: "steer", guidance: "Use the verified result." }, context, 100)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.reason)
    expect(result.value.anchor).toEqual(anchor)
    expect(result.value.id).toStartWith("csd_")
    expect(result.value.kind).toBe("steer")
    expect(validateDecision(result.value).ok).toBe(true)
  })
  test("permits productive no-op without an evidence ref", () => {
    expect(materializeDecision({ kind: "observe", confidence: "low", reason: "No material issue", evidenceRefs: [] }, context, 100).ok).toBe(true)
  })
  test("maps only the currently offered exact action and host expiry", () => {
    const result = materializeDecision({ ...report, kind: "veto", targetID: "target-1" }, context, 100)
    expect(result.ok).toBe(true)
    if (!result.ok || result.value.kind !== "veto") throw new Error("expected veto")
    expect(result.value.action).toEqual(action)
    expect(result.value.expiresAt).toBe(200)
    expect(validateDecision({ ...result.value, action: { ...action, attemptID: "old" } }).ok).toBe(false)
    expect(validateDecision({ ...result.value, action: { ...action, argsDigest: "bad" } }).ok).toBe(false)
  })
  test("rejects extra authority fields, missing guidance/evidence, foreign evidence, disabled decisions and malformed shapes", () => {
    const valid = { ...report, kind: "steer", guidance: "Correct course" }
    for (const raw of [
      { ...valid, sessionID: "ses_other" },
      { ...valid, anchor },
      { ...valid, confidence: "certain" },
      { ...valid, evidenceRefs: [] },
      { ...valid, evidenceRefs: ["foreign"] },
      { ...valid, evidenceRefs: Array(9).fill("ev1") },
      { ...valid, guidance: "" },
      { ...valid, guidance: "😀".repeat(1100) },
      { ...valid, reason: "😀".repeat(260) },
      { ...valid, kind: "interrupt" },
      { kind: "steer", ...report },
      { ...report, kind: "approve_action", targetID: "foreign" },
      { ...report, kind: "approve_action", targetID: "target-1", confidence: "low" },
      { ...report, kind: "approve_action", targetID: "target-1", action },
    ]) expect(materializeDecision(raw, context, 100).ok).toBe(false)
  })
  test("rejects stale and expired offered proposals even if a model chooses an offered id", () => {
    const raw = { ...report, kind: "approve_action", targetID: "target-1" }
    expect(materializeDecision(raw, context, 200).ok).toBe(false)
    const stale = { ...context, offeredActions: [{ targetID: "target-1", action: { ...action, epoch: 2 }, expiresAt: 200 }] }
    expect(materializeDecision(raw, stale, 100).ok).toBe(false)
  })
  test("rejects impossible coverage watermarks and reversed gaps", () => {
    for (const coverage of [
      { producedThrough: 1, relayedThrough: 9, observedThrough: 0, reviewedThrough: 10, availableReasoning: "unavailable", bytes: 0 },
      { producedThrough: 4, relayedThrough: 4, observedThrough: 4, reviewedThrough: 4, gap: { from: 20, to: 10 }, availableReasoning: "unavailable", bytes: 0 },
      { producedThrough: 4, relayedThrough: 4, observedThrough: 4, reviewedThrough: 4, gap: { from: 0, to: 1 }, availableReasoning: "unavailable", bytes: 0 },
    ]) expect(validateCoverage(coverage)).toBe(false)
  })
  test("accepts coherent coverage and a well-formed nonempty gap", () => {
    const coverage = {
      producedThrough: 10, relayedThrough: 9, observedThrough: 8, reviewedThrough: 7,
      gap: { from: 3, to: 4 }, availableReasoning: "exposed", bytes: 128,
    }
    expect(validateCoverage(coverage)).toBe(true)
  })
  test("retains a caller-supplied stable decision identity for replayed verdicts", () => {
    const stableID = "csd_replay_stable_identity"
    const first = materializeDecision({ ...report, kind: "steer", guidance: "Use the verified result." }, context, 100, stableID)
    const second = materializeDecision({ ...report, kind: "steer", guidance: "Use the verified result." }, context, 100, stableID)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error("expected replayable verdicts")
    expect(second.value.id).toBe(first.value.id)
  })
})