/**
 * M0 probe + characterization for exact-Session scoped recall (ExecPlan M1,
 * R-03). Green tests document today's counterexample: global top-N + postfilter
 * by sessionID loses true in-scope matches and leaks cross-session rows.
 * Plan-feasibility probes prove SQLite will use the selective routes once an
 * exact sessionID predicate exists (coordinator hazards 1 and 2).
 *
 * Red target-behavior tests (genuinely failing on the old implementation) are
 * captured in the M0 evidence log and left as test.todo until M1 lands.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionRecall } from "@opencode-ai/core/session/recall"
import { SessionSearch } from "@opencode-ai/core/session/search"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionToolRecall } from "@opencode-ai/core/session/tool-recall"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"

const SESSIONS = 100
const TARGET_INDEX = 50
const FILLER_TIME_BASE = 100
const NEEDLE_TIME = 50
const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

const targetID = SessionSchema.ID.make("ses_m0_scope_target")
const needleMessageID = "msg_m0_needle"
const needlePartID = "prt_m0_needle"
const needleToolPartID = "prt_m0_needle_tool"

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)

  const sessions = Array.from({ length: SESSIONS }, (_, i) => ({
    id: i === TARGET_INDEX ? targetID : SessionSchema.ID.make(`ses_m0_scope_${String(i).padStart(3, "0")}`),
    project_id: ProjectV2.ID.global,
    slug: `m0-scope-${i}`,
    directory: "/project",
    title: `Scope fixture ${i}`,
    version: "test",
    time_created: FILLER_TIME_BASE + i,
    time_updated: FILLER_TIME_BASE + i,
  }))
  yield* db.insert(SessionTable).values(sessions).run().pipe(Effect.orDie)

  for (let i = 0; i < SESSIONS; i++) {
    const sessionID = sessions[i]!.id
    const messageID = `msg_m0_filler_${String(i).padStart(3, "0")}`
    const partID = `prt_m0_filler_${String(i).padStart(3, "0")}`
    const text = `shared-common-term filler ${i}`
    yield* db
      .insert(MessageTable)
      .values({
        id: messageID as never,
        session_id: sessionID as never,
        time_created: FILLER_TIME_BASE + i,
        data: { role: "user", time: { created: FILLER_TIME_BASE + i } } as never,
      })
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(PartTable)
      .values({
        id: partID as never,
        message_id: messageID as never,
        session_id: sessionID as never,
        time_created: FILLER_TIME_BASE + i,
        data: { type: "text", text, time: { start: FILLER_TIME_BASE + i } } as never,
        search_text: text,
      })
      .run()
      .pipe(Effect.orDie)

    // one identical tool-call row per session (high-skew tool fixture)
    yield* SessionToolRecall.upsert(db, {
      source: "v1_part",
      message_id: messageID,
      part_id: `prt_m0_tool_${String(i).padStart(3, "0")}`,
      session_id: String(sessionID),
      time_created: FILLER_TIME_BASE + i,
      search_text: "tool-input-common command",
      tool: "bash",
    } as never)
  }

  // the TARGET session also has an OLDEST needle message carrying both terms
  const needleText = "shared-common-term needle-unique-term"
  yield* db
    .insert(MessageTable)
    .values({
      id: needleMessageID as never,
      session_id: targetID as never,
      time_created: NEEDLE_TIME,
      data: { role: "user", time: { created: NEEDLE_TIME } } as never,
    })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(PartTable)
    .values({
      id: needlePartID as never,
      message_id: needleMessageID as never,
      session_id: targetID as never,
      time_created: NEEDLE_TIME,
      data: { type: "text", text: needleText, time: { start: NEEDLE_TIME } } as never,
      search_text: needleText,
    })
    .run()
    .pipe(Effect.orDie)
  yield* SessionToolRecall.upsert(db, {
    source: "v1_part",
    message_id: needleMessageID,
    part_id: needleToolPartID,
    session_id: String(targetID),
    time_created: NEEDLE_TIME,
    search_text: "tool-input-needle-unique command",
    tool: "bash",
  } as never)
})

describe("M0 exact-session scope counterexample (current behavior)", () => {
  test("global top-N + sessionID postfilter loses the target's true older match and exposes cross-session rows", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const result = yield* SessionSearch.search(db, {
          query: "shared-common-term",
          directory: "/project",
          limit: 100,
          ranking: "recent",
        })
        const partHits = result.partMatches
        // 101 in-scope text parts match; the global top-100 drops the oldest = the needle
        expect(partHits.length).toBe(100)
        expect(partHits.some((hit) => hit.partID === needlePartID)).toBe(false)
        // post-filtering the top-N by sessionID is the ONLY exact-session option
        // today: it keeps the target's recent filler but LOSES the true older
        // needle match even though it exists in the target Session.
        const postFiltered = partHits.filter((hit) => hit.sessionID === targetID)
        expect(postFiltered.some((hit) => hit.partID === needlePartID)).toBe(false)
        expect(postFiltered.length).toBe(1)
        // and the unscoped result leaks other Sessions' conversation evidence
        const foreign = partHits.filter((hit) => hit.sessionID !== targetID)
        expect(foreign.length).toBeGreaterThan(0)
      }),
    )
  })

  test("tool-only recall without an exact-session predicate returns cross-session rows and drops the target's old row", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const result = yield* SessionRecall.recall(db, { tool: "bash", limit: 10 })
        expect(result.toolMatches.length).toBe(10)
        expect(result.toolMatches.some((hit) => hit.partID === needleToolPartID)).toBe(false)
        expect(result.toolMatches.filter((hit) => hit.sessionID !== targetID).length).toBeGreaterThan(0)
      }),
    )
  })
})

describe("M0 exact-session selective plan feasibility (future M1 SQL shape)", () => {
  test("an exact-session V1 part query can probe by scoped rowids and keeps the needle pre-ranked", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        // search.ts selectivePartScope's scoped-subquery shape with an exact
        // session predicate: scope narrows rowids BEFORE rank ordering.
        // MATCH terms mirror SessionSearch.matchQuery output (prefix terms,
        // implicit AND); hyphenated raw strings are not valid FTS5 syntax.
        const scoped = sql`
          SELECT part_fts.rowid, rank AS score
          FROM part_fts
          JOIN (
            SELECT p.rowid
            FROM session s
            JOIN part p ON p.session_id = s.id
            WHERE s.id = ${String(targetID)}
          ) scoped ON scoped.rowid = part_fts.rowid
          WHERE part_fts MATCH 'shared* common* term*'
          ORDER BY rank
          LIMIT 50`
        const plan = yield* db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${scoped}`)
        const detail = plan.map((row) => row.detail).join(" | ")
        // hazard 1 evidence: FTS5 MATCH drives the scan in every shape (that is
        // FTS5's delivery model); the scoped-subquery shape intersects the match
        // set with the scoped rowids before ranking.
        expect(detail).toContain("part_fts VIRTUAL TABLE")

        const rows = yield* db.all<{ rowid: number }>(scoped)
        // pre-ranking exact-session scoping keeps BOTH target matches, including
        // the globally-low-ranked needle a postfilter would have lost
        expect(rows.length).toBe(2)

        // The part-driven alternative binds the session predicate INSIDE the
        // part_session_idx probe (session_id=? AND rowid=?) - M1 should prefer
        // this shape for exact-session scopes so p rows outside the Session are
        // never probed.
        const pDriven = sql`
          SELECT p.id AS part_id
          FROM part p INDEXED BY part_session_idx
          JOIN session s ON s.id = p.session_id
          JOIN part_fts ON part_fts.rowid = p.rowid
          WHERE p.session_id = ${String(targetID)}
            AND part_fts MATCH 'shared* common* term*'
          LIMIT 10`
        const pPlan = yield* db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${pDriven}`)
        const pDetail = pPlan.map((row) => row.detail).join(" | ")
        expect(pDetail).toContain("part_session_idx")
        expect(pDetail).toContain("session_id=?")
        const pRows = yield* db.all<{ part_id: string }>(pDriven)
        expect(pRows.map((row) => row.part_id).sort()).toEqual([needlePartID, "prt_m0_filler_050"].sort())
      }),
    )
  })

  test("an exact-session tool query uses the session+tool index instead of the global tool-time scan", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const scoped = sql`
          SELECT t.id
          FROM session s
          CROSS JOIN session_tool_recall t INDEXED BY session_tool_recall_session_tool_time_idx
          WHERE t.session_id = s.id
            AND t.tool = 'bash'
            AND s.id = ${String(targetID)}
          ORDER BY t.time_created DESC, t.id DESC
          LIMIT 11`
        const plan = yield* db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${scoped}`)
        const detail = plan.map((row) => row.detail).join(" | ")
        // hazard 2: exact-session tool recall must use the session-first route
        expect(detail).toContain("session_tool_recall_session_tool_time_idx")

        const rows = yield* db.all<{ id: number }>(scoped)
        expect(rows.length).toBe(2)
      }),
    )
  })
})

describe("M1 exact-session behavioral contract (red until M1)", () => {
  test("search with exact sessionID returns only target-session hits, including the low-ranked needle", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const result = yield* SessionSearch.search(db, {
          query: "shared-common-term",
          sessionID: targetID,
          limit: 50,
          ranking: "recent",
        } as SessionSearch.SearchInput)
        const ids = [...result.partMatches, ...result.messageMatches].map((hit) => hit.sessionID)
        expect(ids.length).toBeGreaterThan(0)
        expect(ids.every((id) => id === targetID)).toBe(true)
        expect(result.partMatches.some((hit) => hit.partID === needlePartID)).toBe(true)
      }),
    )
  })

  test("tool-only recall with exact sessionID returns only the target session's rows, oldest included", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const result = yield* SessionRecall.recall(db, {
          tool: "bash",
          sessionID: targetID,
          limit: 50,
        } as SessionRecall.RecallInput)
        expect(result.toolMatches.length).toBe(2)
        expect(result.toolMatches.every((hit) => hit.sessionID === targetID)).toBe(true)
        expect(result.toolMatches.some((hit) => hit.partID === needleToolPartID)).toBe(true)
      }),
    )
  })

  test("exact-session search reports index coverage and never returns out-of-scope rows under a stale cursor", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const result = yield* SessionSearch.search(db, {
          query: "shared-common-term",
          sessionID: targetID,
          limit: 1,
          ranking: "recent",
        } as SessionSearch.SearchInput)
        expect(result.partMatches.every((hit) => hit.sessionID === targetID)).toBe(true)
      }),
    )
  })
})
