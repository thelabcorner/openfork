/**
 * M1 contract: bounded chronology modes (recent / precompaction / search) with
 * deterministic (createdAt, messageID, partID) cursors, exact-Session scoping,
 * explicit fidelity/provenance labels, and fail-closed stale cursors.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { eq, sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionRecall } from "@opencode-ai/core/session/recall"
import { SessionSearch } from "@opencode-ai/core/session/search"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionToolRecall } from "@opencode-ai/core/session/tool-recall"
import { MessageTable, PartTable, SessionMessageTable, SessionTable } from "@opencode-ai/core/session/sql"

const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

const targetID = SessionSchema.ID.make("ses_m1_modes_target")
const otherID = SessionSchema.ID.make("ses_m1_modes_other")

// Evidence rows (chronological): u0..u2 v1 text parts, boundary message b1,
// then tail rows including a current-host v2 message.
const rows: Array<{ m: string; p: string; t: number; text: string }> = [
  { m: "msg_m1_u0", p: "prt_m1_u0", t: 10, text: "M1-NEEDLE early authorization constraint" },
  { m: "msg_m1_a0", p: "prt_m1_a0", t: 20, text: "M1 filler assistant work" },
  { m: "msg_m1_u1", p: "prt_m1_u1", t: 30, text: "M1-NEEDLE middle authorization note" },
  { m: "msg_m1_b1", p: "prt_m1_b1", t: 40, text: "M1 boundary summary" },
  { m: "msg_m1_u2", p: "prt_m1_u2", t: 50, text: "M1-NEEDLE late authorization tail" },
  { m: "msg_m1_a2", p: "prt_m1_a2", t: 60, text: "M1 tail assistant work" },
]

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values([
      {
        id: targetID,
        project_id: ProjectV2.ID.global,
        slug: "m1-modes-target",
        directory: "/project",
        title: "M1 modes target",
        version: "test",
      },
      {
        id: otherID,
        project_id: ProjectV2.ID.global,
        slug: "m1-modes-other",
        directory: "/project",
        title: "M1 modes other",
        version: "test",
      },
    ])
    .run()
    .pipe(Effect.orDie)
  for (const row of rows) {
    yield* db
      .insert(MessageTable)
      .values({
        id: row.m as never,
        session_id: targetID as never,
        time_created: row.t,
        data: { role: "user", time: { created: row.t } } as never,
      })
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(PartTable)
      .values({
        id: row.p as never,
        message_id: row.m as never,
        session_id: targetID as never,
        time_created: row.t,
        data: { type: "text", text: row.text, time: { start: row.t } } as never,
        search_text: row.text,
      })
      .run()
      .pipe(Effect.orDie)
  }
  // one current-host (v2) evidence row
  yield* db
    .insert(SessionMessageTable)
    .values({
      id: "msg_m1_v2" as never,
      session_id: targetID as never,
      type: "synthetic",
      seq: 1,
      time_created: 70,
      data: { text: "M1 current-host synthetic evidence", time: { created: 70 } } as never,
      search_text: "M1 current-host synthetic evidence",
    })
    .run()
    .pipe(Effect.orDie)
  // out-of-scope noise in another Session
  yield* db
    .insert(MessageTable)
    .values({
      id: "msg_m1_other" as never,
      session_id: otherID as never,
      time_created: 99,
      data: { role: "user", time: { created: 99 } } as never,
    })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(PartTable)
    .values({
      id: "prt_m1_other" as never,
      message_id: "msg_m1_other" as never,
      session_id: otherID as never,
      time_created: 99,
      data: { type: "text", text: "M1-NEEDLE foreign session evidence", time: { start: 99 } } as never,
      search_text: "M1-NEEDLE foreign session evidence",
    })
    .run()
    .pipe(Effect.orDie)
})

describe("SessionRecall M1 chronology modes", () => {
  test("recent mode lists bounded evidence newest-first with source, provenance and fidelity labels", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const result = yield* SessionRecall.recall(db, { sessionID: targetID, mode: "recent", limit: 50 })
        expect(result.hits.length).toBe(rows.length + 1)
        expect(result.hits.map((hit) => hit.messageID)).toEqual(["msg_m1_v2", "msg_m1_a2", "msg_m1_u2", "msg_m1_b1", "msg_m1_u1", "msg_m1_a0", "msg_m1_u0"])
        expect(result.hits.every((hit) => hit.sessionID === targetID)).toBe(true)
        expect(result.hits.every((hit) => hit.fidelity === "bounded-index-projection")).toBe(true)
        expect(result.hits.every((hit) => hit.indexed === true)).toBe(true)
        expect(result.hits[0]!.source).toBe("current-message")
        expect(result.hits[0]!.provenance).toBe("host-synthetic")
        expect(result.hits[1]!.source).toBe("v1-part")
        expect(result.hits[1]!.provenance).toBe("user")
        expect(result.nextCursor).toBeUndefined()
      }),
    )
  })

  test("cursor pages resume deterministically with full coverage and no duplicates", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const seen: string[] = []
        let cursor: string | undefined
        for (let page = 0; page < 4; page++) {
          const result: SessionRecall.RecallResult = yield* SessionRecall.recall(db, {
            sessionID: targetID,
            mode: "recent",
            limit: 2,
            ...(cursor ? { cursor } : {}),
          })
          seen.push(...result.hits.map((hit) => hit.partID ?? hit.messageID))
          if (!result.nextCursor) break
          cursor = result.nextCursor
        }
        expect(seen).toEqual(["msg_m1_v2", "prt_m1_a2", "prt_m1_u2", "prt_m1_b1", "prt_m1_u1", "prt_m1_a0", "prt_m1_u0"])
        expect(new Set(seen).size).toBe(seen.length)
      }),
    )
  })

  test("stale, malformed and foreign-session cursors fail closed", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const first = yield* SessionRecall.recall(db, {
          sessionID: targetID,
          mode: "precompaction",
          checkpointMessageID: "msg_m1_b1",
          limit: 2,
        })
        const cursor = first.nextCursor!
        // valid resume works (boundary set has 3 rows: page 2 holds the tail)
        const second = yield* SessionRecall.recall(db, {
          sessionID: targetID,
          mode: "precompaction",
          checkpointMessageID: "msg_m1_b1",
          limit: 2,
          cursor,
        })
        expect(second.hits.map((hit) => hit.messageID)).toEqual(["msg_m1_u0"])
        // stale: the boundary fingerprint changed
        const stale = yield* SessionRecall.recall(db, {
          sessionID: targetID,
          mode: "precompaction",
          limit: 2,
          cursor,
          checkpointMessageID: "msg_m1_u1",
        }).pipe(Effect.flip)
        expect(String((stale as { message?: string }).message)).toContain("stale")
        // stale: the mode fingerprint changed
        const staleMode = yield* SessionRecall.recall(db, {
          sessionID: targetID,
          mode: "recent",
          limit: 2,
          cursor,
        }).pipe(Effect.flip)
        expect(String((staleMode as { message?: string }).message)).toContain("stale")
        // malformed
        const malformed = yield* SessionRecall.recall(db, {
          sessionID: targetID,
          mode: "recent",
          limit: 2,
          cursor: "not-a-cursor!!",
        }).pipe(Effect.flip)
        expect(String((malformed as { message?: string }).message)).toContain("cursor")
        // foreign session: fingerprint binds the exact sessionID
        const foreign = yield* SessionRecall.recall(db, {
          sessionID: otherID,
          mode: "recent",
          limit: 2,
          cursor,
        }).pipe(Effect.flip)
        expect(String((foreign as { message?: string }).message)).toContain("stale")
      }),
    )
  })

  test("deleted cursor anchor rows cannot corrupt resumption", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const first = yield* SessionRecall.recall(db, { sessionID: targetID, mode: "recent", limit: 2 })
        const cursor = first.nextCursor!
        // delete the row the cursor anchors at (last hit of page 1)
        yield* db.delete(PartTable).where(eq(PartTable.id, "prt_m1_a2" as never)).run().pipe(Effect.orDie)
        const second = yield* SessionRecall.recall(db, { sessionID: targetID, mode: "recent", limit: 2, cursor })
        expect(second.hits.map((hit) => hit.partID)).toEqual(["prt_m1_u2", "prt_m1_b1"])
      }),
    )
  })

  test("precompaction mode scopes strictly before the boundary with relation labels", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const result = yield* SessionRecall.recall(db, {
          sessionID: targetID,
          mode: "precompaction",
          checkpointMessageID: "msg_m1_b1",
          limit: 50,
        })
        expect(result.hits.map((hit) => hit.messageID)).toEqual(["msg_m1_u1", "msg_m1_a0", "msg_m1_u0"])
        expect(result.hits.every((hit) => hit.checkpointRelation === "before")).toBe(true)
      }),
    )
  })

  test("precompaction with query returns ranked evidence inside the boundary only", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const result = yield* SessionRecall.recall(db, {
          sessionID: targetID,
          mode: "precompaction",
          checkpointMessageID: "msg_m1_b1",
          query: "authorization",
          limit: 50,
        })
        const ids = result.hits.map((hit) => hit.messageID)
        expect(ids.sort()).toEqual(["msg_m1_u0", "msg_m1_u1"])
        expect(result.hits.every((hit) => hit.checkpointRelation === "before")).toBe(true)
        expect(result.hits.every((hit) => hit.matchedTerms.length > 0)).toBe(true)
      }),
    )
  })

  test("checkpointMessageID must belong to the requested Session", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const failure = yield* SessionRecall.recall(db, {
          sessionID: targetID,
          mode: "precompaction",
          checkpointMessageID: "msg_m1_other",
          limit: 10,
        }).pipe(Effect.flip)
        expect(String((failure as { message?: string }).message)).toContain("not in the requested Session")
      }),
    )
  })

  test("mode contract enforcement: exact sessionID, query/tool placement, cursor placement", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const noSession = yield* SessionRecall.recall(db, { mode: "recent" }).pipe(Effect.flip)
        expect(String((noSession as { message?: string }).message)).toContain("exact sessionID")
        const recentQuery = yield* SessionRecall.recall(db, { sessionID: targetID, mode: "recent", query: "x" }).pipe(Effect.flip)
        expect(String((recentQuery as { message?: string }).message)).toContain("chronology listing")
        // tool filtering is legal in chronology modes (index-independent navigation)
        const toolRecent = yield* SessionRecall.recall(db, { sessionID: targetID, mode: "recent", tool: "bash" })
        expect(toolRecent.hits).toEqual([])
        const missingBoundary = yield* SessionRecall.recall(db, { sessionID: targetID, mode: "precompaction" }).pipe(Effect.flip)
        expect(String((missingBoundary as { message?: string }).message)).toContain("no admitted compaction")
        const cursorSearch = yield* SessionRecall.recall(db, {
          sessionID: targetID,
          mode: "search",
          query: "authorization",
          cursor: "x",
        }).pipe(Effect.flip)
        expect(String((cursorSearch as { message?: string }).message)).toContain("chronology listings")
      }),
    )
  })
})

  test("exact tool filtering works in chronology modes and precompaction tool search respects the boundary", async () => {
    await run(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const sid = SessionSchema.ID.make("ses_m1_toolfilter")
        yield* db
          .insert(ProjectTable)
          .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        yield* db
          .insert(SessionTable)
          .values({
            id: sid,
            project_id: ProjectV2.ID.global,
            slug: "m1-toolfilter",
            directory: "/project",
            title: "M1 toolfilter",
            version: "test",
          })
          .run()
          .pipe(Effect.orDie)
        const part = (id: string, messageID: string, t: number, data: Record<string, unknown>, text: string) =>
          db
            .insert(PartTable)
            .values({
              id: id as never,
              message_id: messageID as never,
              session_id: sid as never,
              time_created: t,
              data: data as never,
              search_text: text,
            })
            .run()
            .pipe(Effect.orDie)
        const message = (id: string, t: number) =>
          db
            .insert(MessageTable)
            .values({ id: id as never, session_id: sid as never, time_created: t, data: { role: "user", time: { created: t } } as never })
            .run()
            .pipe(Effect.orDie)
        yield* message("msg_m1tf_old_read", 10)
        yield* part("prt_m1tf_old_read", "msg_m1tf_old_read", 10, {
          type: "tool", tool: "read", callID: "c_old", state: { status: "completed", input: { filePath: "/p/a.sh" }, output: "old witness", title: "read", metadata: {}, time: { start: 1, end: 2 } },
        }, "tool:read {filePath:/p/a.sh}")
        yield* message("msg_m1tf_bash", 20)
        yield* part("prt_m1tf_bash", "msg_m1tf_bash", 20, {
          type: "tool", tool: "bash", callID: "c_bash", state: { status: "completed", input: { command: "x" }, output: "ok", title: "bash", metadata: {}, time: { start: 1, end: 2 } },
        }, "tool:bash {command:x}")
        yield* message("msg_m1tf_b", 25)
        yield* part("prt_m1tf_b", "msg_m1tf_b", 25, { type: "text", text: "boundary", time: { start: 25 } }, "boundary")
        yield* message("msg_m1tf_new_read", 30)
        yield* part("prt_m1tf_new_read", "msg_m1tf_new_read", 30, {
          type: "tool", tool: "read", callID: "c_new", state: { status: "completed", input: { filePath: "/p/a.sh" }, output: "new witness", title: "read", metadata: {}, time: { start: 1, end: 2 } },
        }, "tool:read {filePath:/p/a.sh}")

        const reads = yield* SessionRecall.recall(db, { sessionID: sid, mode: "recent", tool: "read", limit: 10 })
        expect(reads.hits.map((hit) => hit.partID)).toEqual(["prt_m1tf_new_read", "prt_m1tf_old_read"])
        expect(reads.hits.every((hit) => hit.tool === "read")).toBe(true)
        const bash = yield* SessionRecall.recall(db, { sessionID: sid, mode: "recent", tool: "bash", limit: 10 })
        expect(bash.hits.map((hit) => hit.partID)).toEqual(["prt_m1tf_bash"])
        expect((yield* SessionRecall.recall(db, { sessionID: sid, mode: "recent", tool: "edit", limit: 10 })).hits).toEqual([])

        // precompaction chronology + tool filter stays strictly before the boundary
        const bounded = yield* SessionRecall.recall(db, {
          sessionID: sid,
          mode: "precompaction",
          checkpointMessageID: "msg_m1tf_b",
          tool: "read",
          limit: 10,
        })
        expect(bounded.hits.map((hit) => hit.partID)).toEqual(["prt_m1tf_old_read"])

        // precompaction TERM search with tool filter applies the boundary in SQL
        yield* SessionToolRecall.upsert(db, {
          source: "v1_part",
          message_id: "msg_m1tf_old_read",
          part_id: "prt_m1tf_old_read",
          session_id: String(sid),
          time_created: 10,
          search_text: "needle tool input",
          tool: "read",
        } as never)
        yield* SessionToolRecall.upsert(db, {
          source: "v1_part",
          message_id: "msg_m1tf_new_read",
          part_id: "prt_m1tf_new_read",
          session_id: String(sid),
          time_created: 30,
          search_text: "needle tool input",
          tool: "read",
        } as never)
        const termBounded = yield* SessionRecall.recall(db, {
          sessionID: sid,
          mode: "precompaction",
          checkpointMessageID: "msg_m1tf_b",
          query: "needle",
          tool: "read",
          limit: 10,
        })
        expect(termBounded.hits.map((hit) => hit.partID)).toEqual(["prt_m1tf_old_read"])
        expect(termBounded.hits[0]!.tool).toBe("read")
      }),
    )
  })
