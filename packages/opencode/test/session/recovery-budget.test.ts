/**
 * §18 item-3 policy tests (process-local scope, honestly labelled).
 *
 * These exercise the pure recovery-budget policy. Surfaces ARE wired
 * (native/OXP/OFXP), but these unit tests do not prove executed surface/
 * decoder parity, durable/multi-host guarantees, or restart behavior; those
 * remain OPEN.
 */
import { describe, expect, test } from "bun:test"
import { RecoveryBudget } from "@/session/recovery-budget"

const epoch = { sessionID: "ses_caller", boundary: "msg_checkpoint" }

const outputOf = (text: string) => JSON.stringify({ output: text })

describe("RecoveryBudget policy", () => {
  test("conservative accounting uses serialized UTF-8 bytes, not len/4", () => {
    RecoveryBudget.reset()
    const output = outputOf("héllo 😀")
    const receipt = RecoveryBudget.admit({ epoch, output, limitBytes: 16 * 1024 })
    const bytes = Buffer.byteLength(output, "utf8")
    expect(receipt.requestedBytes).toBe(bytes)
    expect(receipt.tokensUpperBound).toBe(bytes)
    expect(receipt.tokensEstimate).toBe(Math.ceil(bytes / 4))
    expect(receipt.tokensUpperBound).toBeGreaterThan(receipt.tokensEstimate)
  })

  test("accumulates within an epoch and resets on a new admitted boundary", () => {
    RecoveryBudget.reset()
    const first = RecoveryBudget.admit({ epoch, output: outputOf("a".repeat(100)), limitBytes: 1000 })
    const second = RecoveryBudget.admit({ epoch, output: outputOf("b".repeat(200)), limitBytes: 1000 })
    expect(first.status).toBe("admitted")
    expect(second.status).toBe("admitted")
    expect(second.remainingBytes).toBeLessThan(first.remainingBytes)
    const nextEpoch = RecoveryBudget.admit({ epoch: { ...epoch, boundary: "msg_next" }, output: outputOf("c".repeat(200)), limitBytes: 1000 })
    expect(nextEpoch.status).toBe("admitted")
    expect(nextEpoch.remainingBytes).toBeGreaterThan(second.remainingBytes)
  })

  test("exhaustion admits nothing, does not charge, and offers references", () => {
    RecoveryBudget.reset()
    const output = outputOf("x".repeat(900))
    const sources = [{ id: "msg_a", range: "0:900", digest: "sha256:aaa" }]
    const first = RecoveryBudget.admit({ epoch, output, sources, limitBytes: 1000 })
    const over = RecoveryBudget.admit({ epoch, output, sources, limitBytes: 1000 })
    expect(first.status).toBe("admitted")
    expect(over.status).toBe("exhausted")
    expect(over.allowedBytes).toBe(0)
    expect(over.remainingBytes).toBeLessThan(first.remainingBytes)
    expect(over.note).toContain("Recovery budget exhausted")
    expect(over.seenSources).toHaveLength(1)
    expect(over.freshSources).toHaveLength(0)
    // A smaller request in the SAME exhausted epoch is still refused (the
    // compact refusal envelope itself consumes the small remainder).
    const small = RecoveryBudget.admit({ epoch, output: "{}", limitBytes: 1000 })
    expect(small.status).toBe("exhausted")
  })

  test("dedupe reports seen sources per epoch and refreshes in a new epoch", () => {
    RecoveryBudget.reset()
    const sources = [{ id: "msg_a", range: "0:10", digest: "sha256:aaa" }]
    const first = RecoveryBudget.admit({ epoch, output: outputOf("one"), sources })
    const second = RecoveryBudget.admit({ epoch, output: outputOf("two"), sources })
    const nextEpoch = RecoveryBudget.admit({ epoch: { ...epoch, boundary: "msg_next" }, output: outputOf("three"), sources })
    expect(first.freshSources).toHaveLength(1)
    expect(second.freshSources).toHaveLength(0)
    expect(second.seenSources).toHaveLength(1)
    expect(nextEpoch.freshSources).toHaveLength(1)
  })

  test("idempotency key replays the original decision without double charging", () => {
    RecoveryBudget.reset()
    const output = outputOf("y".repeat(300))
    const first = RecoveryBudget.admit({ epoch, output, idempotencyKey: "call_1", limitBytes: 1000 })
    const replay = RecoveryBudget.admit({ epoch, output, idempotencyKey: "call_1", limitBytes: 1000 })
    expect(first.status).toBe("admitted")
    expect(replay.duplicateRequest).toBe(true)
    expect(replay.remainingBytes).toBe(first.remainingBytes)
    const distinct = RecoveryBudget.admit({ epoch, output, idempotencyKey: "call_2", limitBytes: 1000 })
    expect(distinct.duplicateRequest).toBe(false)
    expect(distinct.remainingBytes).toBeLessThan(first.remainingBytes)
  })
})

describe("RecoveryBudget idempotency integrity (peer P0)", () => {
  test("same call identity with different output fails closed instead of replaying", () => {
    RecoveryBudget.reset()
    const first = RecoveryBudget.admit({ epoch, output: JSON.stringify({ text: "small" }), idempotencyKey: "call_1", limitBytes: 128 })
    const large = JSON.stringify({ text: "x".repeat(2000) })
    const second = RecoveryBudget.admit({ epoch, output: large, idempotencyKey: "call_1", limitBytes: 128 })
    expect(first.status).toBe("admitted")
    expect(second.status).toBe("conflict")
    expect(second.allowedBytes).toBe(0)
    expect(second.requestedBytes).toBe(Buffer.byteLength(large, "utf8"))
    expect(second.duplicateRequest).toBe(false)
    expect(second.note).toContain("not replayed")
    // The original decision remains intact and replayable with the same bytes.
    const replay = RecoveryBudget.admit({ epoch, output: JSON.stringify({ text: "small" }), idempotencyKey: "call_1", limitBytes: 128 })
    expect(replay.status).toBe("admitted")
    expect(replay.duplicateRequest).toBe(true)
  })

  test("same call identity with different source scope also conflicts", () => {
    RecoveryBudget.reset()
    const output = JSON.stringify({ hits: [] })
    const first = RecoveryBudget.admit({ epoch, output, sources: [{ id: "msg_a" }], idempotencyKey: "call_2" })
    const second = RecoveryBudget.admit({ epoch, output, sources: [{ id: "msg_b" }], idempotencyKey: "call_2" })
    expect(first.status).toBe("admitted")
    expect(second.status).toBe("conflict")
  })

  test("receipt-envelope reserve is charged with the decision", () => {
    RecoveryBudget.reset()
    const output = JSON.stringify({ text: "z".repeat(100) })
    const admitted = RecoveryBudget.admit({ epoch, output, appendsReceipt: true, limitBytes: 4096 })
    expect(admitted.status).toBe("admitted")
    expect(admitted.allowedBytes).toBe(Buffer.byteLength(output, "utf8") + RecoveryBudget.RECEIPT_RESERVE_BYTES)
    expect(admitted.allowedBytes).toBeGreaterThan(admitted.requestedBytes)
    const big = JSON.stringify({ text: "z".repeat(256) })
    const tight = RecoveryBudget.admit({ epoch, output: big, appendsReceipt: true, limitBytes: 1000 })
    expect(tight.status).toBe("exhausted")
  })

  test("active epochs are not reset by unrelated caller churn", () => {
    RecoveryBudget.reset()
    const persistent = { sessionID: "ses_persistent", boundary: "none" }
    const output = JSON.stringify({ text: "x".repeat(80) })
    expect(RecoveryBudget.admit({ epoch: persistent, output, limitBytes: 120 }).status).toBe("admitted")
    expect(RecoveryBudget.admit({ epoch: persistent, output, limitBytes: 120 }).status).toBe("exhausted")
    for (let i = 0; i < RecoveryBudget.MAX_EPOCH_BUCKETS + 120; i++) {
      RecoveryBudget.admit({ epoch: { sessionID: "ses_other", boundary: `msg_${i}` }, output: "{}" })
    }
    // Churn beyond the live-epoch cap must not evict/reset the active caller.
    expect(RecoveryBudget.admit({ epoch: persistent, output, limitBytes: 120 }).status).toBe("exhausted")
  })

  test("live-epoch capacity fails closed instead of resetting anyone", () => {
    RecoveryBudget.reset()
    for (let i = 0; i < RecoveryBudget.MAX_EPOCH_BUCKETS; i++) {
      expect(RecoveryBudget.admit({ epoch: { sessionID: `ses_fill_${i}`, boundary: "m0" }, output: "{}" }).status).toBe("admitted")
    }
    const overflow = RecoveryBudget.admit({ epoch: { sessionID: "ses_fill_new", boundary: "m0" }, output: "{}" })
    expect(overflow.status).toBe("unavailable")
    expect(overflow.note).toContain("capacity")
  })

  test("supersession requires a PROVEN new boundary; idle time never regrants", () => {
    RecoveryBudget.reset()
    const sessionID = "ses_generation"
    const oldEpoch = { sessionID, boundary: "msg_checkpoint_a" }
    const output = JSON.stringify({ text: "y".repeat(80) })
    expect(RecoveryBudget.admit({ epoch: oldEpoch, output, limitBytes: 120 }).status).toBe("admitted")
    expect(RecoveryBudget.admit({ epoch: oldEpoch, output, limitBytes: 120 }).status).toBe("exhausted")
    // Unrelated churn cannot revive the exhausted generation.
    for (let i = 0; i < RecoveryBudget.MAX_EPOCH_BUCKETS + 10; i++) {
      RecoveryBudget.admit({ epoch: { sessionID: "ses_unrelated", boundary: `m${i}` }, output: "{}" })
    }
    expect(RecoveryBudget.admit({ epoch: oldEpoch, output, limitBytes: 120 }).status).toBe("exhausted")
    // A NEW admitted boundary for the SAME caller proves the old generation is
    // closed, so a fresh allowance is legitimate.
    const nextEpoch = { sessionID, boundary: "msg_checkpoint_b" }
    expect(RecoveryBudget.admit({ epoch: nextEpoch, output, limitBytes: 120 }).status).toBe("admitted")
  })

  test("without a key, repeated distinct outputs are each charged (no fake conflict)", () => {
    RecoveryBudget.reset()
    const first = RecoveryBudget.admit({ epoch, output: outputOf("one"), limitBytes: 1000 })
    const second = RecoveryBudget.admit({ epoch, output: outputOf("two"), limitBytes: 1000 })
    expect(first.status).toBe("admitted")
    expect(second.status).toBe("admitted")
    expect(second.remainingBytes).toBeLessThan(first.remainingBytes)
  })
})

describe("RecoveryBudget refusal envelope", () => {
  test("compact typed envelope: fields present, no source lists, bounded bytes", () => {
    RecoveryBudget.reset()
    const output = outputOf("q".repeat(900))
    RecoveryBudget.admit({ epoch, output, limitBytes: 200 })
    const receipt = RecoveryBudget.admit({ epoch, output, limitBytes: 200 })
    expect(receipt.status).toBe("exhausted")
    const envelope = RecoveryBudget.refusal(receipt)
    expect(envelope.status).toBe("budget-exhausted")
    expect(envelope.recovery.requestedBytes).toBe(Buffer.byteLength(output, "utf8"))
    expect(envelope.recovery.allowedBytes).toBe(0)
    expect(envelope.recovery.tokensUpperBound).toBe(envelope.recovery.requestedBytes)
    expect(envelope.recovery.note.length).toBeGreaterThan(20)
    const json = JSON.stringify(envelope)
    expect(Buffer.byteLength(json, "utf8")).toBeLessThan(RecoveryBudget.RECEIPT_RESERVE_BYTES)
    expect(json).not.toContain("freshSources")
    expect(json).not.toContain("seenSources")
    expect(json).not.toContain("q".repeat(50))
  })

  test("refusal labels map conflict and capacity states", () => {
    RecoveryBudget.reset()
    RecoveryBudget.admit({ epoch, output: outputOf("a"), idempotencyKey: "k" })
    const conflict = RecoveryBudget.admit({ epoch, output: outputOf("b"), idempotencyKey: "k" })
    expect(RecoveryBudget.refusal(conflict).status).toBe("recovery-integrity-conflict")
    RecoveryBudget.reset()
    for (let i = 0; i < RecoveryBudget.MAX_EPOCH_BUCKETS; i++) {
      RecoveryBudget.admit({ epoch: { sessionID: `ses_cap_${i}`, boundary: "m0" }, output: "{}" })
    }
    const unavailable = RecoveryBudget.admit({ epoch: { sessionID: "ses_cap_new", boundary: "m0" }, output: "{}" })
    expect(RecoveryBudget.refusal(unavailable).status).toBe("recovery-throttle-unavailable")
  })

  test("static guard: native/OXP/OFXP surfaces use the shared governor and refusal", async () => {
    const files = [
      new URL("../../src/tool/session.ts", import.meta.url),
      new URL("../../src/oxp/session.ts", import.meta.url),
      new URL("../../src/ofxp/supervision/session.ts", import.meta.url),
    ]
    for (const file of files) {
      const text = await Bun.file(file).text()
      expect(
        text.includes("RecoveryBudget.admit(") ||
          text.includes("RecoveryBudget.admitInvocation(") ||
          text.includes("RecoveryBudgetDurable.reserve(") ||
          text.includes("RecoveryBudgetDurable.reserveOrRefuse("),
      ).toBe(true)
      expect(text).toContain("RecoveryBudget.refusal(")
    }
  })
})

describe("RecoveryBudget refusal byte contract", () => {
  const envelopeKeys = ["recovery", "status"]
  const summaryKeys = [
    "allowedBytes",
    "note",
    "remainingBytes",
    "requestedBytes",
    "scope",
    "status",
    "tokensEstimate",
    "tokensUpperBound",
  ]

  test("exact keys, zero admitted bytes and bounded bytes for every refusal status", () => {
    RecoveryBudget.reset()
    const output = outputOf("x".repeat(200))
    RecoveryBudget.admit({ epoch: { sessionID: "ses_bytes", boundary: "none" }, output, limitBytes: 100 })
    const exhausted = RecoveryBudget.admit({ epoch: { sessionID: "ses_bytes", boundary: "none" }, output, limitBytes: 100 })

    RecoveryBudget.reset()
    RecoveryBudget.admit({ epoch, output: outputOf("a"), idempotencyKey: "byte_key" })
    const conflict = RecoveryBudget.admit({ epoch, output: outputOf("b"), idempotencyKey: "byte_key" })

    RecoveryBudget.reset()
    for (let i = 0; i < RecoveryBudget.MAX_EPOCH_BUCKETS; i++) {
      RecoveryBudget.admit({ epoch: { sessionID: `ses_bytes_cap_${i}`, boundary: "none" }, output: "{}" })
    }
    const unavailable = RecoveryBudget.admit({ epoch: { sessionID: "ses_bytes_overflow", boundary: "none" }, output: "{}" })

    for (const receipt of [exhausted, conflict, unavailable]) {
      const envelope = RecoveryBudget.refusal(receipt)
      expect(Object.keys(envelope).toSorted()).toEqual(envelopeKeys)
      expect(Object.keys(envelope.recovery).toSorted()).toEqual(summaryKeys)
      const json = JSON.stringify(envelope)
      expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(RecoveryBudget.RECEIPT_RESERVE_BYTES)
      expect(envelope.recovery.allowedBytes).toBe(0)
      expect(json).not.toMatch(/preserv/i)
      expect(json).not.toContain("x".repeat(100))
      expect(["budget-exhausted", "recovery-integrity-conflict", "recovery-throttle-unavailable"]).toContain(envelope.status)
    }
  })

  test("refusal charges at most the envelope reserve against the epoch", () => {
    RecoveryBudget.reset()
    const epochBytes = { sessionID: "ses_reserve", boundary: "none" }
    const first = RecoveryBudget.admit({ epoch: epochBytes, output: outputOf("a".repeat(400)), limitBytes: 1000 })
    const refused = RecoveryBudget.admit({ epoch: epochBytes, output: outputOf("b".repeat(2000)), limitBytes: 1000 })
    expect(first.status).toBe("admitted")
    expect(refused.status).toBe("exhausted")
    const charged = first.remainingBytes - refused.remainingBytes
    expect(charged).toBeGreaterThan(0)
    expect(charged).toBeLessThanOrEqual(RecoveryBudget.RECEIPT_RESERVE_BYTES)
  })

  test("scope is reported honestly: caller-epoch vs per-invocation", () => {
    RecoveryBudget.reset()
    const native = RecoveryBudget.admit({ epoch: { sessionID: "ses_native", boundary: "msg_cp" }, output: outputOf("n") })
    const oxp = RecoveryBudget.admit({
      epoch: RecoveryBudget.externalEpoch("oxp", "inv_1"),
      output: outputOf("o"),
      scope: "invocation",
    })
    const ofxp = RecoveryBudget.admit({
      epoch: RecoveryBudget.externalEpoch("ofxp", "inv_2"),
      output: outputOf("f"),
      scope: "invocation",
    })
    expect(native.scope).toBe("caller-epoch")
    expect(oxp.scope).toBe("invocation")
    expect(ofxp.scope).toBe("invocation")
    expect(RecoveryBudget.summarize(oxp).scope).toBe("invocation")
    // Identical decoder shape regardless of scope.
    const keys = (value: object) => Object.keys(value).toSorted()
    expect(keys(RecoveryBudget.summarize(native))).toEqual(keys(RecoveryBudget.summarize(oxp)))
    expect(keys(RecoveryBudget.refusal(oxp))).toEqual(keys(RecoveryBudget.refusal(native)))
  })

  test("stateless indexed discovery remains possible after an exhausted native epoch", () => {
    RecoveryBudget.reset()
    const caller = { sessionID: "ses_ax_deep_history", boundary: "none" }
    const original = JSON.stringify({ text: "source".repeat(3_000) })
    expect(RecoveryBudget.admit({ epoch: caller, output: original }).status).toBe("exhausted")
    const indexed = JSON.stringify({ hits: [{ messageID: "msg_exact", snippet: "indexed source pointer" }] })
    for (const surface of ["native-discovery", "native-memory", "oxp", "ofxp"] as const) {
      for (let i = 0; i < 25; i++) {
        const result = RecoveryBudget.admitInvocation({ surface, output: indexed })
        expect(result.status).toBe("admitted")
        expect(result.scope).toBe("invocation")
        expect(result.allowedBytes).toBe(Buffer.byteLength(indexed, "utf8"))
      }
    }
    // Indexed navigation doesn't borrow/reset any bytes from the caller.
    expect(RecoveryBudget.admit({ epoch: caller, output: original }).status).toBe("exhausted")
  })

  test("every invocation has an independent strict serialized UTF-8 ceiling", () => {
    RecoveryBudget.reset()
    const valid = JSON.stringify({ snippets: "😀".repeat(10) })
    const bytes = Buffer.byteLength(valid, "utf8")
    expect(bytes).toBeGreaterThan(valid.length)
    const admitted = RecoveryBudget.admitInvocation({ surface: "native-memory", output: valid, limitBytes: bytes })
    expect(admitted.status).toBe("admitted")
    const refused = RecoveryBudget.admitInvocation({ surface: "native-memory", output: valid, limitBytes: bytes - 1 })
    expect(refused.status).toBe("exhausted")
    expect(refused.allowedBytes).toBe(0)
    expect(refused.remainingBytes).toBe(bytes - 1)
    expect(refused.scope).toBe("invocation")
    expect(refused.note).toContain(`${bytes - 1}-byte ceiling`)
    const serialized = JSON.stringify(RecoveryBudget.refusal(refused))
    expect(serialized).not.toContain("😀")
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(RecoveryBudget.RECEIPT_RESERVE_BYTES)
    expect(RecoveryBudget.admitInvocation({ surface: "native-memory", output: valid, limitBytes: bytes }).status).toBe("admitted")
  })

  test("durable owner outage is a typed denial, not a new ephemeral allowance", () => {
    const denied = RecoveryBudget.durableUnavailable({ sessionID: "ses_recover", boundary: "none" }, "historical bytes")
    expect(denied.status).toBe("unavailable")
    expect(denied.scope).toBe("caller-epoch")
    expect(denied.allowedBytes).toBe(0)
    expect(RecoveryBudget.refusal(denied).status).toBe("recovery-throttle-unavailable")
    expect(denied.note).toContain("Indexed discovery remains available")
  })
})

describe("RecoveryBudget decoder/egress parity guard", () => {
  const decoderForbiddenKeys = ["text", "fidelity", "hits", "messages", "snippet", "freshSources", "seenSources"]

  test("refusal envelope round-trips with only decoder-safe fields (MCP structuredContent / Code value contract)", () => {
    RecoveryBudget.reset()
    const output = outputOf("p".repeat(400))
    RecoveryBudget.admit({ epoch: { sessionID: "ses_decoder", boundary: "none" }, output, limitBytes: 100 })
    const receipt = RecoveryBudget.admit({ epoch: { sessionID: "ses_decoder", boundary: "none" }, output, limitBytes: 100 })
    expect(receipt.status).toBe("exhausted")

    // Exactly what every surface serializes for `output` and `structured`.
    const envelope = JSON.parse(JSON.stringify(RecoveryBudget.refusal(receipt))) as Record<string, unknown> & {
      status: string
      recovery: Record<string, unknown>
    }
    expect(Object.keys(envelope).toSorted()).toEqual(["recovery", "status"])
    expect(["budget-exhausted", "recovery-integrity-conflict", "recovery-throttle-unavailable"]).toContain(envelope.status)
    expect(Object.keys(envelope.recovery).toSorted()).toEqual([
      "allowedBytes",
      "note",
      "remainingBytes",
      "requestedBytes",
      "scope",
      "status",
      "tokensEstimate",
      "tokensUpperBound",
    ])
    expect(envelope.recovery.allowedBytes).toBe(0)
    expect(envelope.recovery.scope).toBe("caller-epoch")
    for (const key of decoderForbiddenKeys) expect(envelope).not.toHaveProperty(key)
    expect(Buffer.byteLength(JSON.stringify(envelope), "utf8")).toBeLessThanOrEqual(RecoveryBudget.RECEIPT_RESERVE_BYTES)
  })

  test("static egress guard: OXP returns the governed payload in BOTH output and structured", async () => {
    for (const file of [
      new URL("../../src/oxp/session.ts", import.meta.url),
      new URL("../../src/ofxp/supervision/session.ts", import.meta.url),
    ]) {
      const text = await Bun.file(file).text()
      expect(text).toContain("RecoveryBudget.refusal(")
      expect(text).toMatch(/output:\s*JSON\.stringify\(governed\)|output:\s*recovery\.status === "admitted"/)
    }
    const oxp = await Bun.file(new URL("../../src/oxp/session.ts", import.meta.url)).text()
    // MCP builds structuredContent from `structured`; OXP Code prefers
    // `structured`. Every governed return must use the same payload.
    expect(oxp.match(/structured: governed/g)?.length ?? 0).toBeGreaterThanOrEqual(3)
  })
})
