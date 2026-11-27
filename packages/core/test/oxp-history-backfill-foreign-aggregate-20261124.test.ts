/**
 * RED release-gate oracle: a pre-projector foreign-aggregate admission
 * can carry the same invocationID as a valid invocation in another activity.
 * A same-activity pre-publish scan cannot enforce GLOBAL phase identity.
 * Do not touch a live DB; both process graphs use one disposable WAL file.
 */
import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { eq } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { admittedData } from "@opencode-ai/core/oxp-activity/history-envelope"
import { OxpParentActivityTable } from "@opencode-ai/core/oxp-activity/sql"
import { backfillLegacyHistory } from "@opencode-ai/core/oxp-activity/backfill"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"

const scratch=resolve(import.meta.dir,"../node_modules/.cache/openfork-performance/oxp-foreign-history")
const graph=(file:string,withProjector:boolean)=>AppNodeBuilder.build(
  LayerNode.group(withProjector
    ? [Database.node,EventV2.node,OxpActivity.node,OxpHistoryProjector.node]
    : [Database.node,EventV2.node,OxpActivity.node]),
  [[Database.node,Database.layerFromPath(file)]],
)
test("foreign aggregate pre-projector event must not allow a second global invocation-phase event",async()=>{
  mkdirSync(scratch,{recursive:true})
  const folder=mkdtempSync(join(scratch,"foreign-"))
  const file=join(folder,"foreign.db")
  try{
    const started=await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const {db}=yield* Database.Service
      const activity=yield* OxpActivity.Service
      const events=yield* EventV2.Service
      const invocation=yield* activity.begin({
        correlation:{scheme:"mcp-session-id",digest:"foreign-cross-aggregate",scope:"unknown"},
        hostRunID:"foreign-host",plane:"augmentation",tool:"read",startedAt:1,
      })
      const foreign="oxpa_cross_aggregate_b" as never
      yield* db.insert(OxpParentActivityTable).values({
        id:foreign,first_seen_at:1,last_seen_at:1,
      }).run().pipe(Effect.orDie)
      // Legacy, pre-owner history can exist under the wrong aggregate.
      // Intentionally bypass the now-fenced live recorder to seed that history.
      yield* events.publish(Contract.HistoryEvent.InvocationAdmitted, admittedData({
        activityID:foreign,invocationID:invocation.invocationID,
        hostRunID:"foreign-host",plane:"augmentation",tool:"read",
        request:{source:"foreign"},turnKind:"attributed",startedAt:1,
      }, 1) as never)
      // A terminal legacy row exercises the true BEGIN IMMEDIATE publication
      // guard, not merely the fast path that skips pending running invocations.
      yield* activity.settle({ invocationID: invocation.invocationID, status: "success", completedAt: 2 })
      return invocation
    }).pipe(Effect.provide(graph(file,false)))))
    await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const {db}=yield* Database.Service
      const events=yield* EventV2.Service
      const def=Contract.HistoryEvent.InvocationAdmitted
      if(!def.durable)throw new Error("admission not durable")
      const type=EventV2.versionedType(def.type,def.durable.version)
      const candidates=()=>db.select().from(EventTable)
        .where(eq(EventTable.type,type)).all().pipe(Effect.orDie)
      expect(yield* candidates()).toHaveLength(1)
      const attempt=yield* Effect.exit(backfillLegacyHistory(db,events,{limit:1}))
      const after=yield* candidates()
      expect(after).toHaveLength(1)
      expect(Exit.isFailure(attempt)).toBe(true)
      expect(after[0]?.aggregate_id).not.toBe(started.activityID)
    }).pipe(Effect.provide(graph(file,true)))))
  }finally{
    rmSync(folder,{recursive:true,force:true,maxRetries:8,retryDelay:100})
  }
},120_000)
