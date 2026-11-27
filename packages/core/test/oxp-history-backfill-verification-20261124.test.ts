/**
 * P0 verification acceptance: a settlement alone never proves that a durable
 * invocation was admitted. Disposable in-memory SQLite; no installed data.
 */
import { expect, test } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpHistoryPayloadTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { backfillLegacyHistory, verifyBackfill } from "@opencode-ai/core/oxp-activity/backfill"
import { OxpActivity as ActivityContract } from "@opencode-ai/schema/oxp-activity"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]),
  [[Database.node, Database.layerFromPath(":memory:")]],
)
test("verifyBackfill rejects a missing admitted event even when settlement and pointer remain",async()=>{
  await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
    const activity = yield* OxpActivity.Service
    const {db} = yield* Database.Service
    const events = yield* EventV2.Service
    const started=yield* activity.begin({
      correlation:{scheme:"mcp-session-id",digest:"verify-admitted-phase-only",scope:"unknown"},
      hostRunID:"verify-host",plane:"augmentation",tool:"read",startedAt:1,
    })
    yield* activity.settle({invocationID:started.invocationID,status:"success",completedAt:2})
    const done=yield* backfillLegacyHistory(db,events,{})
    expect(done.migrated).toBe(1)
    expect((yield* verifyBackfill(db)).missing).toBe(0)

    const admittedDef=ActivityContract.HistoryEvent.InvocationAdmitted
    if(!admittedDef.durable)throw new Error("not a durable event")
    const admittedType=EventV2.versionedType(admittedDef.type,admittedDef.durable.version)
    yield* db.delete(EventTable).where(and(
      eq(EventTable.aggregate_id,started.activityID),eq(EventTable.type,admittedType),
    )).run().pipe(Effect.orDie)
    const after=yield* verifyBackfill(db)
    expect(after.missing).toBeGreaterThan(0)
  }).pipe(Effect.provide(layer))))
},120_000)
test("verifyBackfill rejects a settled sequence masquerading as an admitted sequence", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const activity = yield* OxpActivity.Service
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service
    const started = yield* activity.begin({
      correlation: { scheme: "mcp-session-id", digest: "verify-phase-mismatch", scope: "unknown" },
      hostRunID: "verify-host", plane: "augmentation", tool: "read", startedAt: 1,
    })
    yield* activity.settle({ invocationID: started.invocationID, status: "success", completedAt: 2 })
    yield* backfillLegacyHistory(db, events, {})
    expect((yield* verifyBackfill(db)).missing).toBe(0)
    const pointer = yield* db.select().from(OxpHistoryPayloadTable)
      .where(eq(OxpHistoryPayloadTable.invocation_id, started.invocationID)).get().pipe(Effect.orDie)
    expect(pointer?.settled_seq).not.toBeNull()
    yield* db.update(OxpHistoryPayloadTable).set({ admitted_seq: pointer!.settled_seq })
      .where(eq(OxpHistoryPayloadTable.invocation_id, started.invocationID)).run().pipe(Effect.orDie)
    expect((yield* verifyBackfill(db)).missing).toBeGreaterThan(0)
  }).pipe(Effect.provide(layer))))
}, 120_000)

test("verifyBackfill rejects a pointer to a different invocation in the same activity", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const activity = yield* OxpActivity.Service
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service
    const correlation = { scheme: "mcp-session-id", digest: "verify-same-aggregate", scope: "unknown" as const }
    const first = yield* activity.begin({
      correlation, hostRunID: "verify-host", plane: "augmentation", tool: "read", startedAt: 1,
    })
    const second = yield* activity.begin({
      correlation, hostRunID: "verify-host", plane: "augmentation", tool: "read", startedAt: 2,
    })
    expect(first.activityID).toBe(second.activityID)
    yield* activity.settle({ invocationID: first.invocationID, status: "success", completedAt: 3 })
    yield* activity.settle({ invocationID: second.invocationID, status: "success", completedAt: 4 })
    yield* backfillLegacyHistory(db, events, {})
    expect((yield* verifyBackfill(db)).missing).toBe(0)
    const original = yield* db.select().from(OxpHistoryPayloadTable)
      .where(eq(OxpHistoryPayloadTable.invocation_id, second.invocationID)).get().pipe(Effect.orDie)
    expect(original?.admitted_seq).not.toBeNull()
    yield* db.update(OxpHistoryPayloadTable).set({ admitted_seq: original!.admitted_seq })
      .where(eq(OxpHistoryPayloadTable.invocation_id, first.invocationID)).run().pipe(Effect.orDie)
    expect((yield* verifyBackfill(db)).missing).toBeGreaterThan(0)
  }).pipe(Effect.provide(layer))))
}, 120_000)

test("verifyBackfill rejects terminal history with missing settlement event", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const activity = yield* OxpActivity.Service
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service
    const started = yield* activity.begin({
      correlation: { scheme: "mcp-session-id", digest: "verify-settlement-missing", scope: "unknown" },
      hostRunID: "verify-host", plane: "augmentation", tool: "read", startedAt: 1,
    })
    yield* activity.settle({ invocationID: started.invocationID, status: "success", completedAt: 2 })
    yield* backfillLegacyHistory(db, events, {})
    expect((yield* verifyBackfill(db)).missing).toBe(0)
    const definition = ActivityContract.HistoryEvent.InvocationSettled
    if (!definition.durable) throw new Error("settlement is not durable")
    const settledType = EventV2.versionedType(definition.type, definition.durable.version)
    yield* db.delete(EventTable).where(and(
      eq(EventTable.aggregate_id, started.activityID), eq(EventTable.type, settledType),
    )).run().pipe(Effect.orDie)
    expect((yield* verifyBackfill(db)).missing).toBeGreaterThan(0)
  }).pipe(Effect.provide(layer))))
}, 120_000)
test("verifyBackfill rehydrates staged 300KiB request and outcome before validating identity", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const activity = yield* OxpActivity.Service
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service
    const started = yield* activity.begin({
      correlation: { scheme: "mcp-session-id", digest: "verify-large-staged-identity", scope: "unknown" },
      hostRunID: "verify-host", plane: "augmentation", tool: "read", startedAt: 1,
    })
    yield* activity.settle({ invocationID: started.invocationID, status: "success", completedAt: 2 })
    const payload = "X".repeat(330_000)
    const migrated = yield* backfillLegacyHistory(db, events, {
      readGzipTranscript: (id, part) => {
        if (id !== started.invocationID) return null
        return part === "request"
          ? { args: { payload } }
          : { output: payload, capture: { truncated: false, redacted: false } }
      },
    })
    expect(migrated.migrated).toBe(1)
    const result = yield* verifyBackfill(db)
    expect(result).toEqual({ total: 1, missing: 0 })
  }).pipe(Effect.provide(layer))))
}, 120_000)
