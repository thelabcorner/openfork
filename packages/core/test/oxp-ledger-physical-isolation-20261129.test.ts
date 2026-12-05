import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpHistoryPayloadTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"

describe("physically isolated OXP ledger architecture (NOT production cutover)", () => {
  test("rejects accidental WAL aliasing and ambiguous relative storage identity", () => {
    expect(() => OxpLedger.filename("relative.db")).toThrow("absolute")
    expect(() => OxpLedger.filename(join(tmpdir(), OxpLedger.BASENAME))).toThrow("alias")
    expect(OxpLedger.filename(":memory:")).toBe(":memory:")
    expect(OxpLedger.filename(join(tmpdir(), "native-openfork.db"))).not.toBe(join(tmpdir(), "native-openfork.db"))
  })

  test("1/3/6 full history admissions finish under a permanently held native writer; restart, archive, delete preserve invariants", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-separate-wal-"))
    const mainFilename = join(dir, "native.db")
    const ledgerFilename = OxpLedger.filename(mainFilename)
    const main = new NativeSQLite(mainFilename, { create: true })
    let inTransaction = false
    try {
      main.exec("PRAGMA journal_mode = WAL")
      main.exec("CREATE TABLE native_writer_probe (id INTEGER PRIMARY KEY, value TEXT)")
      // The exact same condition that blocks legacy OXP history: another
      // process/connection owns the native Session WAL's only write lock.
      main.exec("BEGIN IMMEDIATE")
      inTransaction = true
      main.exec("INSERT INTO native_writer_probe(value) VALUES ('still-held')")
      const accepted = await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const handles: Array<{
            activityID: OxpActivitySchema.ActivityID
            invocationID: OxpActivitySchema.InvocationID
          }> = []
          for (const concurrency of [1, 3, 6]) {
            const current = yield* Effect.forEach(
              Array.from({ length: concurrency }, (_, i) => i),
              (index) =>
                Effect.gen(function* () {
                  const token = `parallel-${concurrency}-${index}`
                  const handle = yield* activity.begin({
                    correlation: { scheme: "mcp-session-id", digest: "shared-oxp-parent", scope: "unknown" },
                    hostRunID: "isolated-oxp-writer",
                    plane: "augmentation",
                    tool: "read",
                    detail: { args: { key: token } },
                  })
                  yield* OxpHistoryRecorder.admit(events, {
                    ...handle,
                    hostRunID: "isolated-oxp-writer",
                    plane: "augmentation",
                    tool: "read",
                    request: { key: token, proof: "exact-request" },
                    turnKind: "attributed",
                  })
                  yield* OxpHistoryRecorder.settle(events, {
                    ...handle,
                    status: "success",
                    outcome: { key: token, proof: "exact-outcome" },
                  })
                  expect(
                    yield* activity.settle({
                      invocationID: handle.invocationID,
                      status: "success",
                      detail: { output: token },
                    }),
                  ).toBe(true)
                  return handle
                }),
              { concurrency },
            )
            handles.push(...current)
          }
          const count = yield* (yield* Database.Service).db.get<{ count: number }>(
            "SELECT count(*) AS count FROM oxp_invocation",
          )
          expect(count?.count).toBe(10)
          return handles
        }).pipe(Effect.provide(OxpLedger.isolatedLayer(mainFilename)), Effect.timeout("20 seconds")),
      )
      expect(accepted).toHaveLength(10)
      // No writes to native Session DB, even while the native writer lock was held.
      const mainHasActivity = main
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='oxp_invocation'")
        .get()
      expect(mainHasActivity).toBeNull()
      const mainPending = main.query<{ count: number }, []>("SELECT count(*) AS count FROM native_writer_probe").get()
      expect(mainPending?.count).toBe(1)

      // A fresh owner reading the independent file sees durable events and
      // invocation identities, not an in-memory simulation or synthetic success.
      await Effect.runPromise(
        Effect.gen(function* () {
          const inspection = yield* OxpActivityInspection.Service
          const activity = yield* OxpActivity.Service
          const { db } = yield* Database.Service
          const first = accepted[0]!
          const page = yield* inspection.invocations({ activityID: first.activityID, limit: 20 })
          expect(page.items).toHaveLength(10)
          const detail = yield* inspection.invocationDetail(first.invocationID)
          expect(detail?.request).toEqual({ args: { key: "parallel-1-0" } })
          const invocations = yield* db.select().from(OxpInvocationTable).all().pipe(Effect.orDie)
          expect(invocations).toHaveLength(10)
          const history = yield* db
            .select()
            .from(EventTable)
            .where(eq(EventTable.aggregate_id, first.activityID))
            .all()
            .pipe(Effect.orDie)
          expect(history.filter((row) => row.type.startsWith("oxpHistory.invocation.admitted"))).toHaveLength(10)
          expect(history.filter((row) => row.type.startsWith("oxpHistory.invocation.settled"))).toHaveLength(10)
          const pointers = yield* db.select().from(OxpHistoryPayloadTable).all().pipe(Effect.orDie)
          expect(pointers).toHaveLength(10)
          expect(pointers.every((row) => row.admitted_seq != null && row.settled_seq != null)).toBe(true)
          expect(yield* activity.archive(first.activityID, true)).toBe(true)
          expect(yield* activity.archive(first.activityID, false)).toBe(true)
          expect(yield* activity.deleteHistory(first.activityID)).toBe(true)
          expect(yield* inspection.invocationDetail(first.invocationID)).toBeUndefined()
          const after = yield* db
            .select()
            .from(EventTable)
            .where(eq(EventTable.aggregate_id, first.activityID))
            .all()
            .pipe(Effect.orDie)
          expect(after).toHaveLength(0)
        }).pipe(Effect.provide(OxpLedger.isolatedLayer(mainFilename)), Effect.timeout("20 seconds")),
      )
      // The native DB is still inside its uncommitted transaction: OXP did
      // not release, retry, force-checkpoint or change its owner's WAL lock.
      expect(main.inTransaction).toBe(true)
      expect(ledgerFilename).not.toBe(mainFilename)
    } finally {
      if (inTransaction) {
        try {
          main.exec("ROLLBACK")
        } catch {}
      }
      main.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 40_000)
})
