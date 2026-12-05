/**
 * M2 proof: compaction admission rule (shared with production selector) and
 * read-side latest-admitted boundary reconstruction from producer evidence.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { CompactionAdmission } from "@opencode-ai/core/session/compaction-admission"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"

const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

const sessionID = SessionSchema.ID.make("ses_m2_admission")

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
    .values({
      id: sessionID,
      project_id: ProjectV2.ID.global,
      slug: "m2-admission",
      directory: "/project",
      title: "m2 admission",
      version: "test",
    })
    .run()
    .pipe(Effect.orDie)

  const message = (id: string, data: Record<string, unknown>, t: number) =>
    db
      .insert(MessageTable)
      .values({ id: id as never, session_id: sessionID as never, time_created: t, data: data as never })
      .run()
      .pipe(Effect.orDie)
  const part = (id: string, messageID: string, data: Record<string, unknown>, t: number) =>
    db
      .insert(PartTable)
      .values({
        id: id as never,
        message_id: messageID as never,
        session_id: sessionID as never,
        time_created: t,
        data: data as never,
        search_text: "",
      })
      .run()
      .pipe(Effect.orDie)

  // earliest durable history
  yield* message("msg_m2_u0", { role: "user", time: { created: 10 } }, 10)
  yield* part("prt_m2_u0", "msg_m2_u0", { type: "text", text: "early constraint", time: { start: 10 } }, 10)

  // generation 1: PENDING marker + finished summary (never a boundary)
  yield* message("msg_m2_c1", { role: "user", time: { created: 20 } }, 20)
  yield* part("prt_m2_c1", "msg_m2_c1", { type: "compaction", pending: true }, 20)
  yield* message("msg_m2_s1", { role: "assistant", parentID: "msg_m2_c1", summary: true, finish: "stop", time: { created: 21 } }, 21)
  yield* part("prt_m2_s1", "msg_m2_s1", { type: "text", text: "pending generation summary", time: { start: 21 } }, 21)

  // generation 2: FAILED summary (never a boundary)
  yield* message("msg_m2_c2", { role: "user", time: { created: 30 } }, 30)
  yield* part("prt_m2_c2", "msg_m2_c2", { type: "compaction", pending: false, checkpoint_message_id: "msg_m2_s2" }, 30)
  yield* message("msg_m2_s2", { role: "assistant", parentID: "msg_m2_c2", summary: true, finish: "length", time: { created: 31 } }, 31)
  yield* part("prt_m2_s2", "msg_m2_s2", { type: "text", text: "truncated summary", time: { start: 31 } }, 31)

  // generation 3: marker names a MISMATCHED candidate; s3 is stale (hidden)
  yield* message("msg_m2_c3", { role: "user", time: { created: 40 } }, 40)
  yield* part("prt_m2_c3", "msg_m2_c3", { type: "compaction", pending: false, checkpoint_message_id: "msg_m2_other" }, 40)
  yield* message("msg_m2_s3", { role: "assistant", parentID: "msg_m2_c3", summary: true, finish: "stop", time: { created: 41 } }, 41)
  yield* part("prt_m2_s3", "msg_m2_s3", { type: "text", text: "stale candidate summary", time: { start: 41 } }, 41)

  // generation 4: ADMITTED legacy marker (no checkpoint_message_id) + valid summary
  yield* message("msg_m2_c4", { role: "user", time: { created: 50 } }, 50)
  yield* part("prt_m2_c4", "msg_m2_c4", { type: "compaction", pending: false }, 50)
  yield* message("msg_m2_s4", { role: "assistant", parentID: "msg_m2_c4", summary: true, finish: "end_turn", time: { created: 51 } }, 51)
  yield* part("prt_m2_s4", "msg_m2_s4", { type: "text", text: "admitted generation summary", time: { start: 51 } }, 51)

  // generation 5: ADMITTED with explicit checkpoint id (newest boundary)
  yield* message("msg_m2_c5", { role: "user", time: { created: 60 } }, 60)
  yield* part("prt_m2_c5", "msg_m2_c5", { type: "compaction", pending: false, checkpoint_message_id: "msg_m2_s5" }, 60)
  yield* message("msg_m2_s5", { role: "assistant", parentID: "msg_m2_c5", summary: true, finish: "stop", time: { created: 61 } }, 61)
  yield* part("prt_m2_s5", "msg_m2_s5", { type: "text", text: "newest admitted summary", time: { start: 61 } }, 61)
})

describe("CompactionAdmission", () => {
  test("hasUsableSummary expresses the production admission rule", () => {
    const info = { summary: true, finish: "stop" as const }
    expect(CompactionAdmission.hasUsableSummary({ info, parts: [{ type: "text", text: "ok" }] })).toBe(true)
    // the opencode wrapper (hasUsableCompactionCheckpoint) delegates to this
    // rule; cross-checks against MessageV2.filterCompacted live in the opencode
    // checkpoint-equivalence probe and compaction suites.
    for (const parts of [
      [{ type: "text", text: " \n " }],
      [{ type: "reasoning", text: "hidden" }],
      [{ type: "text", text: "ok" }, { type: "tool", tool: "bash" }],
      [{ type: "text", text: "ok", ignored: true }],
    ]) {
      expect(CompactionAdmission.hasUsableSummary({ info, parts })).toBe(false)
    }
    for (const bad of [
      { summary: true, finish: "length" },
      { summary: true, finish: "error" },
      { summary: true, finish: "stop", error: { name: "boom" } },
      { summary: false, finish: "stop" },
    ]) {
      expect(CompactionAdmission.hasUsableSummary({ info: bad, parts: [{ type: "text", text: "ok" }] })).toBe(false)
    }
  })

  test("latestAdmittedBoundary skips pending, failed and mismatched generations", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const boundary = yield* CompactionAdmission.latestAdmittedBoundary(db, sessionID)
        expect(boundary).toEqual({
          messageID: "msg_m2_c5",
          createdAt: 60,
          checkpointMessageID: "msg_m2_s5",
        })
        // without generation 5 the next admitted is the legacy-marker generation 4
        yield* db.delete(PartTable).where(sql`id = 'prt_m2_c5'`).run().pipe(Effect.orDie)
        yield* db.delete(MessageTable).where(sql`id = 'msg_m2_s5'`).run().pipe(Effect.orDie)
        yield* db.delete(PartTable).where(sql`id = 'prt_m2_s5'`).run().pipe(Effect.orDie)
        const older = yield* CompactionAdmission.latestAdmittedBoundary(db, sessionID)
        expect(older).toEqual({
          messageID: "msg_m2_c4",
          createdAt: 50,
          checkpointMessageID: "msg_m2_s4",
        })
        // and without generation 4 there is no admitted boundary at all
        yield* db.delete(PartTable).where(sql`id = 'prt_m2_c4'`).run().pipe(Effect.orDie)
        yield* db.delete(MessageTable).where(sql`id = 'msg_m2_s4'`).run().pipe(Effect.orDie)
        yield* db.delete(PartTable).where(sql`id = 'prt_m2_s4'`).run().pipe(Effect.orDie)
        expect(yield* CompactionAdmission.latestAdmittedBoundary(db, sessionID)).toBeUndefined()
      }),
    )
  })

  test("mixed projection coverage: MAX admitted across projected and legacy markers", async () => {
    await run(
      Effect.gen(function* () {
        yield* seed
        const { db } = yield* Database.Service
        const message = (id: string, data: Record<string, unknown>, t: number) =>
          db
            .insert(MessageTable)
            .values({ id: id as never, session_id: sessionID as never, time_created: t, data: data as never })
            .run()
            .pipe(Effect.orDie)
        const part = (id: string, messageID: string, data: Record<string, unknown>, t: number, projected: boolean) =>
          db
            .insert(PartTable)
            .values({
              id: id as never,
              message_id: messageID as never,
              session_id: sessionID as never,
              time_created: t,
              context_compaction: projected,
              data: data as never,
              search_text: "",
            })
            .run()
            .pipe(Effect.orDie)

        // Older projected admitted checkpoint...
        yield* message("msg_mix_c_proj", { role: "user", time: { created: 200 } }, 200)
        yield* part("prt_mix_c_proj", "msg_mix_c_proj", { type: "compaction", pending: false, checkpoint_message_id: "msg_mix_s_proj" }, 200, true)
        yield* message("msg_mix_s_proj", { role: "assistant", parentID: "msg_mix_c_proj", summary: true, finish: "stop", time: { created: 201 } }, 201)
        yield* part("prt_mix_s_proj", "msg_mix_s_proj", { type: "text", text: "projected summary" }, 201, false)

        // ...and a NEWER legacy (unflagged) admitted marker: the true newest
        // boundary. Projected-first early return would wrongly hide it.
        yield* message("msg_mix_c_legacy", { role: "user", time: { created: 300 } }, 300)
        yield* part("prt_mix_c_legacy", "msg_mix_c_legacy", { type: "compaction", pending: false, checkpoint_message_id: "msg_mix_s_legacy" }, 300, false)
        yield* message("msg_mix_s_legacy", { role: "assistant", parentID: "msg_mix_c_legacy", summary: true, finish: "stop", time: { created: 301 } }, 301)
        yield* part("prt_mix_s_legacy", "msg_mix_s_legacy", { type: "text", text: "legacy summary" }, 301, false)

        expect(yield* CompactionAdmission.latestAdmittedBoundary(db, sessionID)).toEqual({
          messageID: "msg_mix_c_legacy",
          createdAt: 300,
          checkpointMessageID: "msg_mix_s_legacy",
        })

        // A newer projected PENDING marker must not eclipse the legacy boundary.
        yield* message("msg_mix_c_pending", { role: "user", time: { created: 400 } }, 400)
        yield* part("prt_mix_c_pending", "msg_mix_c_pending", { type: "compaction", pending: true }, 400, true)
        yield* message("msg_mix_s_pending", { role: "assistant", parentID: "msg_mix_c_pending", summary: true, finish: "stop", time: { created: 401 } }, 401)
        yield* part("prt_mix_s_pending", "msg_mix_s_pending", { type: "text", text: "pending summary" }, 401, false)
        expect((yield* CompactionAdmission.latestAdmittedBoundary(db, sessionID))?.messageID).toBe("msg_mix_c_legacy")

        // Opaque/non-JSON legacy data must not crash the conservative scan.
        yield* part("prt_mix_opaque", "msg_mix_c_legacy", { opaque: true } as never, 302, false)

        // Same-millisecond tie: higher marker id wins the descending order.
        yield* message("msg_mix_tie_a", { role: "user", time: { created: 500 } }, 500)
        yield* part("prt_mix_tie_a", "msg_mix_tie_a", { type: "compaction", pending: false, checkpoint_message_id: "msg_mix_tie_s_a" }, 500, true)
        yield* message("msg_mix_tie_s_a", { role: "assistant", parentID: "msg_mix_tie_a", summary: true, finish: "stop", time: { created: 500 } }, 500)
        yield* part("prt_mix_tie_s_a", "msg_mix_tie_s_a", { type: "text", text: "tie a" }, 500, false)
        yield* message("msg_mix_tie_b", { role: "user", time: { created: 500 } }, 500)
        yield* part("prt_mix_tie_b", "msg_mix_tie_b", { type: "compaction", pending: false, checkpoint_message_id: "msg_mix_tie_s_b" }, 500, true)
        yield* message("msg_mix_tie_s_b", { role: "assistant", parentID: "msg_mix_tie_b", summary: true, finish: "stop", time: { created: 500 } }, 500)
        yield* part("prt_mix_tie_s_b", "msg_mix_tie_s_b", { type: "text", text: "tie b" }, 500, false)
        expect(yield* CompactionAdmission.latestAdmittedBoundary(db, sessionID)).toEqual({
          messageID: "msg_mix_tie_b",
          createdAt: 500,
          checkpointMessageID: "msg_mix_tie_s_b",
        })
      }),
    )
  })
})
