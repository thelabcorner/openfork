import { describe, expect, test } from "bun:test"
import { SessionRecallOutputBudget } from "../../src/exchange/session-recall-output-budget"
import { RecoveryBudget } from "../../src/session/recovery-budget"

const coverage = { complete: false, v1PartIndexReady: true }
const makeHits = (count: number, size = 1300) =>
  Array.from({ length: count }, (_, i) => ({
    sessionID: "ses_real",
    messageID: `msg_${String(count - i).padStart(3, "0")}`,
    partID: `prt_${String(count - i).padStart(3, "0")}`,
    snippet: "evidence-".repeat(size / 9),
    fidelity: "bounded-index-projection",
  }))
const payload = (hits: ReturnType<typeof makeHits>, mode: "recent" | "precompaction" | "search" = "recent") =>
  ({ mode, hits, coverage, note: "Indexed evidence only." }) as const

describe("producer-owned Session recall egress", () => {
  test("ordinary small recall remains byte-for-byte unchanged", () => {
    const input = payload(makeHits(2, 90))
    const cursors = input.hits.map((hit) => `cursor-after-${hit.messageID}`)
    const result = SessionRecallOutputBudget.project(input, {
      surface: "native-discovery",
      chronology: true,
      continuationCursors: cursors,
    })
    expect(result.output).toBe(JSON.stringify(input))
    expect(result.byteCapped).toBe(false)
    expect(result.deliveredHits).toBe(2)
  })

  test("large chronology returns largest fitting prefix and exact cursor after last DELIVERED hit", () => {
    const input = { ...payload(makeHits(40)), nextCursor: "cursor-after-original-last" }
    const cursors = input.hits.map((hit) => `cursor-after-${hit.messageID}`)
    const result = SessionRecallOutputBudget.project(input, {
      surface: "native-discovery",
      chronology: true,
      continuationCursors: cursors,
      limitBytes: 4100,
    })
    const parsed = JSON.parse(result.output)
    expect(parsed.projection.status).toBe("byte-capped")
    expect(parsed.hits.length).toBeGreaterThan(0)
    expect(parsed.hits.length).toBeLessThan(input.hits.length)
    expect(result.deliveredHits).toBe(parsed.hits.length)
    expect(parsed.nextCursor).toBe(cursors[parsed.hits.length - 1])
    expect(parsed.nextCursor).not.toBe(input.nextCursor)
    expect(parsed.projection.continuation).toBe("nextCursor")
    expect(parsed.coverage.complete).toBe(false)
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(4100)
  })

  test("chronology without producer anchors explicitly refuses, never skips evidence", () => {
    const input = { ...payload(makeHits(5)), nextCursor: "DANGEROUS-END-OF-WINDOW" }
    const result = SessionRecallOutputBudget.project(input, { surface: "ofxp", chronology: true, limitBytes: 1000 })
    const parsed = JSON.parse(result.output)
    expect(parsed.status).toBe("budget-exhausted")
    expect(parsed.reason).toBe("continuation-unavailable")
    expect(result.deliveredHits).toBe(0)
    expect(result.output).not.toContain("DANGEROUS-END-OF-WINDOW")
    expect(result.output).not.toContain("evidence-")
  })

  test("term search retains a ranked prefix and labels its missing cursor honestly", () => {
    const input = payload(makeHits(35), "search")
    const result = SessionRecallOutputBudget.project(input, {
      surface: "native-discovery",
      chronology: false,
      limitBytes: 3800,
    })
    const parsed = JSON.parse(result.output)
    expect(parsed.hits.length).toBeGreaterThan(0)
    expect(parsed.projection.continuation).toBe("refine-query")
    expect(parsed.nextCursor).toBeUndefined()
    expect(parsed.projection.truncated).toBe(true)
  })

  test("a single unrepresentable hit cannot leak or masquerade as no evidence", () => {
    const input = payload(makeHits(1, 40000))
    const result = SessionRecallOutputBudget.project(input, {
      surface: "native-discovery",
      chronology: true,
      continuationCursors: ["cursor-1"],
      limitBytes: 512,
    })
    const parsed = JSON.parse(result.output)
    expect(parsed.status).toBe("budget-exhausted")
    expect(result.deliveredHits).toBe(0)
    expect(result.output).not.toContain("evidence-")
  })

  test("non-ASCII evidence uses serialized UTF-8, not character count", () => {
    const hits = makeHits(7).map((hit) => ({ ...hit, snippet: "🧠".repeat(500) }))
    const result = SessionRecallOutputBudget.project(payload(hits), {
      surface: "native-discovery",
      chronology: true,
      continuationCursors: hits.map((hit) => hit.messageID),
      limitBytes: 3300,
    })
    expect(result.byteCapped).toBe(true)
    expect(result.deliveredHits).toBeGreaterThan(0)
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(3300)
    expect(RecoveryBudget.INVOCATION_LIMIT_BYTES).toBeGreaterThan(3300)
  })
})
