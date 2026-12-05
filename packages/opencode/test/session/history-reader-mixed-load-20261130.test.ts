import { expect, test } from "bun:test"
import { Database as NativeSqlite } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { MessageV2 } from "../../src/session/message-v2"
import type { SessionID } from "../../src/session/schema"

/**
 * P7 real SQLite/WAL integration acceptance, NOT installed ESPACK evidence.
 * 12 independent original V1 session histories, one permanently locked native
 * SQLite writer, one pinned interactive read snapshot, and one analytics scan
 * holding the bulk-only admission token. The other scan reader must serve
 * exact canonical histories at concurrency 1/3/6/12, with no cross-session
 * message mixups, made-up partial replies, or native fallback.
 *
 * All files are under a new disposable OS temp directory, never production.
 */
test("canonical V1 history is exact for 1/3/6/12 sessions under native WAL writer, UI and analytics holds", async () => {
  const folder = mkdtempSync(join(tmpdir(), "openfork-p7-mixed-session-history-"))
  const filename = join(folder, "native-disposable.db")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const database = yield* Database.Service
      const { db, readDb } = database
      const sessionIDs = Array.from({ length: 12 }, (_, index) =>
        `ses_p7_mixed_${String(index).padStart(2, "0")}` as SessionID)
      yield* db.transaction((tx) => Effect.gen(function* () {
        yield* tx.run(sql`INSERT INTO project (id, worktree, name, sandboxes, time_created, time_updated)
          VALUES ('project_p7_mixed','/p7-mixed-fixture','p7-mixed-fixture','[]',1000,1000)`)
        for (const [index, sessionID] of sessionIDs.entries()) {
          yield* tx.run(sql`INSERT INTO session (id,project_id,directory,slug,title,version,time_created,time_updated)
            VALUES (${sessionID},'project_p7_mixed','/p7-mixed-fixture',${"mixed-" + index},${"Mixed " + index},'1',1000,1000)`)
          for (let message = 0; message < 8; message++) {
            const msgID = `msg_p7_mixed_${index}_${message}`
            yield* tx.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
              VALUES (${msgID},${sessionID},${1000 + message},${1000 + message},
                ${JSON.stringify({ role: "user", time: { created: 1000 + message } })})`)
            yield* tx.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
              VALUES (${`part_p7_mixed_${index}_${message}`},${msgID},${sessionID},
                ${1000 + message},${1000 + message},
                ${JSON.stringify({ type: "text", text: `body session ${index} message ${message}` })})`)
          }
        }
      }), { behavior: "immediate" })

      // Native WAL write ownership is independent of both read handles.
      // An acknowledged history must not wait for this writer to release.
      const native = new NativeSqlite(filename, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      const verified = yield* Effect.exit(Effect.gen(function* () {
        const uiEntered = yield* Deferred.make<void>()
        const releaseUI = yield* Deferred.make<void>()
        const ui = yield* Effect.forkScoped(readDb.transaction((tx) => Effect.gen(function* () {
          expect((yield* tx.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM session WHERE project_id='project_p7_mixed'`))?.n).toBe(12)
          yield* Deferred.succeed(uiEntered, undefined)
          yield* Deferred.await(releaseUI)
        }), { behavior: "deferred" }))
        yield* Deferred.await(uiEntered)

        const analyticsEntered = yield* Deferred.make<void>()
        const releaseAnalytics = yield* Deferred.make<void>()
        const analytics = yield* Effect.forkScoped(database.withScanDb!(
          (reader) => reader.transaction((tx) => Effect.gen(function* () {
            expect((yield* tx.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM message`))?.n).toBeGreaterThanOrEqual(96)
            yield* Deferred.succeed(analyticsEntered, undefined)
            yield* Deferred.await(releaseAnalytics)
          }), { behavior: "deferred" }),
          { workload: "analytics", admissionTimeoutMs: 1_500 },
        ))
        yield* Deferred.await(analyticsEntered)

        const reads = Effect.gen(function* () {
          for (const workers of [1, 3, 6, 12]) {
            const selected = sessionIDs.slice(0, workers)
            const outcomes = yield* Effect.forEach(selected, (sessionID, index) =>
              Effect.gen(function* () {
                const page = yield* MessageV2.historyPage({ sessionID, limit: 8 })
                const full = yield* MessageV2.streamCompacted(sessionID)
                expect(page.items).toHaveLength(8)
                expect(full).toHaveLength(8)
                expect(page.more).toBe(false)
                expect(page.items.every((item) => item.info.sessionID === sessionID)).toBe(true)
                expect(full.every((item) => item.info.sessionID === sessionID)).toBe(true)
                expect(page.items[0]?.parts[0]?.type).toBe("text")
                expect(page.items[0]?.parts[0]).toMatchObject({
                  type: "text", text: `body session ${index} message 0`,
                })
                return sessionID
              }), { concurrency: "unbounded" })
            expect(outcomes).toEqual(selected)
            // The same scan pool also serves a later small timeline page,
            // even while the first interactive snapshot and bulk analytics
            // remain intentionally pinned and native WAL has a writer.
            expect((yield* database.withScanDb!(
              (reader) => reader.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM session WHERE project_id='project_p7_mixed'`),
              { workload: "interactive-timeline", admissionTimeoutMs: 1_500 },
            ))?.n).toBe(12)
          }
        })
        const result = yield* Effect.exit(reads.pipe(Effect.timeout("24 seconds"))).pipe(
          Effect.ensuring(Effect.gen(function* () {
            yield* Deferred.succeed(releaseAnalytics, undefined)
            yield* Deferred.succeed(releaseUI, undefined)
          })),
        )
        yield* Fiber.join(analytics)
        yield* Fiber.join(ui)
        if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
        return result.value
      }))
      native.exec("ROLLBACK")
      native.close()
      if (Exit.isFailure(verified)) return yield* Effect.failCause(verified.cause)
      return verified.value
    }).pipe(
      Effect.provide(Database.layerFromPath(filename, { scanReaders: 2 })),
      Effect.timeout("38 seconds"),
    )))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
  }
}, 45_000)
