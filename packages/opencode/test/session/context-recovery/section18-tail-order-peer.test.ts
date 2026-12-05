/** Independent peer regression: effective context tail must match V1 selector order. */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { MessageV2 } from "@/session/message-v2"

const SESSION = SessionSchema.ID.make("ses_peer_tail_order")
const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({
    id: ProjectV2.ID.global,
    worktree: AbsolutePath.make("/peer"),
    sandboxes: [],
  }).onConflictDoNothing().run().pipe(Effect.orDie)
  yield* db.insert(SessionTable).values({
    id: SESSION,
    project_id: ProjectV2.ID.global,
    slug: "peer-tail-order",
    directory: "/peer",
    title: "Peer tail order",
    version: "test",
  }).run().pipe(Effect.orDie)
  const message = (id: string, role: string, t: number, extra: Record<string, unknown> = {}) =>
    db.insert(MessageTable).values({
      id: id as never,
      session_id: SESSION as never,
      time_created: t,
      data: { role, time: { created: t }, ...extra } as never,
    }).run().pipe(Effect.orDie)
  const part = (id: string, messageID: string, t: number, data: Record<string, unknown>, compaction = false) =>
    db.insert(PartTable).values({
      id: id as never,
      session_id: SESSION as never,
      message_id: messageID as never,
      time_created: t,
      data: { time: { start: t }, ...data } as never,
      context_compaction: compaction,
      search_text: "",
    }).run().pipe(Effect.orDie)
  yield* message("msg_peer_pre_a", "user", 10)
  yield* part("prt_peer_pre_a", "msg_peer_pre_a", 10, { type: "text", text: "retained A" })
  yield* message("msg_peer_pre_b", "user", 20)
  yield* part("prt_peer_pre_b", "msg_peer_pre_b", 20, { type: "text", text: "retained B" })
  yield* message("msg_peer_marker", "user", 100)
  yield* part("prt_peer_marker", "msg_peer_marker", 100, {
    type: "compaction",
    pending: false,
    checkpoint_message_id: "msg_peer_summary",
    tail_start_id: "msg_peer_pre_a",
  }, true)
  yield* message("msg_peer_summary", "assistant", 101, {
    parentID: "msg_peer_marker", summary: true, finish: "stop",
  })
  yield* part("prt_peer_summary", "msg_peer_summary", 101, { type: "text", text: "summary" })
})

describe("§18 peer selector-order parity", () => {
  test("short post-compaction tail reorders retained pre-marker messages", async () => {
    await run(Effect.gen(function* () {
      yield* seed
      const { db } = yield* Database.Service
      const selector = yield* MessageV2.readCompactedFrom(SESSION as never, db)
      const bounded = yield* MessageV2.readEffectiveTail(db, SESSION as never, 8)
      const oracleIDs = selector.slice(-8).map((item) => String(item.info.id))
      const boundedIDs = bounded.map((item) => String(item.id))
      expect(oracleIDs).toEqual([
        "msg_peer_marker", "msg_peer_summary", "msg_peer_pre_a", "msg_peer_pre_b",
      ])
      expect(boundedIDs).toEqual(oracleIDs)
    }))
  })

  test("page-scan cap cannot silently return a partial effective tail", async () => {
    await run(Effect.gen(function* () {
      yield* seed
      const { db } = yield* Database.Service
      // 560 abandoned summary candidates are later than the one promoted
      // summary, but their common parent is the marker. The selector excludes
      // all of them while retaining the compacted pre-marker tail.
      const abandonedMessages = Array.from({ length: 560 }, (_, i) => ({
        id: `msg_peer_abandoned_${String(i).padStart(4, "0")}` as never,
        session_id: SESSION as never,
        time_created: 200 + i,
        data: {
          role: "assistant", parentID: "msg_peer_marker", summary: true,
          finish: "stop", time: { created: 200 + i },
        } as never,
      }))
      const abandonedParts = abandonedMessages.map((m, i) => ({
        id: `prt_peer_abandoned_${String(i).padStart(4, "0")}` as never,
        session_id: SESSION as never,
        message_id: m.id,
        time_created: m.time_created,
        data: { type: "text", text: "abandoned candidate" } as never,
        search_text: "",
      }))
      yield* db.insert(MessageTable).values(abandonedMessages).run().pipe(Effect.orDie)
      yield* db.insert(PartTable).values(abandonedParts).run().pipe(Effect.orDie)
      yield* db.insert(MessageTable).values({
        id: "msg_peer_latest" as never,
        session_id: SESSION as never,
        time_created: 10000,
        data: { role: "user", time: { created: 10000 } } as never,
      }).run().pipe(Effect.orDie)
      yield* db.insert(PartTable).values({
        id: "prt_peer_latest" as never,
        session_id: SESSION as never,
        message_id: "msg_peer_latest" as never,
        time_created: 10000,
        data: { type: "text", text: "latest visible user turn" } as never,
        search_text: "",
      }).run().pipe(Effect.orDie)
      const selector = yield* MessageV2.readCompactedFrom(SESSION as never, db)
      const bounded = yield* MessageV2.readEffectiveTail(db, SESSION as never, 8)
      const oracleIDs = selector.slice(-8).map((item) => String(item.info.id))
      expect(oracleIDs).toEqual([
        "msg_peer_marker", "msg_peer_summary",
        "msg_peer_pre_a", "msg_peer_pre_b", "msg_peer_latest",
      ])
      expect(bounded.map((item) => String(item.id))).toEqual(oracleIDs)
    }))
  })

  test("examined-row budget fails closed rather than returning a partial tail", async () => {
    await run(Effect.gen(function* () {
      yield* seed
      const { db } = yield* Database.Service
      // All 4,300 newer candidates are abandoned; the actual retained messages
      // are beyond the 4,096 raw-row examination budget. Split fixture writes
      // to avoid driver parameter limits and test only reader behavior.
      for (let start = 0; start < 4300; start += 100) {
        const messages = Array.from({ length: Math.min(100, 4300 - start) }, (_, j) => {
          const i = start + j
          return {
            id: `msg_peer_deep_abandoned_${String(i).padStart(5, "0")}` as never,
            session_id: SESSION as never,
            time_created: 200 + i,
            data: {
              role: "assistant", parentID: "msg_peer_marker", summary: true,
              finish: "stop", time: { created: 200 + i },
            } as never,
          }
        })
        const parts = messages.map((message, j) => ({
          id: `prt_peer_deep_abandoned_${String(start + j).padStart(5, "0")}` as never,
          session_id: SESSION as never,
          message_id: message.id,
          time_created: message.time_created,
          data: { type: "text", text: "abandoned candidate" } as never,
          search_text: "",
        }))
        yield* db.insert(MessageTable).values(messages).run().pipe(Effect.orDie)
        yield* db.insert(PartTable).values(parts).run().pipe(Effect.orDie)
      }
      const result = yield* MessageV2.readEffectiveTail(db, SESSION as never, 8).pipe(
        Effect.map(() => "unexpected-success"),
        Effect.catch((error: unknown) => Effect.succeed((error as Error).name)),
      )
      expect(result).toBe("ContextHistoryScanRequired")
    }))
  })
})
