/**
 * OXP legacy two-commit deletion recovery: ownership and atomic rollback.
 * These disposable WAL fixtures never access the installed OpenFork database.
 * The already-committed single-transaction delete path is not replaced; this
 * tests only recovery of old parentless OXP aggregates.
 */
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { and, eq, sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventPayloadMetaTable, EventSequenceTable, EventTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpParentActivityTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"

const scratch = resolve(import.meta.dir, "../node_modules/.cache/openfork-performance/oxp-delete-orphan-guard")
const graph = (file: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
async function withFile(run: (file: string) => Promise<void>) {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "guard-"))
  try { await run(join(folder, "history.db")) }
  finally { rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) }
}

test("parentless non-OXP durable aggregate is never purged as OXP history", async () => {
  await withFile((file) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const activity = yield* OxpActivity.Service
      const id = OxpActivitySchema.ActivityID.create()
      yield* db.insert(EventSequenceTable).values({ aggregate_id: id, seq: 0 }).run().pipe(Effect.orDie)
      yield* db.insert(EventTable).values({
        id: "evt_foreign_guard" as never, aggregate_id: id,
        seq: 0, type: "foreignHistory.invocation.admitted.1",
        data: { activityID: id, unrelated: true },
      }).run().pipe(Effect.orDie)
      expect(yield* activity.deleteHistory(id)).toBe(false)
      expect(yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, id)).all().pipe(Effect.orDie)).toHaveLength(1)
      expect(yield* db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).all().pipe(Effect.orDie)).toHaveLength(1)
    }).pipe(Effect.provide(graph(file))))),
  )
}, 120_000)

test("mixed OXP and non-OXP history under a missing parent is refused without collateral deletion", async () => {
  await withFile((file) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const begun = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "mixed-orphan-guard", scope: "unknown" },
        hostRunID: "mixed-guard", plane: "augmentation", tool: "read", startedAt: 1,
      })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: begun.activityID, invocationID: begun.invocationID,
        hostRunID: "mixed-guard", plane: "augmentation", tool: "read",
        request: { data: "authoritative" }, turnKind: "attributed", startedAt: 1,
      })
      yield* db.delete(OxpParentActivityTable).where(eq(OxpParentActivityTable.id, begun.activityID))
        .run().pipe(Effect.orDie)
      yield* db.update(EventSequenceTable).set({ seq: 1 })
        .where(eq(EventSequenceTable.aggregate_id, begun.activityID)).run().pipe(Effect.orDie)
      yield* db.insert(EventTable).values({
        id: "evt_foreign_shared_guard" as never, aggregate_id: begun.activityID,
        seq: 1, type: "foreign.domain.value.1", data: { unrelated: true },
      }).run().pipe(Effect.orDie)
      expect(yield* activity.deleteHistory(begun.activityID)).toBe(false)
      const rows = yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, begun.activityID)).all().pipe(Effect.orDie)
      expect(rows).toHaveLength(2)
      expect(rows.some((row) => row.type === "foreign.domain.value.1")).toBe(true)
    }).pipe(Effect.provide(graph(file))))),
  )
}, 120_000)

test("failed orphan cleanup rolls back staged refs, then safe retry reclaims all owned data", async () => {
  await withFile((file) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const begun = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "orphan-ref-rollback", scope: "unknown" },
        hostRunID: "orphan-guard", plane: "augmentation", tool: "read", startedAt: 1,
      })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: begun.activityID, invocationID: begun.invocationID,
        hostRunID: "orphan-guard", plane: "augmentation", tool: "read",
        request: { payload: "R".repeat(330_000) }, turnKind: "attributed", startedAt: 1,
      })
      const meta = () => db.select({
        id: EventPayloadMetaTable.payload_id, refs: EventPayloadMetaTable.refs,
      }).from(EventPayloadMetaTable).all().pipe(Effect.orDie)
      const originalRefs = yield* meta()
      expect(originalRefs.some((row) => row.refs > 0)).toBe(true)
      yield* db.delete(OxpParentActivityTable)
        .where(eq(OxpParentActivityTable.id, begun.activityID)).run().pipe(Effect.orDie)
      yield* db.run(sql.raw(
        "CREATE TRIGGER refuse_orphan_event_deletion BEFORE DELETE ON event " +
        "BEGIN SELECT RAISE(ABORT, 'intentional_orphan_recovery_failure'); END",
      )).pipe(Effect.orDie)
      expect(Exit.isFailure(yield* Effect.exit(activity.deleteHistory(begun.activityID)))).toBe(true)
      expect(yield* meta()).toEqual(originalRefs)
      expect(yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, begun.activityID)).all().pipe(Effect.orDie)).toHaveLength(1)
      yield* db.run(sql.raw("DROP TRIGGER refuse_orphan_event_deletion")).pipe(Effect.orDie)
      expect(yield* activity.deleteHistory(begun.activityID)).toBe(false)
      expect(yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, begun.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
      expect(yield* db.select().from(EventSequenceTable)
        .where(eq(EventSequenceTable.aggregate_id, begun.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
      expect((yield* meta()).every((row) => row.refs === 0)).toBe(true)
      expect(yield* activity.deleteHistory(begun.activityID)).toBe(false)
    }).pipe(Effect.provide(graph(file))))),
  )
}, 120_000)
