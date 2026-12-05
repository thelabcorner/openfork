/**
 * §18 bounded-evidence-recovery scale probe (READ-ONLY characterization).
 *
 * Purpose: separate the extreme-history costs that were previously conflated:
 *   (a) bounded SessionRecall FTS query,
 *   (b) CompactionAdmission.latestAdmittedBoundary marker lookup,
 *   (c) MessageV2.readCompactedFrom effective-history page loop + hydration,
 *   (d) the recall caller's aggregate cost when it relabels `retained`.
 *
 * This file asserts only reproducible structural facts and correctness of a
 * PROPOSED bounded membership predicate. Wall-clock numbers are logged as
 * receipts, not as timing gates. Corpora are synthetic row-count/size scaling;
 * any billion-token extrapolation in the receipt is labelled as extrapolation.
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
import { MessageTable, PartTable, PartSearchBackfillTable, SearchBackfillTable, SessionTable, SessionToolRecallBackfillTable } from "@opencode-ai/core/session/sql"
import { SessionToolRecall } from "@opencode-ai/core/session/tool-recall"
import { MessageV2 } from "@/session/message-v2"

const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

const SESSION = SessionSchema.ID.make("ses_s18_scale")

const now = () => performance.now()
const median = (values: readonly number[]) => [...values].toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!

const chunks = <T,>(items: readonly T[], size = 200) => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

const seedSession = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: SESSION,
      project_id: ProjectV2.ID.global,
      slug: "s18-scale",
      directory: "/project",
      title: "s18 scale",
      version: "test",
    })
    .run()
    .pipe(Effect.orDie)
})

/**
 * Seeds one admitted compaction checkpoint plus a large post-checkpoint tail.
 * Message 0..9 = pre-checkpoint history (early-hit region), marker at 10,
 * promoted + abandoned summaries at 11/12, tail_start at 13, then `tail`
 * messages. `extraParts` distributes bounded filler parts across tail
 * messages to scale total part-row count without allocating large payloads.
 */
const seedCorpus = (input: { tail: number; extraParts?: number }) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const messages: (typeof MessageTable.$inferInsert)[] = []
    const textPart = (id: string, messageID: string, t: number, text: string, extra: Record<string, unknown> = {}) => ({
      id: id as never,
      message_id: messageID as never,
      session_id: SESSION as never,
      time_created: t,
      data: { type: "text", text, time: { start: t }, ...extra } as never,
      search_text: "",
    })
    const parts: (typeof PartTable.$inferInsert)[] = []

    for (let i = 0; i < 10; i++) {
      messages.push({
        id: `msg_pre_${i}` as never,
        session_id: SESSION as never,
        time_created: 10 + i,
        data: { role: "user", time: { created: 10 + i } } as never,
      })
      parts.push(textPart(`prt_pre_${i}`, `msg_pre_${i}`, 10 + i, `pre-checkpoint instruction ${i}`))
    }
    messages.push({
      id: "msg_marker" as never,
      session_id: SESSION as never,
      time_created: 100,
      data: { role: "user", time: { created: 100 } } as never,
    })
    parts.push({
      id: "prt_marker" as never,
      message_id: "msg_marker" as never,
      session_id: SESSION as never,
      time_created: 100,
      context_compaction: true,
      data: {
        type: "compaction",
        pending: false,
        checkpoint_message_id: "msg_summary",
        // Retained tail starts BEFORE the marker (real V1 shape): the backward
        // selector walk stops here and keeps tail_start..marker as retained.
        tail_start_id: "msg_pre_8",
        time: { start: 100 },
      } as never,
      search_text: "",
    })
    messages.push({
      id: "msg_summary" as never,
      session_id: SESSION as never,
      time_created: 101,
      context_summary: true,
      data: {
        role: "assistant",
        parentID: "msg_marker",
        summary: true,
        finish: "stop",
        time: { created: 101 },
      } as never,
    })
    parts.push(textPart("prt_summary", "msg_summary", 101, "promoted checkpoint summary"))
    messages.push({
      id: "msg_summary_abandoned" as never,
      session_id: SESSION as never,
      time_created: 102,
      context_summary: true,
      data: {
        role: "assistant",
        parentID: "msg_marker",
        summary: true,
        finish: "stop",
        time: { created: 102 },
      } as never,
    })
    parts.push(textPart("prt_summary_abandoned", "msg_summary_abandoned", 102, "abandoned checkpoint summary"))
    messages.push({
      id: "msg_tail_start" as never,
      session_id: SESSION as never,
      time_created: 103,
      data: { role: "user", time: { created: 103 } } as never,
    })
    parts.push(textPart("prt_tail_start", "msg_tail_start", 103, "post-checkpoint message"))

    const extraPerMessage = Math.floor((input.extraParts ?? 0) / Math.max(1, input.tail))
    for (let i = 0; i < input.tail; i++) {
      const t = 200 + i
      const id = `msg_tail_${i}`
      messages.push({
        id: id as never,
        session_id: SESSION as never,
        time_created: t,
        data: { role: i % 2 === 0 ? "assistant" : "user", time: { created: t } } as never,
      })
      parts.push(textPart(`prt_tail_${i}`, id, t, `tail message ${i}`))
      for (let e = 0; e < extraPerMessage; e++) {
        parts.push({
          id: `prt_fill_${i}_${e}` as never,
          message_id: id as never,
          session_id: SESSION as never,
          time_created: t,
          data: { type: "text", text: "filler", time: { start: t } } as never,
          search_text: "",
        })
      }
    }

    for (const chunk of chunks(messages)) yield* db.insert(MessageTable).values(chunk as never).run().pipe(Effect.orDie)
    for (const chunk of chunks(parts)) yield* db.insert(PartTable).values(chunk as never).run().pipe(Effect.orDie)

    // The sidecar readers only trust fully-backfilled rows; mark the lanes done
    // so recall does not fall back to projector-side scanning in this probe.
    for (const row of [
      db.insert(SearchBackfillTable).values({ id: 1, watermark_rowid: -1, done: 1 }).onConflictDoUpdate({ target: SearchBackfillTable.id, set: { done: 1 } }),
      db.insert(PartSearchBackfillTable).values({ id: 1, watermark_rowid: -1, done: 1 }).onConflictDoUpdate({ target: PartSearchBackfillTable.id, set: { done: 1 } }),
      db.insert(SessionToolRecallBackfillTable).values({ source: "v1_part", watermark_rowid: -1, done: 1 }).onConflictDoUpdate({ target: SessionToolRecallBackfillTable.source, set: { done: 1 } }),
      db.insert(SessionToolRecallBackfillTable).values({ source: "v2_message", watermark_rowid: -1, done: 1 }).onConflictDoUpdate({ target: SessionToolRecallBackfillTable.source, set: { done: 1 } }),
    ]) {
      yield* row.run().pipe(Effect.orDie)
    }

    // One sparse EARLY tool hit (pre-checkpoint) for recall + retained parity.
    yield* SessionToolRecall.upsert(db as never, {
      source: "v1_part",
      message_id: "msg_pre_3",
      part_id: "prt_pre_3",
      session_id: String(SESSION),
      time_created: 13,
      search_text: "needle-early-instruction",
      tool: "read",
    } as never).pipe(Effect.orDie)
    // One retained TAIL tool hit.
    yield* SessionToolRecall.upsert(db as never, {
      source: "v1_part",
      message_id: "msg_tail_1",
      part_id: "prt_tail_1",
      session_id: String(SESSION),
      time_created: 201,
      search_text: "needle-tail-instruction",
      tool: "read",
    } as never).pipe(Effect.orDie)
    return { partCount: parts.length }
  })

const countingReader = (db: Database.Interface["db"]) => {
  const state = { ops: 0 }
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "select" || prop === "all") state.ops++
      const value = Reflect.get(target, prop)
      return typeof value === "function" ? value.bind(target) : value
    },
  }) as Database.Interface["db"]
  return { reader: proxy, state }
}

describe("§18 extreme-history scale probe", () => {
  test("bounded retained membership replaces the full effective-tail relabel (2k tail)", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedSession
        yield* seedCorpus({ tail: 2000 })
        const { db } = yield* Database.Service

        const recallStart = now()
        const result = yield* SessionRecall.recall(db, {
          sessionID: SESSION,
          mode: "search",
          query: "needle",
          tool: "read",
          limit: 5,
        })
        const recallMs = now() - recallStart
        expect(result.hits.length).toBe(2)
        const early = result.hits.find((hit) => hit.messageID === "msg_pre_3")!
        expect(early.checkpointRelation).toBe("unknown")

        // Oracle: the production selector's full effective tail (the O(tail)
        // path this change removes from the recall call site).
        const oracleStart = now()
        const oracle = yield* MessageV2.readCompactedFrom(SESSION as never, db as never)
        const oracleMs = now() - oracleStart
        const oracleIDs = new Set(oracle.map((item) => String(item.info.id)))
        expect(oracleIDs.has("msg_summary_abandoned")).toBe(false)
        expect(oracle.length).toBeGreaterThan(1900)

        const { reader, state } = countingReader(db)
        const probeIDs = ["msg_pre_3", "msg_pre_9", "msg_tail_1", "msg_summary_abandoned", "msg_tail_499"]
        const membershipStart = now()
        const retained = yield* MessageV2.effectiveMembership(reader, SESSION, probeIDs)
        const membershipMs = now() - membershipStart

        // Bounded gate: constant statement count, independent of tail size.
        expect(state.ops).toBeLessThanOrEqual(10)
        for (const id of probeIDs) expect(retained.has(id), id).toBe(oracleIDs.has(id))
        expect(retained.has("msg_pre_3")).toBe(false)
        expect(retained.has("msg_pre_9")).toBe(true)
        expect(retained.has("msg_tail_1")).toBe(true)

        console.log(
          "SECTION18_BOUNDED",
          JSON.stringify({
            scenario: "recall-relabel-bounded",
            tailMessages: 2000,
            recallHits: result.hits.length,
            recallMs: Number(recallMs.toFixed(2)),
            oracleMs: Number(oracleMs.toFixed(2)),
            oracleRowsReturned: oracle.length,
            oracleApproxBytes: JSON.stringify(oracle).length,
            membershipMs: Number(membershipMs.toFixed(2)),
            membershipStatementCount: state.ops,
            membership: [...retained],
            extrapolation:
              "1B tokens ~= 250k messages at 4k tokens/message; the before-relabel path scaled tail/50 selects with full hydration, membership now has constant statement count",
          }),
        )
      }),
    )
  }, 120_000)

  test("boundary lookup scales with session part rows (current JSON predicate vs column predicate)", async () => {
    const rows: Record<string, unknown>[] = []
    for (const extraParts of [1_000, 10_000, 50_000]) {
      await run(
        Effect.gen(function* () {
          yield* seedSession
          const seeded = yield* seedCorpus({ tail: 400, extraParts })
          const { db } = yield* Database.Service

          const jsonSamples: number[] = []
          for (let i = 0; i < 3; i++) {
            const start = now()
            const boundary = yield* CompactionAdmission.latestAdmittedBoundary(db, SESSION)
            jsonSamples.push(now() - start)
            expect(boundary?.messageID).toBe("msg_marker")
            expect(boundary?.checkpointMessageID).toBe("msg_summary")
          }

          const columnSamples: number[] = []
          for (let i = 0; i < 3; i++) {
            const start = now()
            const count = yield* db.all<{ n: number }>(sql`
              SELECT count(*) AS n
              FROM part p JOIN message m ON m.id = p.message_id
              WHERE p.session_id = ${String(SESSION)} AND p.context_compaction = 1
            `)
            columnSamples.push(now() - start)
            expect(count[0]!.n).toBe(1)
          }

          const plan = yield* db.all<{ detail: string }>(sql`
            EXPLAIN QUERY PLAN
            SELECT p.id, p.message_id, p.data
            FROM part p JOIN message m ON m.id = p.message_id
            WHERE p.session_id = ${String(SESSION)} AND p.context_compaction = 1
            ORDER BY m.time_created DESC, m.id DESC
          `)

          rows.push({
            parts: seeded.partCount,
            tailMessages: 400,
            // Owner now merges flagged + legacy populations (MAX admitted), so
            // this includes the conservative legacy prefilter scan.
            boundaryJsonP50Ms: Number(median(jsonSamples).toFixed(2)),
            boundaryColumnP50Ms: Number(median(columnSamples).toFixed(2)),
            plan: plan.map((row) => row.detail).join(" | "),
          })
        }),
      )
    }
    console.log("SECTION18_BOUNDARY_SCALE", JSON.stringify({ scenario: "boundary-lookup", rows }))
    expect(rows).toHaveLength(3)
    expect(String(rows[2]!.plan)).toContain("part_session_compaction_probe_idx")
  }, 180_000)

  test("proposed bounded membership predicate matches the selector on probe ids", async () => {
    await run(
      Effect.gen(function* () {
        yield* seedSession
        yield* seedCorpus({ tail: 500 })
        const { db } = yield* Database.Service
        const effective = yield* MessageV2.readCompactedFrom(SESSION as never, db as never)
        const effectiveIDs = new Set(effective.map((item) => String(item.info.id)))

        // Proposed owner-level predicate (NOT implemented in production yet):
        // 1 bounded boundary lookup + 1 tail_start row + 1 IN(...) hit-row query.
        const boundary = yield* CompactionAdmission.latestAdmittedBoundary(db, SESSION)
        expect(boundary).toBeDefined()
        const tailStart = yield* db.all<{ id: string; time_created: number }>(sql`
          SELECT json_extract(p.data, '$.tail_start_id') AS id, m.time_created
          FROM part p JOIN message m ON m.id = json_extract(p.data, '$.tail_start_id')
          WHERE p.session_id = ${String(SESSION)} AND p.message_id = ${boundary!.messageID}
            AND json_extract(p.data, '$.type') = 'compaction'
        `)
        const start = tailStart[0]!
        const window = { time: Math.min(start.time_created, boundary!.createdAt), id: start.id }
        const probeIDs = ["msg_pre_3", "msg_pre_9", "msg_tail_1", "msg_summary_abandoned", "msg_tail_499"]
        const hitRows = yield* db.all<{
          id: string
          time_created: number
          role: string | null
          parent_id: string | null
          summary: number | boolean | null
        }>(sql`
          SELECT m.id, m.time_created,
                 json_extract(m.data, '$.role') AS role,
                 json_extract(m.data, '$.parentID') AS parent_id,
                 json_extract(m.data, '$.summary') AS summary
          FROM message m
          WHERE m.session_id = ${String(SESSION)}
            AND m.id IN (${sql.join(probeIDs.map((id) => sql`${id}`), sql`, `)})
        `)
        const proposed = new Set<string>()
        for (const row of hitRows) {
          if (
            row.role === "assistant" &&
            (row.summary === 1 || row.summary === true) &&
            row.parent_id === boundary!.messageID &&
            row.id !== boundary!.checkpointMessageID
          )
            continue
          const newer =
            row.time_created > window.time || (row.time_created === window.time && row.id >= window.id)
          if (newer) proposed.add(row.id)
        }

        for (const id of probeIDs) {
          expect({ id, effective: effectiveIDs.has(id), proposed: proposed.has(id) }).toEqual({
            id,
            effective: effectiveIDs.has(id),
            proposed: proposed.has(id),
          })
        }
        console.log(
          "SECTION18_PROPOSED_MEMBERSHIP",
          JSON.stringify({
            probeIDs,
            boundary: boundary,
            window,
            hitRows,
            effective: [...effectiveIDs].filter((id) => probeIDs.includes(id)),
            proposed: [...proposed],
          }),
        )
        for (const id of probeIDs) expect(proposed.has(id)).toBe(effectiveIDs.has(id))
      }),
    )
  }, 60_000)

  test("bounded effective tail matches the selector tail across compaction shapes", async () => {
    const shapes = ["admitted", "pending", "failed", "mismatched", "no-checkpoint"] as const
    const results: Record<string, unknown>[] = []
    for (const shape of shapes) {
      await run(
        Effect.gen(function* () {
          yield* seedSession
          yield* seedCorpus({ tail: 30 })
          const { db } = yield* Database.Service
          if (shape === "pending") {
            yield* db.run(sql`UPDATE part SET data = json_set(data, '$.pending', json('true')) WHERE id = 'prt_marker'`).pipe(Effect.orDie)
          }
          if (shape === "failed") {
            yield* db.run(sql`UPDATE message SET data = json_set(data, '$.finish', 'length') WHERE id = 'msg_summary'`).pipe(Effect.orDie)
          }
          if (shape === "mismatched") {
            yield* db.run(sql`UPDATE part SET data = json_set(data, '$.checkpoint_message_id', 'msg_summary_abandoned') WHERE id = 'prt_marker'`).pipe(Effect.orDie)
          }
          if (shape === "no-checkpoint") {
            yield* db.run(sql`DELETE FROM part WHERE id = 'prt_marker'`).pipe(Effect.orDie)
          }

          const oracle = (yield* MessageV2.readCompactedFrom(SESSION as never, db as never))
            .slice(-8)
            .map((item) => ({ id: String(item.info.id), role: String((item.info as { role?: string }).role ?? "unknown") }))
          const { reader, state } = countingReader(db)
          const bounded = yield* MessageV2.readEffectiveTail(reader, SESSION, 8)
          expect(bounded.map((item) => ({ id: item.id, role: item.role ?? "unknown" }))).toEqual(oracle)
          results.push({ shape, tailIds: bounded.map((item) => item.id), statements: state.ops })
        }),
      )
    }

    // Statement count must not scale with tail size.
    await run(
      Effect.gen(function* () {
        yield* seedSession
        yield* seedCorpus({ tail: 3000 })
        const { db } = yield* Database.Service
        const { reader, state } = countingReader(db)
        const bounded = yield* MessageV2.readEffectiveTail(reader, SESSION, 8)
        expect(bounded.length).toBe(8)
        results.push({ shape: "tail-3000", statements: state.ops })
      }),
    )

    console.log("SECTION18_EFFECTIVE_TAIL", JSON.stringify({ scenario: "bounded-effective-tail", results }))
    const small = results.find((row) => row.shape === "admitted")!
    const large = results.find((row) => row.shape === "tail-3000")!
    expect(Number(small.statements)).toBeLessThanOrEqual(12)
    expect(Number(large.statements)).toBeLessThanOrEqual(12)
  }, 180_000)
})
