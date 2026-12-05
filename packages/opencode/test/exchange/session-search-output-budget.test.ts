import { describe, expect, test } from "bun:test"
import { RecoveryBudget } from "@/session/recovery-budget"
import { SessionSearchOutputBudget } from "@/exchange/session-search-output-budget"

const fixture = (count: number, snippet = "evidence ".repeat(35)) => ({
  scope: "root:approved",
  query: "forensic evidence",
  coverage: { complete: true, v1PartIndexReady: true },
  sessions: Array.from({ length: count }, (_, i) => ({
    sessionId: `ses_${i}`,
    title: `Historical session ${i}`,
    projectID: "project",
    directory: "/approved/project",
    matchedBy: ["content", "tool"],
    snippets: [snippet],
    latestAt: 1000 - i,
    latestAtBasis: "matched_conversation_evidence",
  })),
  hits: {
    titles: Array.from({ length: count }, (_, i) => ({ sessionId: `ses_${i}`, title: `Title ${i}` })),
    content: Array.from({ length: count }, (_, i) => ({
      sessionId: `ses_${i}`,
      messageId: `msg_${i}`,
      snippet,
      directory: "/approved/project",
    })),
    parts: Array.from({ length: count }, (_, i) => ({
      sessionId: `ses_${i}`,
      messageId: `msg_${i}`,
      partId: `prt_${i}`,
      snippet,
    })),
    tools: Array.from({ length: count }, (_, i) => ({
      sessionId: `ses_${i}`,
      messageId: `msg_${i}`,
      partId: `prt_${i}`,
      tool: "read",
      snippet,
    })),
  },
})

describe("bounded Session search exchange egress", () => {
  test("OFXP text-only wire projection is not charged for its discarded internal structured copy", () => {
    const input = fixture(14, "historical ".repeat(54))
    const remote = SessionSearchOutputBudget.project(input, { surface: "ofxp" })
    const oxp = SessionSearchOutputBudget.project(input, { surface: "oxp" })
    expect(remote.byteCapped).toBe(false)
    expect(remote.deliveredSessions).toBe(14)
    expect(oxp.byteCapped).toBe(true)
    expect(oxp.deliveredSessions).toBeLessThan(remote.deliveredSessions)
    expect(
      Buffer.byteLength(JSON.stringify({ output: remote.output }), "utf8") +
        RecoveryBudget.DISCOVERY_TRANSPORT_RESERVE_BYTES,
    ).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)
  })

  test("keeps ordinary indexed search results byte-identical", () => {
    const original = fixture(2)
    const result = SessionSearchOutputBudget.project(original, { surface: "native-discovery" })
    expect(result.byteCapped).toBe(false)
    expect(result.output).toBe(JSON.stringify(original))
    expect(result.structured).toEqual(original)
    expect(result.deliveredSessions).toBe(2)
  })

  test("large results retain the top-ranked source locators, bounded text/structured parity, and explicit truncation on every surface", () => {
    const original = fixture(100)
    expect(Buffer.byteLength(JSON.stringify(original), "utf8")).toBeGreaterThan(RecoveryBudget.INVOCATION_LIMIT_BYTES)
    for (const surface of ["native-discovery", "oxp", "ofxp"] as const) {
      const result = SessionSearchOutputBudget.project(original, { surface })
      expect(result.byteCapped).toBe(true)
      expect(result.effectiveLimit).toBeGreaterThan(0)
      expect(result.effectiveLimit).toBeLessThan(100)
      expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)
      if (surface === "oxp") {
        expect(
          Buffer.byteLength(JSON.stringify({ output: result.output, structured: result.structured }), "utf8") +
            RecoveryBudget.DISCOVERY_TRANSPORT_RESERVE_BYTES,
        ).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)
      } else if (surface === "ofxp") {
        expect(
          Buffer.byteLength(JSON.stringify({ output: result.output }), "utf8") +
            RecoveryBudget.DISCOVERY_TRANSPORT_RESERVE_BYTES,
        ).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)
      }
      expect(JSON.parse(result.output)).toEqual(result.structured)
      const body = result.structured as unknown as {
        sessions: Array<{ sessionId: string }>
        hits: {
          titles: Array<{ sessionId: string }>
          content: Array<{ sessionId: string; messageId: string }>
          parts: Array<{ sessionId: string; messageId: string; partId: string }>
          tools: Array<{ sessionId: string; messageId: string; partId: string; tool: string }>
        }
        projection: { status: string; available: Record<string, number>; delivered: Record<string, number> }
        status?: string
      }
      expect(body.sessions[0]?.sessionId).toBe("ses_0")
      expect(body.hits.content[0]).toMatchObject({ sessionId: "ses_0", messageId: "msg_0" })
      expect(body.hits.parts[0]).toMatchObject({ sessionId: "ses_0", messageId: "msg_0", partId: "prt_0" })
      expect(body.hits.tools[0]).toMatchObject({
        sessionId: "ses_0",
        messageId: "msg_0",
        partId: "prt_0",
        tool: "read",
      })
      expect(body.projection).toMatchObject({
        status: "byte-capped",
        available: { sessions: 100, titles: 100, content: 100, parts: 100, tools: 100 },
        delivered: {
          sessions: result.effectiveLimit,
          titles: result.effectiveLimit,
          content: result.effectiveLimit,
          parts: result.effectiveLimit,
          tools: result.effectiveLimit,
        },
      })
      for (const channel of [body.sessions, body.hits.titles, body.hits.content, body.hits.parts, body.hits.tools]) {
        expect(channel).toHaveLength(result.effectiveLimit)
      }
      expect((result.structured as { status?: string }).status).toBeUndefined()
    }
    // Shared source object must remain unmodified; adapters may reuse it.
    expect(original.sessions).toHaveLength(100)
    expect(original.hits.tools).toHaveLength(100)
  })

  test("when even the leading hit cannot fit, fail explicitly without leaking source text", () => {
    const secret = "PRIVATE-SOURCE-PAYLOAD-"
    const original = fixture(1, secret + "🧠".repeat(15_000))
    const result = SessionSearchOutputBudget.project(original, { surface: "ofxp" })
    expect(result.byteCapped).toBe(true)
    expect(result.effectiveLimit).toBe(0)
    expect(result.structured).toMatchObject({
      status: "budget-exhausted",
      recovery: {
        scope: "invocation",
        remainingBytes: RecoveryBudget.INVOCATION_LIMIT_BYTES,
        allowedBytes: 0,
      },
    })
    expect(result.output).not.toContain(secret)
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)
  })

  test("small test ceiling counts UTF-8 bytes rather than string length", () => {
    const original = fixture(8, "🧠".repeat(90))
    const result = SessionSearchOutputBudget.project(original, { surface: "oxp", limitBytes: 900 })
    expect(result.byteCapped).toBe(true)
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(900)
    expect(JSON.parse(result.output)).toEqual(result.structured)
  })
})
