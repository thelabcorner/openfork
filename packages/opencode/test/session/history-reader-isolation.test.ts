import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Deferred, Effect, Fiber, Option } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { MessageV2 } from "../../src/session/message-v2"
import type { SessionID } from "../../src/session/schema"

/**
 * A full V1 history page used to acquire the global interactive reader and
 * starve every unrelated Session/OXP/UI query behind its part hydration.
 * Pin that reader deliberately AND hold the bulk analytics scan gate: exact
 * execution-critical history must still progress through the other independent
 * worker-backed scan connection without bypassing its SQLite reader permit.
 */
test("V1 history hydration does not need the interactive reader permit", async () => {
  const folder = mkdtempSync(join(tmpdir(), "openfork-history-reader-isolation-"))
  const filename = join(folder, "history.db")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const database = yield* Database.Service
      const { db, readDb } = database
      const sessionID = "ses_history_reader_isolation" as SessionID
      yield* db.run(sql`INSERT INTO project (id,worktree,name,sandboxes,time_created,time_updated)
        VALUES ('proj_history_reader','/history-reader','history-reader','[]',1000,1000)`)
      yield* db.run(sql`INSERT INTO session (id,project_id,directory,slug,title,version,time_created,time_updated)
        VALUES (${sessionID},'proj_history_reader','/history-reader','history-reader','History','1',1000,1000)`)
      for (let i = 0; i < 55; i++) {
        const id = `msg_history_reader_${String(i).padStart(3, "0")}`
        yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
          VALUES (${id},${sessionID},${1000 + i},${1000 + i},${JSON.stringify({ role:"user",time:{created:1000+i} })})`)
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
          VALUES (${`prt_history_reader_${String(i).padStart(3, "0")}`},${id},${sessionID},${1000+i},${1000+i},
            ${JSON.stringify({type:"text",text:`body ${i}`})})`)
      }

      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const held = yield* Effect.forkScoped(readDb.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.get(sql`SELECT id FROM session WHERE id = ${sessionID}`)
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }), { behavior: "deferred" },
      ))
      yield* Deferred.await(entered)
      // P7: a live analytics callback occupies the single bulk gate in the
      // default two-reader scan pool. Execution-critical history must borrow
      // the idle reserved reader rather than waiting 30s behind this gate.
      const analyticsEntered = yield* Deferred.make<void>()
      const releaseAnalytics = yield* Deferred.make<void>()
      const analytics = yield* Effect.forkScoped(database.withScanDb!(
        (reader) => reader.transaction((tx) => Effect.gen(function* () {
          yield* tx.get(sql`SELECT COUNT(*) AS n FROM message WHERE session_id = ${sessionID}`)
          yield* Deferred.succeed(analyticsEntered, undefined)
          yield* Deferred.await(releaseAnalytics)
        }), { behavior: "deferred" }),
        { workload: "analytics", admissionTimeoutMs: 1_000 },
      ))
      yield* Deferred.await(analyticsEntered)
      const result = yield* Effect.timeoutOption(
        Effect.gen(function* () {
          const page = yield* MessageV2.historyPage({ sessionID, limit: 50 })
          const compacted = yield* MessageV2.streamCompacted(sessionID)
          const events = { listenAggregate: () => Effect.succeed(Effect.void) } as any
          const projection = yield* MessageV2.makeDrainHistory({ sessionID, db: readDb, events })
          const promptHistory = yield* projection.history()
          yield* projection.close
          return { page, compacted, promptHistory }
        }),
        5000,
      ).pipe(Effect.ensuring(Effect.gen(function* () {
        yield* Deferred.succeed(releaseAnalytics, undefined)
        yield* Deferred.succeed(release, undefined)
      })))
      yield* Fiber.join(analytics)
      yield* Fiber.join(held)
      expect(Option.isSome(result)).toBe(true)
      if (Option.isNone(result)) return
      expect(result.value.page.items).toHaveLength(50)
      expect(result.value.page.more).toBe(true)
      expect(result.value.page.items[0]?.parts[0]?.type).toBe("text")
      expect(result.value.compacted).toHaveLength(55)
      expect(result.value.promptHistory).toHaveLength(55)
    }).pipe(Effect.provide(Database.layerFromPath(filename)))))
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}, 30_000)
