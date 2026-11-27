/**
 * P0 OXP history partial-pointer adversarial probes.
 * Disposable file-backed SQLite only. No installed data, schema activation,
 * external network, or synthetic "green" fallback against corrupt evidence.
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
import { EventSequenceTable, EventTable } from "@opencode-ai/core/event/sql"
import { phaseEventID } from "@opencode-ai/core/oxp-activity/history-event-id"
import {
  OxpHistoryPayloadTable,
  OxpInvocationTable,
  OxpParentActivityTable,
} from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivity as Activity } from "@opencode-ai/schema/oxp-activity"
import { readHistoryPayload } from "@/server/routes/instance/httpapi/handlers/global"

const scratch = resolve(import.meta.dir, "../../node_modules/.cache/openfork-performance/oxp-partial-canonical")
const graph = (file: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
const isolated = async (work: (file: string) => Promise<void>) => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "phase-"))
  try {
    await work(join(folder, "phase.db"))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}

const pointedAdmission = Effect.gen(function* () {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const activityID = Activity.ActivityID.create()
  const invocationID = Activity.InvocationID.create()
  yield* database.db.insert(OxpParentActivityTable).values({
    id: activityID, first_seen_at: 1, last_seen_at: 1,
  }).run().pipe(Effect.orDie)
  yield* database.db.insert(OxpInvocationTable).values({
    id: invocationID, activity_id: activityID,
    host_run_id: "partial-canonical-host", plane: "augmentation",
    tool: "read", time_started: 1,
  }).run().pipe(Effect.orDie)
  const admitted = yield* events.publish(Activity.HistoryEvent.InvocationAdmitted, {
    activityID, invocationID, hostRunID: "partial-canonical-host",
    plane: "augmentation", tool: "read",
    request: { known: "admission" },
    requestProvenance: "original", requestPayloadState: "inline",
    startedAt: 1, turnKind: "attributed",
  }, { id: phaseEventID(String(invocationID), "admitted") })
  const seq = admitted.durable?.seq
  if (seq === undefined) throw new Error("missing exact durable admission")
  yield* database.db.insert(OxpHistoryPayloadTable).values({
    activity_id: activityID, invocation_id: invocationID,
    admitted_seq: seq,
  }).run().pipe(Effect.orDie)
  return { ...database, events, activityID, invocationID, seq }
})

const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
const insertUnrelatedSettlements = (activityID: string) => Effect.gen(function* () {
  const { db } = yield* Database.Service
  const settled = Activity.HistoryEvent.InvocationSettled
  if (!settled.durable) throw new Error("settlement is not durable")
  const type = EventV2.versionedType(settled.type, settled.durable.version)
  yield* db.insert(EventSequenceTable).values({
    aggregate_id: activityID, seq: 30_000,
  }).onConflictDoUpdate({
    target: EventSequenceTable.aggregate_id, set: { seq: 30_000 },
  }).run().pipe(Effect.orDie)
  yield* db.run(sql.raw(
    "WITH RECURSIVE n(i) AS (" +
    "SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < 4096) " +
    "INSERT INTO event (id, aggregate_id, seq, type, data) " +
    "SELECT printf('evt_unrelated_%05d',i), " + quote(activityID) +
    ", 20001+i, " + quote(type) + ", '{}' FROM n",
  )).pipe(Effect.orDie)
})

test("indexed canonical missing settlement survives 4097 unrelated legacy settlements", async () => {
  await isolated((file) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { activityID, invocationID, events } = yield* pointedAdmission
      const settled = yield* events.publish(Activity.HistoryEvent.InvocationSettled, {
        activityID, invocationID, status: "success",
        outcome: { known: "canonical-settlement" },
        outcomeProvenance: "original", outcomePayloadState: "inline",
        completedAt: 2,
      }, { id: phaseEventID(String(invocationID), "settled") })
      expect(settled.durable?.seq).toBeDefined()
      yield* insertUnrelatedSettlements(String(activityID))
      const result = yield* readHistoryPayload(invocationID)
      expect(result).toEqual({
        request: { known: "admission" },
        outcome: { known: "canonical-settlement" },
      })
      const { db } = yield* Database.Service
      const pointer = yield* db.select().from(OxpHistoryPayloadTable)
        .where(eq(OxpHistoryPayloadTable.invocation_id, invocationID))
        .get().pipe(Effect.orDie)
      expect(pointer?.admitted_seq).toBeDefined()
      expect(pointer?.settled_seq).toBeNull()
    }).pipe(Effect.provide(graph(file))))),
  )
}, 120_000)

test("foreign aggregate cannot spoof a canonical missing phase", async () => {
  await isolated((file) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { activityID, invocationID, events } = yield* pointedAdmission
      const foreign = Activity.ActivityID.create()
      yield* events.publish(Activity.HistoryEvent.InvocationSettled, {
        activityID: foreign, invocationID, status: "success",
        outcome: { poisoned: true },
        outcomeProvenance: "original", outcomePayloadState: "inline",
        completedAt: 2,
      }, { id: phaseEventID(String(invocationID), "settled") })
      const attempt = yield* Effect.exit(readHistoryPayload(invocationID))
      expect(Exit.isFailure(attempt)).toBe(true)
      const { db } = yield* Database.Service
      const pointer = yield* db.select().from(OxpHistoryPayloadTable)
        .where(eq(OxpHistoryPayloadTable.invocation_id, invocationID))
        .get().pipe(Effect.orDie)
      expect(pointer?.activity_id).toBe(activityID)
      expect(pointer?.settled_seq).toBeNull()
    }).pipe(Effect.provide(graph(file))))),
  )
}, 120_000)

test("canonical stable ID with another invocation in its data is rejected", async () => {
  await isolated((file) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { activityID, invocationID, events } = yield* pointedAdmission
      yield* events.publish(Activity.HistoryEvent.InvocationSettled, {
        activityID, invocationID: Activity.InvocationID.create(),
        status: "success", outcome: { poisoned: true },
        outcomeProvenance: "original", outcomePayloadState: "inline",
        completedAt: 2,
      }, { id: phaseEventID(String(invocationID), "settled") })
      expect(Exit.isFailure(yield* Effect.exit(readHistoryPayload(invocationID)))).toBe(true)
      const { db } = yield* Database.Service
      expect((yield* db.select().from(EventTable).all().pipe(Effect.orDie))).toHaveLength(2)
    }).pipe(Effect.provide(graph(file))))),
  )
}, 120_000)

test("wrong durable event type occupying a canonical settlement ID is rejected", async () => {
  await isolated((file) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { activityID, invocationID, events } = yield* pointedAdmission
      yield* events.publish(Activity.HistoryEvent.InvocationAdmitted, {
        activityID, invocationID, hostRunID: "partial-canonical-host",
        plane: "augmentation", tool: "read", request: { poisoned: true },
        requestProvenance: "original", requestPayloadState: "inline",
        startedAt: 1, turnKind: "attributed",
      }, { id: phaseEventID(String(invocationID), "settled") })
      expect(Exit.isFailure(yield* Effect.exit(readHistoryPayload(invocationID)))).toBe(true)
    }).pipe(Effect.provide(graph(file))))),
  )
}, 120_000)
