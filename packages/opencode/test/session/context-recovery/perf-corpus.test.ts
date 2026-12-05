/**
 * M7 / AC-13 perf corpus gates: repeatable 25- and 100-Session corpora over the
 * recovery read paths (recall modes, bounded source read, context snapshot).
 * Documents cold latency, warm p50/p95, output bytes and RSS deltas; asserts
 * the plan's provisional guardrails (default responses <= 32 KiB, no full
 * history hydration in default context, bounded effective tail). Formal
 * latency SLOs are deliberately NOT invented here - the measurements are the
 * evidence for later SLO assignment.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { CompactionAdmission } from "@opencode-ai/core/session/compaction-admission"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionRecall } from "@opencode-ai/core/session/recall"
import { SessionSourceRead } from "@opencode-ai/core/session/source-read"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionContextView } from "@/session/context-view"

const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

const OUTPUT_CAP = 32 * 1024

function stats(values: readonly number[]) {
  const sorted = [...values].toSorted((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0
  return { p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0 }
}

const seedCorpus = (sessions: number) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    for (let i = 0; i < sessions; i++) {
      const sessionID = SessionSchema.ID.make(`ses_m7_perf_${sessions}_${String(i).padStart(3, "0")}`)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: ProjectV2.ID.global,
          slug: `m7-perf-${sessions}-${i}`,
          directory: "/project",
          title: `Perf corpus session ${i}`,
          version: "test",
          tokens_input: 10 * (i + 1),
          tokens_output: 5,
          cost: 0.01 * (i + 1),
          time_created: 1000 + i,
          time_updated: 1000 + i,
        })
        .run()
        .pipe(Effect.orDie)
      const key = String(i).padStart(3, "0")
      const rows: Array<{ m: string; p: string; t: number; text: string; kind: "text" | "marker" | "summary" | "tool" }> = [
        { m: `msg_${sessions}_${key}_u0`, p: `prt_${sessions}_${key}_u0`, t: 10, text: "M7-CORPUS-NEEDLE authorization constraint", kind: "text" },
        { m: `msg_${sessions}_${key}_a0`, p: `prt_${sessions}_${key}_a0`, t: 11, text: "x".repeat(4096), kind: "tool" },
        { m: `msg_${sessions}_${key}_c`, p: `prt_${sessions}_${key}_c`, t: 12, text: "", kind: "marker" },
        { m: `msg_${sessions}_${key}_s`, p: `prt_${sessions}_${key}_s`, t: 13, text: "M7 corpus summary", kind: "summary" },
        { m: `msg_${sessions}_${key}_u1`, p: `prt_${sessions}_${key}_u1`, t: 14, text: "M7 corpus tail turn", kind: "text" },
      ]
      for (const row of rows) {
        yield* db
          .insert(MessageTable)
          .values({
            id: row.m as never,
            session_id: sessionID as never,
            time_created: row.t,
            data: {
              role: row.kind === "summary" ? "assistant" : "user",
              time: { created: row.t },
              ...(row.kind === "summary" ? { summary: true, finish: "end_turn", parentID: `msg_${sessions}_${key}_c` } : {}),
            } as never,
          })
          .run()
          .pipe(Effect.orDie)
        yield* db
          .insert(PartTable)
          .values({
            id: row.p as never,
            message_id: row.m as never,
            session_id: sessionID as never,
            time_created: row.t,
            data:
              row.kind === "marker"
                ? ({ type: "compaction", pending: false, checkpoint_message_id: `msg_${sessions}_${key}_s` } as never)
                : row.kind === "tool"
                  ? ({
                      type: "tool",
                      tool: "bash",
                      callID: "c1",
                      state: { status: "completed", input: { command: "x" }, output: row.text, title: "t", metadata: {}, time: { start: 1, end: 2 } },
                    } as never)
                  : ({ type: "text", text: row.text, time: { start: row.t } } as never),
            search_text: row.kind === "marker" ? "" : row.kind === "tool" ? "tool:bash" : row.text,
          })
          .run()
          .pipe(Effect.orDie)
      }
    }
  })

const measureCorpus = (sessions: number) =>
  Effect.gen(function* () {
    yield* seedCorpus(sessions)
    const { db } = yield* Database.Service
    const target = SessionSchema.ID.make(`ses_m7_perf_${sessions}_000`)
    const rssBefore = process.memoryUsage().rss

    const ops = {
      precompactionRecall: () =>
        SessionRecall.recall(db, {
          sessionID: target,
          mode: "precompaction",
          checkpointMessageID: `msg_${sessions}_000_s`,
          query: "authorization",
          limit: 8,
        }),
      recentRecall: () => SessionRecall.recall(db, { sessionID: target, mode: "recent", limit: 8 }),
      boundedRead: () =>
        SessionSourceRead.read(db, {
          sessionID: target,
          messageID: `msg_${sessions}_000_a0`,
          partID: `prt_${sessions}_000_a0`,
          maxBytes: 8192,
        }),
      contextView: () =>
        SessionContextView.build({
          sessionID: target,
          db,
          sessionTokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        }),
    }

    const report: Record<string, unknown> = { corpusSessions: sessions }
    for (const [name, op] of Object.entries(ops)) {
      // cold: first execution against the freshly seeded corpus
      const coldStart = performance.now()
      const coldResult = yield* op()
      const coldMs = performance.now() - coldStart
      const coldBytes = Buffer.byteLength(JSON.stringify(coldResult), "utf8")
      // warm series
      const warm: number[] = []
      let maxBytes = coldBytes
      for (let i = 0; i < 15; i++) {
        const start = performance.now()
        const result = yield* op()
        warm.push(performance.now() - start)
        maxBytes = Math.max(maxBytes, Buffer.byteLength(JSON.stringify(result), "utf8"))
      }
      report[name] = { coldMs: Math.round(coldMs), warm: stats(warm.map((ms) => Math.round(ms * 100) / 100)), maxBytes }
      // provisional guardrails (plan AC-13): default responses stay <= 32 KiB
      expect(maxBytes).toBeLessThanOrEqual(OUTPUT_CAP)
    }
    const rssDelta = process.memoryUsage().rss - rssBefore
    report.rssDeltaMiB = Math.round((rssDelta / (1024 * 1024)) * 10) / 10

    // default context must not hydrate full history: bounded effective tail
    const view = yield* ops.contextView()
    expect(view.effective.tail.length).toBeLessThanOrEqual(8)
    expect(view.effective.fidelity === "reconstructed" || view.effective.fidelity === "unavailable").toBe(true)
    // provisional: no pathological blowup in this harness (evidence-based SLO
    // assignment is intentionally deferred - see the M7 gate notes)
    for (const value of Object.values(report)) {
      const entry = value as { warm?: { p95: number } }
      if (entry.warm) expect(entry.warm.p95).toBeLessThan(2000)
    }
    console.log("M7_AC13_PERF", JSON.stringify(report))
    return report
  })

describe("M7 AC-13 perf corpora", () => {
  test("25-session corpus: bounded outputs and stable warm latencies", async () => {
    await run(measureCorpus(25))
  }, 60_000)

  test("100-session corpus: bounded outputs and stable warm latencies", async () => {
    await run(measureCorpus(100))
  }, 120_000)

  test("pure history reads stay bootstrap-free and database-only", async () => {
    // Negative invariant (plan AC-13): the recovery read paths construct no
    // workspace instance - they are exercised above with a Database-only layer
    // (no Location/Instance/ToolRegistry services in this file's harness).
    await run(
      Effect.gen(function* () {
        yield* seedCorpus(2)
        const { db } = yield* Database.Service
        const target = SessionSchema.ID.make("ses_m7_perf_2_000")
        const result = yield* SessionRecall.recall(db, { sessionID: target, mode: "recent", limit: 8 })
        expect(result.hits.length).toBeGreaterThan(0)
        const boundary = yield* CompactionAdmission.latestAdmittedBoundary(db, target)
        expect(boundary?.checkpointMessageID).toBe("msg_2_000_s")
      }),
    )
  })
})
