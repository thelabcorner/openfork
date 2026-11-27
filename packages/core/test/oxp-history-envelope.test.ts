import { expect, test } from "bun:test"
import { Schema } from "effect"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"
import {
  buildAdmitted,
  buildEnvelope,
  buildSettled,
  canonicalJson,
  HistoryEnvelopeError,
  MAX_CANONICAL_BYTES,
  verifyEnvelope,
} from "../src/oxp-activity/history-envelope"

const activityID = OxpActivity.ActivityID.make("oxpa_s0_test")
const invocationID = OxpActivity.InvocationID.make("oxpi_s0_test")
const eventID = EventV2.ID.create()

function legacyAdmitted(request: Record<string, unknown>) {
  return {
    activityID,
    invocationID,
    hostRunID: "host-s0",
    observedEpoch: 7,
    plane: "augmentation" as const,
    tool: "read",
    action: "read",
    rootID: "root-s0",
    rootAlias: "root",
    request,
    requestProvenance: "original",
    requestPayloadState: "inline",
    truncated: true,
    redacted: false,
    mediaOmitted: false,
    startedAt: 1700000000000,
    turnKind: "attributed" as const,
  }
}

function legacySettled(outcome: Record<string, unknown>) {
  return {
    activityID,
    invocationID,
    status: "success" as const,
    errorCode: undefined,
    mutationAttempted: true,
    mutationCommitted: true,
    outcome,
    outcomeProvenance: "original",
    outcomePayloadState: "inline",
    truncated: false,
    redacted: true,
    mediaOmitted: false,
    completedAt: 1700000000100,
  }
}

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    return error instanceof HistoryEnvelopeError ? error.code : "UNKNOWN"
  }
}

test("admitted and settled builders match the legacy producer data and schema encoding", () => {
  const request = { args: { path: "src/index.ts", nested: ["a", "b"] }, capture: { truncated: true } }
  const admitted = buildAdmitted(
    {
      activityID,
      invocationID,
      hostRunID: "host-s0",
      observedEpoch: 7,
      plane: "augmentation",
      tool: "read",
      action: "read",
      rootID: "root-s0",
      rootAlias: "root",
      request,
      turnKind: "attributed",
      truncated: true,
      redacted: false,
      mediaOmitted: false,
    },
    { eventID, startedAt: 1700000000000 },
  )
  expect(admitted.data).toEqual(legacyAdmitted(request))
  const encoded = Schema.encodeUnknownSync(OxpActivity.HistoryEvent.InvocationAdmitted.data)(admitted.data)
  const legacyEncoded = Schema.encodeUnknownSync(OxpActivity.HistoryEvent.InvocationAdmitted.data)(legacyAdmitted(request))
  expect(JSON.stringify(encoded)).toBe(JSON.stringify(legacyEncoded))

  const outcome = { output: "ok", structured: { exitCode: 0 } }
  const settled = buildSettled(
    {
      activityID,
      invocationID,
      status: "success",
      mutationAttempted: true,
      mutationCommitted: true,
      outcome,
      truncated: false,
      redacted: true,
      mediaOmitted: false,
    },
    { eventID, completedAt: 1700000000100 },
  )
  expect(settled.data as unknown).toEqual(legacySettled(outcome))
})

test("source mutation after build cannot change canonical bytes, digest, or frozen data", () => {
  const request = { args: { path: "src/index.ts" } }
  const built = buildAdmitted(
    { activityID, invocationID, hostRunID: "host-s0", plane: "augmentation", tool: "read", request, turnKind: "attributed" },
    { eventID, startedAt: 1 },
  )
  const text = built.canonicalText
  const digest = built.digest
  request.args.path = "mutated"
  expect(built.canonicalText).toBe(text)
  expect(built.digest).toBe(digest)
  expect((built.data as unknown as { request: { args: { path: string } } }).request.args.path).toBe("src/index.ts")
  expect(Object.isFrozen(built.data)).toBe(true)
})

test("same payload yields the same digests; different event ID changes only the envelope digest", () => {
  const input = { activityID, invocationID, hostRunID: "host-s0", plane: "augmentation" as const, tool: "read", turnKind: "attributed" as const }
  const first = buildAdmitted(input, { eventID, startedAt: 1 })
  const second = buildAdmitted(input, { eventID, startedAt: 1 })
  const third = buildAdmitted(input, { eventID: EventV2.ID.create(), startedAt: 1 })
  expect(first.digest).toBe(second.digest)
  expect(first.payloadDigest).toBe(second.payloadDigest)
  expect(first.digest).not.toBe(third.digest)
  expect(first.payloadDigest).toBe(third.payloadDigest)
  expect(verifyEnvelope(first)).toBe(true)
  expect(errorCode(() => verifyEnvelope({ ...first, digest: "0".repeat(64) }))).toBe("DIGEST_MISMATCH")
  const corruptBytes = { ...first, canonicalBytes: new Uint8Array(first.canonicalBytes) }
  corruptBytes.canonicalBytes[0] ^= 0xff
  expect(errorCode(() => verifyEnvelope(corruptBytes))).toBe("DIGEST_MISMATCH")
  expect(errorCode(() => verifyEnvelope({ ...first, bytes: first.bytes + 1 }))).toBe("DIGEST_MISMATCH")
  expect(errorCode(() => verifyEnvelope({ ...first, canonicalText: first.canonicalText + "x" }))).toBe("DIGEST_MISMATCH")
  expect(errorCode(() => verifyEnvelope({ ...first, eventVersion: 99 }))).toBe("VERSION_MISMATCH")
  expect(errorCode(() => verifyEnvelope({ ...first, eventType: "bad" }))).toBe("WRONG_EVENT_TYPE")
})

test("exact producer payload wins over a different detail-like object and fallback settle changes shape", () => {
  const producerRequest = { args: { path: "producer.ts" } }
  const built = buildAdmitted(
    { activityID, invocationID, hostRunID: "host-s0", plane: "augmentation", tool: "read", request: producerRequest, turnKind: "attributed" },
    { eventID, startedAt: 1 },
  )
  expect(built.canonicalText).toContain("producer.ts")
  expect(built.canonicalText).not.toContain("detail.ts")
  const normal = buildSettled(
    { activityID, invocationID, status: "success", outcome: { output: "real" } },
    { eventID, completedAt: 1 },
  )
  const fallback = buildSettled(
    { activityID, invocationID, status: "success", outcome: {}, payloadState: "unavailable" },
    { eventID, completedAt: 1 },
  )
  expect(normal.digest).not.toBe(fallback.digest)
})

test("canonicalization is key-order independent and rejects non-JSON or invalid IDs", () => {
  expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}')
  // JSON data properties named __proto__ must influence the digest; they must
  // not invoke a prototype setter and vanish from the canonical envelope.
  const hostileKey = JSON.parse('{"__proto__":{"role":"admin"},"safe":1}')
  expect(canonicalJson(hostileKey)).toBe('{"__proto__":{"role":"admin"},"safe":1}')
  expect(canonicalJson(hostileKey)).not.toBe(canonicalJson({ safe: 1 }))
  expect(errorCode(() => canonicalJson({ value: undefined }))).toBe("NON_JSON")
  expect(errorCode(() => canonicalJson({ value: Number.NaN }))).toBe("NON_JSON")
  expect(errorCode(() => canonicalJson({ value: -0 }))).toBe("NON_JSON")
  const cycle: Record<string, unknown> = {}
  cycle.self = cycle
  expect(errorCode(() => canonicalJson(cycle))).toBe("NON_JSON")
  expect(errorCode(() => buildAdmitted({ activityID, invocationID, hostRunID: "h", plane: "augmentation", tool: "read", turnKind: "attributed" }, { eventID: "bad", startedAt: 1 }))).toBe("INVALID_EVENT_ID")
})

test("non-durable and wrong history types fail closed; payload cap is canonical UTF-8 bytes", () => {
  const nonDurable = { type: "test.s0.nondurable", data: Schema.String } as never
  expect(errorCode(() => buildEnvelope(nonDurable, { eventID, data: { value: "x" } }))).toBe("NON_DURABLE")
  expect(errorCode(() => buildEnvelope(OxpActivity.HistoryEvent.InvocationProgress, { eventID, data: {} }))).toBe("WRONG_EVENT_TYPE")
  const atCap = buildAdmitted(
    { activityID, invocationID, hostRunID: "h", plane: "augmentation", tool: "read", request: { blob: "x".repeat(MAX_CANONICAL_BYTES - 2_000) }, turnKind: "attributed" },
    { eventID, startedAt: 1 },
  )
  expect(atCap.bytes).toBeLessThanOrEqual(MAX_CANONICAL_BYTES)
  expect(errorCode(() => buildAdmitted(
    { activityID, invocationID, hostRunID: "h", plane: "augmentation", tool: "read", request: { blob: "x".repeat(MAX_CANONICAL_BYTES) }, turnKind: "attributed" },
    { eventID, startedAt: 1 },
  ))).toBe("PAYLOAD_TOO_LARGE")
})
