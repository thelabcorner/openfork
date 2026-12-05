/**
 * Independent peer regression: a partial compaction projection must never
 * prefer an older indexed checkpoint over newer valid legacy evidence.
 *
 * Test-only in-memory database. No production migrations or retained data.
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

const SESSION = SessionSchema.ID.make("ses_peer_mixed_projection")

const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({
    id: ProjectV2.ID.global,
    worktree: AbsolutePath.make("/peer"),
    sandboxes: [],
  }).onConflictDoNothing().run().pipe(Effect.orDie)
  yield* db.insert(SessionTable).values({
    id: SESSION,
    project_id: ProjectV2.ID.global,
    slug: "peer-mixed-projection",
    directory: "/peer",
    title: "Peer mixed projection",
    version: "test",
  }).run().pipe(Effect.orDie)
})

const checkpoint = (id: string, time: number, options: {
  indexed: boolean
  pending?: boolean
  finish?: string
  markerType?: "compaction" | "text"
}) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  const marker = `msg_peer_${id}_marker`
  const summary = `msg_peer_${id}_summary`
  const markerData = options.markerType === "text"
    ? { type: "text", text: "not actually a compaction" }
    : { type: "compaction", pending: options.pending ?? false, checkpoint_message_id: summary }
  yield* db.insert(MessageTable).values({
    id: marker as never,
    session_id: SESSION as never,
    time_created: time,
    data: { role: "user", time: { created: time } } as never,
  }).run().pipe(Effect.orDie)
  yield* db.insert(PartTable).values({
    id: `prt_peer_${id}_marker` as never,
    message_id: marker as never,
    session_id: SESSION as never,
    time_created: time,
    context_compaction: options.indexed,
    data: markerData as never,
    search_text: "",
  }).run().pipe(Effect.orDie)
  yield* db.insert(MessageTable).values({
    id: summary as never,
    session_id: SESSION as never,
    time_created: time + 1,
    data: {
      role: "assistant",
      parentID: marker,
      summary: true,
      finish: options.finish ?? "stop",
      time: { created: time + 1 },
    } as never,
  }).run().pipe(Effect.orDie)
  yield* db.insert(PartTable).values({
    id: `prt_peer_${id}_summary` as never,
    message_id: summary as never,
    session_id: SESSION as never,
    time_created: time + 1,
    data: { type: "text", text: `summary ${id}`, time: { start: time + 1 } } as never,
    search_text: "",
  }).run().pipe(Effect.orDie)
  return { marker, summary, time }
})

describe("peer checkpoint projection parity", () => {
  test("newer unprojected legacy admitted boundary beats older indexed admitted boundary", async () => {
    await run(Effect.gen(function* () {
      yield* setup
      yield* checkpoint("old_indexed", 100, { indexed: true })
      const newest = yield* checkpoint("new_legacy", 200, { indexed: false })
      const { db } = yield* Database.Service
      expect(yield* CompactionAdmission.latestAdmittedBoundary(db, SESSION)).toEqual({
        messageID: newest.marker,
        createdAt: newest.time,
        checkpointMessageID: newest.summary,
      })
    }))
  })

  test("newer indexed pending boundary does not eclipse older admitted legacy checkpoint", async () => {
    await run(Effect.gen(function* () {
      yield* setup
      const legacy = yield* checkpoint("old_legacy", 100, { indexed: false })
      yield* checkpoint("new_pending", 200, { indexed: true, pending: true })
      const { db } = yield* Database.Service
      expect(yield* CompactionAdmission.latestAdmittedBoundary(db, SESSION)).toEqual({
        messageID: legacy.marker,
        createdAt: legacy.time,
        checkpointMessageID: legacy.summary,
      })
    }))
  })

  test("projected flag alone is not sufficient to admit a non-compaction part", async () => {
    await run(Effect.gen(function* () {
      yield* setup
      const older = yield* checkpoint("valid_legacy", 100, { indexed: false })
      yield* checkpoint("bogus_flag", 200, { indexed: true, markerType: "text" })
      const { db } = yield* Database.Service
      expect(yield* CompactionAdmission.latestAdmittedBoundary(db, SESSION)).toEqual({
        messageID: older.marker,
        createdAt: older.time,
        checkpointMessageID: older.summary,
      })
    }))
  })

  test("valid legacy JSON with escaped type text is still recognized", async () => {
    await run(Effect.gen(function* () {
      yield* setup
      const older = yield* checkpoint("normal_legacy", 100, { indexed: false })
      const newer = yield* checkpoint("escaped_legacy", 200, { indexed: false })
      const { db } = yield* Database.Service
      // JSON strings may validly encode the initial 'c' as a Unicode escape.
      // instr(data, '"compaction"') must not become a false-negative authority gate.
      const serialized = JSON.stringify({
        type: "compaction", pending: false, checkpoint_message_id: newer.summary,
      })
      const escaped = serialized.replace('"compaction"', '"\\u0063ompaction"')
      expect(escaped).toContain('\\u0063ompaction')
      yield* db.run(sql`UPDATE part SET data = ${escaped} WHERE id = ${`prt_peer_escaped_legacy_marker`}`).pipe(Effect.orDie)
      const decoded = yield* db.all<{ type: string }>(sql`SELECT json_extract(data, '$.type') AS type FROM part WHERE id = 'prt_peer_escaped_legacy_marker'`)
      expect(decoded[0]?.type).toBe("compaction")
      expect(yield* CompactionAdmission.latestAdmittedBoundary(db, SESSION)).toEqual({
        messageID: newer.marker,
        createdAt: newer.time,
        checkpointMessageID: newer.summary,
      })
      expect(older.marker).not.toBe(newer.marker)
    }))
  })
})
