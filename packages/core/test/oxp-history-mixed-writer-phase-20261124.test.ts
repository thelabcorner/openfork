/**
 * Normal recorder and legacy backfill must use the SAME phase event identity
 * on one physical WAL even when no projector has been installed.
 */
import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { and, eq } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { backfillLegacyHistory } from "@opencode-ai/core/oxp-activity/backfill"
import { phaseEventID } from "@opencode-ai/core/oxp-activity/history-event-id"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"

const scratch=resolve(import.meta.dir,"../node_modules/.cache/openfork-performance/oxp-mixed-phase")
const graph=(file:string)=>AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
  [[Database.node,Database.layerFromPath(file)]],
)
for(const firstWriter of ["backfill","recorder"] as const) {
  test("mixed publisher " + firstWriter + " first keeps one globally stable admission",async()=>{
    mkdirSync(scratch,{recursive:true})
    const folder=mkdtempSync(join(scratch,"mixed-"))
    const file=join(folder,"phase.db")
    try{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const activity=yield* OxpActivity.Service
        const {db}=yield* Database.Service
        const events=yield* EventV2.Service
        const invocation=yield* activity.begin({
          correlation:{scheme:"mcp-session-id",digest:"mixed-"+firstWriter,scope:"unknown"},
          hostRunID:"mixed-host",plane:"augmentation",tool:"read",startedAt:1,
        })
        const input={
          activityID:invocation.activityID,invocationID:invocation.invocationID,
          hostRunID:"mixed-host",plane:"augmentation" as const,tool:"read",
          request:{source:"normal"},turnKind:"attributed" as const,startedAt:1,
        }
        if(firstWriter==="backfill") {
          expect(yield* backfillLegacyHistory(db,events,{limit:1})).toEqual({migrated:0,skipped:1})
          yield* OxpHistoryRecorder.admit(events,input)
        }else{
          yield* OxpHistoryRecorder.admit(events,input)
          // A canonical phase with no projector pointer must NOT be treated
          // as successful migration. Only pointer-only repair can resolve it.
          const backfill = yield* Effect.exit(backfillLegacyHistory(db,events,{limit:1}))
          expect(Exit.isFailure(backfill)).toBe(true)
        }
        const def=Contract.HistoryEvent.InvocationAdmitted
        if(!def.durable) throw new Error("missing durable admission definition")
        const type=EventV2.versionedType(def.type,def.durable.version)
        const eventsAfter=yield* db.select().from(EventTable).where(and(
          eq(EventTable.aggregate_id,invocation.activityID),eq(EventTable.type,type),
        )).all().pipe(Effect.orDie)
        expect(eventsAfter).toHaveLength(1)
        expect(eventsAfter[0]!.id).toBe(phaseEventID(invocation.invocationID,"admitted"))
        expect((eventsAfter[0]!.data as any).request).toEqual({source:"normal"})
      }).pipe(Effect.provide(graph(file)))))
    }finally{rmSync(folder,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
  },120_000)
}

test("running SQLite detail cannot seize the pending recorder phase", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "active-detail-"))
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const inv = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "active-detail", scope: "unknown" },
        hostRunID: "host-detail", plane: "augmentation", tool: "read",
        detail: { args: { path: "old.txt" } }, startedAt: 11,
      })
      expect(yield* backfillLegacyHistory(db, events, { limit: 1 })).toEqual({ migrated: 0, skipped: 1 })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: inv.activityID, invocationID: inv.invocationID,
        hostRunID: "host-detail", plane: "augmentation", tool: "read",
        request: { path: "normal.txt" }, turnKind: "attributed", startedAt: 11,
      })
      const rows = yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, inv.activityID)).all().pipe(Effect.orDie)
      expect(rows).toHaveLength(1)
      expect((rows[0]!.data as any).request).toEqual({ path: "normal.txt" })
    }).pipe(Effect.provide(graph(join(folder, "phase.db"))))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)

test("forged canonical admission ID is never accepted as a valid phase", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "forged-phase-"))
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const inv = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "forged-phase", scope: "unknown" },
        hostRunID: "host-forged", plane: "augmentation", tool: "read", startedAt: 21,
      })
      const settled = Contract.HistoryEvent.InvocationSettled
      yield* events.publish(settled, {
        activityID: inv.activityID, invocationID: inv.invocationID,
        status: "success", outcomeProvenance: "summary_only",
        outcomePayloadState: "unavailable", completedAt: 21,
      } as never, { id: phaseEventID(inv.invocationID, "admitted") })
      const outcome = yield* Effect.exit(backfillLegacyHistory(db, events, { limit: 1 }))
      expect(Exit.isFailure(outcome)).toBe(true)
      const rows = yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, inv.activityID)).all().pipe(Effect.orDie)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.id).toBe(phaseEventID(inv.invocationID, "admitted"))
      expect(rows[0]!.type).toBe(EventV2.versionedType(settled.type, settled.durable!.version))
    }).pipe(Effect.provide(graph(join(folder, "phase.db"))))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)

test("terminal admission without a projector pointer is not silently repaired", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "terminal-pointer-"))
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const inv = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "terminal-pointer", scope: "unknown" },
        hostRunID: "host-terminal", plane: "augmentation", tool: "read", startedAt: 31,
      })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: inv.activityID, invocationID: inv.invocationID,
        hostRunID: "host-terminal", plane: "augmentation", tool: "read",
        request: { original: true }, turnKind: "attributed", startedAt: 31,
      })
      yield* activity.settle({ invocationID: inv.invocationID, status: "success", completedAt: 32 })
      const outcome = yield* Effect.exit(backfillLegacyHistory(db, events, { limit: 1 }))
      expect(Exit.isFailure(outcome)).toBe(true)
      const rows = yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, inv.activityID)).all().pipe(Effect.orDie)
      expect(rows).toHaveLength(1)
      expect((rows[0]!.data as any).request).toEqual({ original: true })
    }).pipe(Effect.provide(graph(join(folder, "phase.db"))))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
