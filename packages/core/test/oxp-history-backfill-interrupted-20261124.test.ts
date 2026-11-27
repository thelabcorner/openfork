/**
 * P0 interrupted history/backfill identity oracle.
 *
 * First process graph deliberately omits the projector, then closes. Reopening
 * the SAME disposable file-backed WAL DB with the projector must not invent
 * a second durable admission for the same invocation. An explicit typed
 * refusal is acceptable until a bounded pointer-only repair owner exists.
 */
import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { eq, and } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable, EventSequenceTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpHistoryPayloadTable } from "@opencode-ai/core/oxp-activity/sql"
import { backfillLegacyHistory } from "@opencode-ai/core/oxp-activity/backfill"
import { OxpActivity as ActivitySchema } from "@opencode-ai/schema/oxp-activity"

const scratch = resolve(import.meta.dir, "../node_modules/.cache/openfork-performance/oxp-interrupted-backfill")
const graph = (file: string, projector: boolean) => AppNodeBuilder.build(
  LayerNode.group(projector
    ? [Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]
    : [Database.node, EventV2.node, OxpActivity.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
test("projector registration after an exact historic admission must not republish that admission", async () => {
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, "crash-"))
  const filename = join(dir, "history.db")
  try {
    const start = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const invocation = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "interrupted-backfill-case", scope: "unknown" },
        hostRunID: "host-interrupted", plane: "augmentation", tool: "read", startedAt: 1,
      })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: invocation.activityID,
        invocationID: invocation.invocationID,
        hostRunID: "host-interrupted",
        plane: "augmentation",
        tool: "read",
        request: { marker: "authoritative-exact" },
        turnKind: "attributed",
        startedAt: 1,
      })
      const { db } = yield* Database.Service
      const pointers = yield* db.select().from(OxpHistoryPayloadTable).all().pipe(Effect.orDie)
      expect(pointers).toHaveLength(0)
      return invocation
    }).pipe(Effect.provide(graph(filename, false)))))
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const admittedDef = ActivitySchema.HistoryEvent.InvocationAdmitted
      if (!admittedDef.durable) throw new Error("missing durable admission schema")
      const admittedType = EventV2.versionedType(admittedDef.type, admittedDef.durable.version)
      const getEvents = () => db.select().from(EventTable).where(and(
        eq(EventTable.aggregate_id, start.activityID), eq(EventTable.type, admittedType),
      )).all().pipe(Effect.orDie)
      const original = yield* getEvents()
      expect(original).toHaveLength(1)
      const attempt = yield* Effect.exit(backfillLegacyHistory(db, events, { limit: 1 }))
      const after = yield* getEvents()
      expect(after).toHaveLength(1) // must never invent a second durable event
      if (Exit.isSuccess(attempt)) {
        const pointer = yield* db.select().from(OxpHistoryPayloadTable)
          .where(eq(OxpHistoryPayloadTable.invocation_id, start.invocationID)).get().pipe(Effect.orDie)
        expect(pointer?.admitted_seq).toBe(original[0]!.seq)
      }
    }).pipe(Effect.provide(graph(filename, true)))))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
test("existing staged admission with missing pointer is refused without decoding under writer reservation", async () => {
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, "staged-crash-"))
  const filename = join(dir, "history.db")
  try {
    const start = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const invocation = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "staged-identity-unknown", scope: "unknown" },
        hostRunID: "staged-host", plane: "augmentation", tool: "read", startedAt: 1,
      })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: invocation.activityID, invocationID: invocation.invocationID,
        hostRunID: "staged-host", plane: "augmentation", tool: "read",
        request: { payload: "X".repeat(330_000) },
        turnKind: "attributed", startedAt: 1,
      })
      return invocation
    }).pipe(Effect.provide(graph(filename, false)))))
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const definition = ActivitySchema.HistoryEvent.InvocationAdmitted
      if (!definition.durable) throw new Error("definition not durable")
      const eventType = EventV2.versionedType(definition.type, definition.durable.version)
      const candidates = () => db.select().from(EventTable).where(and(
        eq(EventTable.aggregate_id, start.activityID), eq(EventTable.type, eventType),
      )).all().pipe(Effect.orDie)
      expect(yield* candidates()).toHaveLength(1)
      const attempt = yield* Effect.exit(backfillLegacyHistory(db, events, { limit: 1 }))
      expect(Exit.isFailure(attempt)).toBe(true)
      expect(yield* candidates()).toHaveLength(1)
      const pointer = yield* db.select().from(OxpHistoryPayloadTable)
        .where(eq(OxpHistoryPayloadTable.invocation_id, start.invocationID)).get().pipe(Effect.orDie)
      expect(pointer).toBeUndefined()
    }).pipe(Effect.provide(graph(filename, true)))))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
test("unversioned historical admission is not silently duplicated by a versioned backfill", async () => {
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, "unversioned-"))
  const filename = join(dir, "history.db")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const started = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "unversioned-history-existing", scope: "unknown" },
        hostRunID: "host-legacy-type", plane: "augmentation", tool: "read", startedAt: 1,
      })
      yield* db.insert(EventSequenceTable).values({
        aggregate_id: started.activityID, seq: 0,
      }).run().pipe(Effect.orDie)
      yield* db.insert(EventTable).values({
        id: "evt_preversioned_existing_admission" as never,
        aggregate_id: started.activityID,
        seq: 0,
        type: ActivitySchema.HistoryEvent.InvocationAdmitted.type,
        data: { activityID: started.activityID, invocationID: started.invocationID },
      }).run().pipe(Effect.orDie)
      const result = yield* Effect.exit(backfillLegacyHistory(db, events, { limit: 1 }))
      expect(Exit.isFailure(result)).toBe(true)
      const admissionCount = yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, started.activityID)).all().pipe(Effect.orDie)
      expect(admissionCount).toHaveLength(1)
      expect((yield* db.select().from(OxpHistoryPayloadTable).all().pipe(Effect.orDie))).toHaveLength(0)
    }).pipe(Effect.provide(graph(filename, true)))))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
