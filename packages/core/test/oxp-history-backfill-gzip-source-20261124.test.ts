/**
 * P0 lossless gzip-source availability gate for backfill.
 * A filename/presence hint is not the canonical transcript bytes.
 * Disposable in-memory DB; no installed filesystem is read.
 */
import { test, expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpActivity as ActivityContract } from "@opencode-ai/schema/oxp-activity"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryPayloadTable } from "@opencode-ai/core/oxp-activity/sql"
import { backfillLegacyHistory } from "@opencode-ai/core/oxp-activity/backfill"

const graph=AppNodeBuilder.build(
  LayerNode.group([Database.node,EventV2.node,OxpActivity.node,OxpHistoryProjector.node]),
  [[Database.node,Database.layerFromPath(":memory:")]],
)
test("gzip presence without readable canonical bytes never publishes a summary mislabeled transcript-v1", async()=>{
  await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
    const activity=yield* OxpActivity.Service
    const events=yield* EventV2.Service
    const {db}=yield* Database.Service
    const started=yield* activity.begin({
      correlation:{scheme:"mcp-session-id",digest:"gzip-source-unavailable",scope:"unknown"},
      hostRunID:"host-gzip",plane:"augmentation",tool:"read",startedAt:1,
    })
    yield* activity.settle({invocationID:started.invocationID,status:"success",completedAt:2})
    const result=yield* backfillLegacyHistory(db,events,{
      hasGzip:(id)=>id===started.invocationID,
    })
    expect(result.migrated).toBe(0)
    expect(result.skipped).toBe(1)
    expect((yield* db.select().from(EventTable).all().pipe(Effect.orDie))).toHaveLength(0)
    expect((yield* db.select().from(OxpHistoryPayloadTable).all().pipe(Effect.orDie))).toHaveLength(0)
  }).pipe(Effect.provide(graph))))
},120_000)
test("gzip presence whose reader returns no bytes never claims lossless migration",async()=>{
  await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
    const activity=yield* OxpActivity.Service
    const events=yield* EventV2.Service
    const {db}=yield* Database.Service
    const started=yield* activity.begin({
      correlation:{scheme:"mcp-session-id",digest:"gzip-source-unreadable",scope:"unknown"},
      hostRunID:"host-gzip",plane:"augmentation",tool:"read",startedAt:1,
    })
    yield* activity.settle({invocationID:started.invocationID,status:"success",completedAt:2})
    const result=yield* backfillLegacyHistory(db,events,{
      hasGzip:(id)=>id===started.invocationID,
      readGzipTranscript:()=>null,
    })
    expect(result.migrated).toBe(0)
    expect(result.skipped).toBe(1)
    expect((yield* db.select().from(EventTable).all().pipe(Effect.orDie))).toHaveLength(0)
  }).pipe(Effect.provide(graph))))
},120_000)
test("partial gzip request never masquerades as the settled outcome",async()=>{
  await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
    const activity=yield* OxpActivity.Service
    const events=yield* EventV2.Service
    const {db}=yield* Database.Service
    const started=yield* activity.begin({
      correlation:{scheme:"mcp-session-id",digest:"gzip-request-only",scope:"unknown"},
      hostRunID:"host-gzip",plane:"augmentation",tool:"read",startedAt:1,
    })
    yield* activity.settle({invocationID:started.invocationID,status:"success",completedAt:2})
    const result=yield* backfillLegacyHistory(db,events,{
      hasGzip:(id)=>id===started.invocationID,
      readGzipTranscript:(id,part)=>id===started.invocationID&&part==="request"
        ? {args:{source:"exact request"}} : null,
    })
    expect(result.migrated).toBe(1)
    const rows=yield* db.select().from(EventTable).all().pipe(Effect.orDie)
    const hydrated=yield* EventV2.rehydrateEvents(db,started.activityID,rows)
    const admittedType=EventV2.versionedType(ActivityContract.HistoryEvent.InvocationAdmitted.type,1)
    const settledType=EventV2.versionedType(ActivityContract.HistoryEvent.InvocationSettled.type,1)
    const request=hydrated.find(row=>row.type===admittedType)?.data
    const outcome=hydrated.find(row=>row.type===settledType)?.data
    expect(request?.request).toEqual({source:"exact request"})
    expect(outcome?.outcome).toBeUndefined()
    expect(outcome?.outcomePayloadState).toBe("unavailable")
  }).pipe(Effect.provide(graph))))
},120_000)
test("partial gzip outcome never masquerades as captured request",async()=>{
  await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
    const activity=yield* OxpActivity.Service
    const events=yield* EventV2.Service
    const {db}=yield* Database.Service
    const started=yield* activity.begin({
      correlation:{scheme:"mcp-session-id",digest:"gzip-outcome-only",scope:"unknown"},
      hostRunID:"host-gzip",plane:"augmentation",tool:"read",startedAt:1,
    })
    yield* activity.settle({invocationID:started.invocationID,status:"success",completedAt:2})
    const result=yield* backfillLegacyHistory(db,events,{
      hasGzip:(id)=>id===started.invocationID,
      readGzipTranscript:(id,part)=>id===started.invocationID&&part==="outcome"
        ? {output:"exact outcome"} : null,
    })
    expect(result.migrated).toBe(1)
    const rows=yield* db.select().from(EventTable).all().pipe(Effect.orDie)
    const hydrated=yield* EventV2.rehydrateEvents(db,started.activityID,rows)
    const admittedType=EventV2.versionedType(ActivityContract.HistoryEvent.InvocationAdmitted.type,1)
    const settledType=EventV2.versionedType(ActivityContract.HistoryEvent.InvocationSettled.type,1)
    const request=hydrated.find(row=>row.type===admittedType)?.data
    const outcome=hydrated.find(row=>row.type===settledType)?.data
    expect(request?.request).toBeUndefined()
    expect(request?.requestPayloadState).toBe("unavailable")
    expect(outcome?.outcome).toEqual({output:"exact outcome"})
  }).pipe(Effect.provide(graph))))
},120_000)
