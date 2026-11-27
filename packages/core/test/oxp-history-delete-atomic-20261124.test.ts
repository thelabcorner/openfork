/**
 * P0 real-API atomic delete/rollback acceptance. A failure after the domain
 * DELETE cannot strand an orphan event or leak staged payload ownership.
 * Uses an isolated, disposable file-backed WAL database and a local SQLite
 * trigger that forces the EventV2 removal phase to fail. No installed data.
 */
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { eq, sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable, EventPayloadMetaTable, EventValueTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { runPassV2 } from "@opencode-ai/core/database/chunk-sealer"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpParentActivityTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"

const scratch = resolve(import.meta.dir, "../node_modules/.cache/openfork-performance/oxp-atomic-delete")
const graph = (file: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
test("actual deleteHistory rollback preserves parent, invocation, durable event and staged refs", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "fault-"))
  const file = join(folder, "atomic.db")
  try {
    await Effect.runPromise(Effect.scoped(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        const started = yield* activity.begin({
          correlation: { scheme: "mcp-session-id", digest: "forced-delete-failure", scope: "unknown" },
          hostRunID: "delete-fault-host", plane: "augmentation", tool: "read", startedAt: 1,
        })
        yield* OxpHistoryRecorder.admit(events, {
          activityID: started.activityID, invocationID: started.invocationID,
          hostRunID: "delete-fault-host", plane: "augmentation", tool: "read",
          request: { content: "X".repeat(330_000) },
          turnKind: "attributed", startedAt: 1,
        })
        const metaBefore = yield* db.select({
          id: EventPayloadMetaTable.payload_id, refs: EventPayloadMetaTable.refs,
        }).from(EventPayloadMetaTable).all().pipe(Effect.orDie)
        expect(metaBefore.length).toBeGreaterThan(0)
        expect(metaBefore.some((row) => row.refs > 0)).toBe(true)
        const eventsBefore = yield* db.select().from(EventTable)
          .where(eq(EventTable.aggregate_id, started.activityID)).all().pipe(Effect.orDie)
        expect(eventsBefore).toHaveLength(1)
        yield* db.run(sql.raw(
          "CREATE TRIGGER test_refuse_event_deletion BEFORE DELETE ON event " +
          "BEGIN SELECT RAISE(ABORT, 'forced_event_delete_failure'); END",
        )).pipe(Effect.orDie)
        const failure = yield* Effect.exit(activity.deleteHistory(started.activityID))
        expect(Exit.isFailure(failure)).toBe(true)
        const parents = yield* db.select().from(OxpParentActivityTable)
          .where(eq(OxpParentActivityTable.id, started.activityID)).all().pipe(Effect.orDie)
        const invocations = yield* db.select().from(OxpInvocationTable)
          .where(eq(OxpInvocationTable.id, started.invocationID)).all().pipe(Effect.orDie)
        const eventsAfter = yield* db.select().from(EventTable)
          .where(eq(EventTable.aggregate_id, started.activityID)).all().pipe(Effect.orDie)
        const metaAfter = yield* db.select({
          id: EventPayloadMetaTable.payload_id, refs: EventPayloadMetaTable.refs,
        }).from(EventPayloadMetaTable).all().pipe(Effect.orDie)
        expect(parents).toHaveLength(1)
        expect(invocations).toHaveLength(1)
        expect(eventsAfter).toEqual(eventsBefore)
        expect(metaAfter).toEqual(metaBefore)
      }).pipe(Effect.provide(graph(file))),
    ))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
test("successful deletion atomically reclaims only its own durable history and preserves other activities", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "success-"))
  const file = join(folder, "success.db")
  try {
    await Effect.runPromise(Effect.scoped(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        const first = yield* activity.begin({
          correlation: { scheme: "mcp-session-id", digest: "first-to-delete", scope: "unknown" },
          hostRunID: "delete-success-host", plane: "augmentation", tool: "read", startedAt: 1,
        })
        yield* OxpHistoryRecorder.admit(events, {
          activityID: first.activityID, invocationID: first.invocationID,
          hostRunID: "delete-success-host", plane: "augmentation", tool: "read",
          request: { content: "Z".repeat(330_000) }, turnKind: "attributed", startedAt: 1,
        })
        const second = yield* activity.begin({
          correlation: { scheme: "mcp-session-id", digest: "second-to-preserve", scope: "unknown" },
          hostRunID: "delete-success-host", plane: "augmentation", tool: "read", startedAt: 1,
        })
        yield* OxpHistoryRecorder.admit(events, {
          activityID: second.activityID, invocationID: second.invocationID,
          hostRunID: "delete-success-host", plane: "augmentation", tool: "read",
          request: { content: "keep-me" }, turnKind: "attributed", startedAt: 1,
        })
        expect(first.activityID).not.toBe(second.activityID)
        const metaBefore = yield* db.select({
          id: EventPayloadMetaTable.payload_id, refs: EventPayloadMetaTable.refs,
        }).from(EventPayloadMetaTable).all().pipe(Effect.orDie)
        expect(metaBefore.some((m) => m.refs > 0)).toBe(true)
        expect(yield* activity.deleteHistory(first.activityID)).toBe(true)
        expect(yield* activity.deleteHistory(first.activityID)).toBe(false)
        expect(yield* db.select().from(OxpParentActivityTable)
          .where(eq(OxpParentActivityTable.id, first.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
        expect(yield* db.select().from(OxpInvocationTable)
          .where(eq(OxpInvocationTable.id, first.invocationID)).all().pipe(Effect.orDie)).toHaveLength(0)
        expect(yield* db.select().from(EventTable)
          .where(eq(EventTable.aggregate_id, first.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
        expect(yield* db.select().from(OxpParentActivityTable)
          .where(eq(OxpParentActivityTable.id, second.activityID)).all().pipe(Effect.orDie)).toHaveLength(1)
        expect(yield* db.select().from(EventTable)
          .where(eq(EventTable.aggregate_id, second.activityID)).all().pipe(Effect.orDie)).toHaveLength(1)
        const metaAfter = yield* db.select({
          id: EventPayloadMetaTable.payload_id, refs: EventPayloadMetaTable.refs,
        }).from(EventPayloadMetaTable).all().pipe(Effect.orDie)
        expect(metaAfter.every((m) => m.refs === 0)).toBe(true)
      }).pipe(Effect.provide(graph(file))),
    ))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
test("deleting a fully sealed OXP activity removes aggregate-owned canonical event_value bytes", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "canonical-"))
  const file = join(folder, "canonical.db")
  try {
    await Effect.runPromise(Effect.scoped(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        let aggregateID: string | undefined
        for (let i = 0; i < 12; i++) {
          const started = yield* activity.begin({
            correlation: { scheme: "mcp-session-id", digest: "canonical-purge", scope: "unknown" },
            hostRunID: "canonical-host", plane: "augmentation", tool: "read", startedAt: i + 1,
          })
          if (aggregateID !== undefined) expect(String(started.activityID)).toBe(aggregateID)
          aggregateID = started.activityID
          yield* OxpHistoryRecorder.admit(events, {
            activityID: started.activityID, invocationID: started.invocationID,
            hostRunID: "canonical-host", plane: "augmentation", tool: "read",
            request: { content: "Q".repeat(10_000) + i }, turnKind: "attributed", startedAt: i + 1,
          })
        }
        if (!aggregateID) throw new Error("expected aggregate")
        yield* runPassV2(db as never, { maxRowsPerPass: 200, batchSize: 200 }).pipe(Effect.orDie)
        const before = yield* db.select().from(EventValueTable)
          .where(eq(EventValueTable.aggregate_id, aggregateID)).all().pipe(Effect.orDie)
        expect(before.length).toBeGreaterThan(1)
        expect(before.some((row) => row.refs > 0)).toBe(true)
        // Adversarial FK edge: verify that dependent values are unlinked
        // before canonical bases are removed. This tests deletion ordering,
        // not the v5 delta payload encoder itself.
        yield* db.run(sql`INSERT INTO event_value_dependency (aggregate_id, value_id, base_value_id)
          VALUES (${aggregateID}, ${before[1]!.value_id}, ${before[0]!.value_id})`).pipe(Effect.orDie)
        expect(yield* activity.deleteHistory(aggregateID as never)).toBe(true)
        const after = yield* db.select().from(EventValueTable)
          .where(eq(EventValueTable.aggregate_id, aggregateID)).all().pipe(Effect.orDie)
        expect(after).toHaveLength(0)
        const depsAfter = yield* db.all<{ n: number }>(sql`SELECT count(*) AS n FROM event_value_dependency WHERE aggregate_id = ${aggregateID}`).pipe(Effect.orDie)
        expect(depsAfter[0]?.n).toBe(0)
      }).pipe(Effect.provide(graph(file))),
    ))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
test("canonical-value DELETE failure rolls back parent, event, and stored-value rows together", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "value-fault-"))
  const file = join(folder, "value-fault.db")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const first = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "canonical-fault", scope: "unknown" },
        hostRunID: "canonical-fault-host", plane: "augmentation", tool: "read", startedAt: 1,
      })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: first.activityID, invocationID: first.invocationID,
        hostRunID: "canonical-fault-host", plane: "augmentation", tool: "read",
        request: { content: "retain until commit" }, turnKind: "attributed", startedAt: 1,
      })
      const record = {
        aggregate_id: first.activityID,
        value_id: "canonical-fault-value",
        sha256: "fixed-fault-sha",
        raw_len: 2,
        bytes: new Uint8Array([123, 125]),
        refs: 1,
        time_promoted: 1,
      }
      yield* db.insert(EventValueTable).values(record).run().pipe(Effect.orDie)
      yield* db.run(sql.raw(
        "CREATE TRIGGER test_refuse_value_deletion BEFORE DELETE ON event_value " +
        "BEGIN SELECT RAISE(ABORT, 'forced_canonical_value_failure'); END",
      )).pipe(Effect.orDie)
      expect(Exit.isFailure(yield* Effect.exit(activity.deleteHistory(first.activityID)))).toBe(true)
      expect(yield* db.select().from(OxpParentActivityTable)
        .where(eq(OxpParentActivityTable.id, first.activityID)).all().pipe(Effect.orDie)).toHaveLength(1)
      expect(yield* db.select().from(OxpInvocationTable)
        .where(eq(OxpInvocationTable.id, first.invocationID)).all().pipe(Effect.orDie)).toHaveLength(1)
      expect(yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, first.activityID)).all().pipe(Effect.orDie)).toHaveLength(1)
      expect(yield* db.select().from(EventValueTable)
        .where(eq(EventValueTable.aggregate_id, first.activityID)).all().pipe(Effect.orDie)).toHaveLength(1)
    }).pipe(Effect.provide(graph(file)))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
test("bounded history deletion decrements staged ownership across multiple 32-row pages", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "paged-"))
  const file = join(folder, "paged.db")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      let aggregateID: string | undefined
      for (let i = 0; i < 35; i++) {
        const started = yield* activity.begin({
          correlation: { scheme: "mcp-session-id", digest: "paged-staged-delete", scope: "unknown" },
          hostRunID: "paged-delete", plane: "augmentation", tool: "read", startedAt: i + 1,
        })
        if (aggregateID !== undefined) expect(String(started.activityID)).toBe(aggregateID)
        aggregateID = started.activityID
        yield* OxpHistoryRecorder.admit(events, {
          activityID: started.activityID, invocationID: started.invocationID,
          hostRunID: "paged-delete", plane: "augmentation", tool: "read",
          request: { payload: "W".repeat(330_000), marker: i },
          turnKind: "attributed", startedAt: i + 1,
        })
      }
      if (!aggregateID) throw new Error("missing aggregate ID")
      const metasBefore = yield* db.select().from(EventPayloadMetaTable).all().pipe(Effect.orDie)
      expect(metasBefore.length).toBeGreaterThan(32)
      expect(metasBefore.every((meta) => meta.refs > 0)).toBe(true)
      expect(yield* activity.deleteHistory(aggregateID as never)).toBe(true)
      const metasAfter = yield* db.select().from(EventPayloadMetaTable).all().pipe(Effect.orDie)
      expect(metasAfter.every((meta) => meta.refs === 0)).toBe(true)
      expect(yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, aggregateID)).all().pipe(Effect.orDie)).toHaveLength(0)
    }).pipe(Effect.provide(graph(file)))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
