import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { RecoveryBudget } from "../../src/session/recovery-budget"
import { Memory } from "@opencode-ai/core/memory"
import { MemorySchema } from "@opencode-ai/core/memory/schema"
import { ExchangeMemory } from "../../src/exchange/memory"
import { MemorySearchOutputBudget } from "../../src/exchange/memory-search-output-budget"
import type { ExchangeMemorySession } from "../../src/exchange/memory-session"

const context = MemorySchema.Context.make({ projectID: "proj_ax_memory_budget", workspaceID: null })
const saved = Array.from({ length: 35 }, (_, i) => ({
  id: `mem_ax_${i}`,
  topic_key: "architecture",
  kind: "project_decision",
  origin: "user_stated",
  scope: "project",
  title: `Decision ${i}`,
  snippet: "important-history-".repeat(330),
  evidenceCount: 1,
  time_updated: 200 + i,
  score: 100 - i,
  status: "active",
  anchors: [],
})) as unknown as MemorySchema.SearchHit[]
const sessions = Array.from({ length: 5 }, (_, i) => ({
  source: "conversation" as const,
  sessionId: `ses_ax_${i}`,
  messageId: `msg_ax_${i}`,
  title: "History",
  snippet: "source verification evidence",
  occurredAt: 500 + i,
  occurredAtIso: new Date(500 + i).toISOString(),
  timeBasis: "message_created" as const,
}))
const sessionResult: ExchangeMemorySession.Result = {
  hits: sessions,
  complete: false,
  truncated: true,
  ranking: "relevance",
}
const memory = {
  search: () => Effect.succeed(saved),
} as unknown as Memory.Interface

describe("federated Memory search output economics", () => {
  test("preserves at least one witness from both sources when joint representation is possible", () => {
    const manySaved = Array.from({ length: 30 }, (_, i) => ({ id: i, snippet: "saved-".repeat(15) }))
    const oneSession = [{ id: "witness", snippet: "history-".repeat(130) }]
    const result = MemorySearchOutputBudget.project({
      saved: manySaved,
      sessions: oneSession,
      surface: "ofxp",
      limitBytes: 3400,
      render: (a, b, projection) => JSON.stringify({ a, b, projection }),
    })
    expect(result.refused).toBe(false)
    expect(result.sessions).toHaveLength(1)
    expect(result.saved.length).toBeGreaterThan(0)
    expect(result.saved.length).toBeLessThan(manySaved.length)
  })

  test("structured egress cannot smuggle a huge witness behind a short rendered summary", () => {
    const oversized = [{ id: "mem_structured", hidden: "PRIVATE_EVIDENCE_CONTENT".repeat(3200) }]
    const result = MemorySearchOutputBudget.project({
      saved: oversized,
      sessions: [],
      surface: "oxp",
      render: (a) => a.map((hit) => hit.id).join(""),
      serializeStructured: (a) => JSON.stringify(a),
    })
    const denied = JSON.parse(result.output)
    expect(result.refused).toBe(true)
    expect(result.saved).toEqual([])
    expect(denied.status).toBe("budget-exhausted")
    expect(denied.recovery.status).toBe("exhausted")
    expect(result.output).not.toContain("PRIVATE_EVIDENCE_CONTENT")
  })

  test("shared projector keeps a source-balanced fitting prefix", () => {
    const result = MemorySearchOutputBudget.project({
      saved,
      sessions,
      surface: "native-memory",
      limitBytes: 1200,
      render: (a, b, projection) =>
        JSON.stringify({
          saved: a.map((hit) => ({ id: hit.id, snippet: hit.snippet })),
          sessions: b,
          projection,
        }),
    })
    expect(result.byteCapped).toBe(true)
    expect(result.refused).toBe(false)
    expect(result.sessions.length).toBeGreaterThan(0)
    expect(result.saved.length).toBe(0)
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(1200)
  })

  test("real Exchange Memory search returns valid partial XML and consistent structured counts", async () => {
    const result = await Effect.runPromise(
      ExchangeMemory.execute(
        memory,
        context,
        {
          action: "search",
          query: "architecture verification",
          sources: "both",
        },
        {
          trackAccess: false,
          searchSessions: () => Effect.succeed(sessionResult),
        },
      ),
    )
    expect(result.metadata.truncated).toBe(true)
    expect(result.output).toContain('projection="byte-capped"')
    expect(result.output).toContain('saved-available="35"')
    expect(result.output).toContain('session-available="5"')
    expect(result.output).toContain("</memory-search>")
    expect(result.output).toContain("Session index coverage is incomplete")
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(48 * 1024)
    expect(Buffer.byteLength(JSON.stringify(result.structured), "utf8")).toBeLessThanOrEqual(48 * 1024)
    expect(result.structured.hits).toBeDefined()
    expect((result.structured.hits as unknown[]).length).toBe(result.metadata.count!)
    expect((result.structured.sessionEvidence as ExchangeMemorySession.Result).hits.length).toBe(
      result.metadata.sessionCount!,
    )
    expect(result.metadata.count! + result.metadata.sessionCount!).toBeLessThan(40)
    // External tools return BOTH channels: account for their combined size
    // rather than approving a 48 KiB rendered body and another 48 KiB JSON.
    const external = await Effect.runPromise(
      ExchangeMemory.execute(
        memory,
        context,
        {
          action: "search",
          query: "architecture verification",
          sources: "both",
        },
        {
          trackAccess: false,
          discoverySurface: "oxp",
          searchSessions: () => Effect.succeed(sessionResult),
        },
      ),
    )
    expect(external.structured.status).not.toBe("budget-exhausted")
    expect(
      Buffer.byteLength(JSON.stringify({ output: external.output, structured: external.structured }), "utf8") +
        RecoveryBudget.DISCOVERY_TRANSPORT_RESERVE_BYTES,
    ).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)
  })

  test("unrepresentable hostile query is refused without reflecting its bytes", async () => {
    const result = await Effect.runPromise(
      ExchangeMemory.execute(
        memory,
        context,
        {
          action: "search",
          query: "unique-cannot-echo-" + "z".repeat(80000),
          sources: "memory",
        },
        { trackAccess: false },
      ),
    )
    expect(result.structured.status).toBe("budget-exhausted")
    expect(result.metadata.truncated).toBe(true)
    expect(result.metadata.count).toBe(0)
    expect(result.output).not.toContain("unique-cannot-echo-")
  })

  test("ordinary bounded saved-memory search retains existing XML shape", async () => {
    const result = await Effect.runPromise(
      ExchangeMemory.execute(
        {
          search: () => Effect.succeed(saved.slice(0, 1)),
        } as unknown as Memory.Interface,
        context,
        {
          action: "search",
          query: "architecture",
          sources: "memory",
        },
        { trackAccess: false },
      ),
    )
    expect(result.output).toStartWith('<memory-search query="architecture"')
    expect(result.output).not.toContain("byte-capped")
    expect(result.metadata.count).toBe(1)
    expect(result.metadata.truncated).toBe(false)
  })
})
