/**
 * Test-only P0 Core seam proof: actual EventV2 removeWithDomain callback adds
 * a temporary FK-free capture intent under one BEGIN IMMEDIATE transaction.
 * Disposable WAL only. No production migration, SDK, drainer, or live data.
 */
import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { eq, sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable, EventPayloadMetaTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpParentActivityTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"

const scratch=resolve(import.meta.dir,"../node_modules/.cache/openfork-performance/oxp-capture-core-seam")
const graph=(file:string)=>AppNodeBuilder.build(
 LayerNode.group([Database.node,EventV2.node,OxpActivity.node]),
 [[Database.node,Database.layerFromPath(file)]],
)
async function fixture(fn:(file:string)=>Promise<void>){
 mkdirSync(scratch,{recursive:true})
 const dir=mkdtempSync(join(scratch,"run-"))
 try{await fn(join(dir,"proof.db"))}
 finally{rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
}
test("Core EventV2 writer commits late invocation intent with parent/events/refcounts",async()=>{
 await fixture(async file=>{
  await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
   const {db}=yield* Database.Service
   const activity=yield* OxpActivity.Service
   const events=yield* EventV2.Service
   yield* db.run(sql.raw("CREATE TABLE test_capture_manifest (invocation_id TEXT PRIMARY KEY, activity_id TEXT NOT NULL)")).pipe(Effect.orDie)
   const correlation={scheme:"mcp-session-id" as const,digest:"core-seam-intent",scope:"unknown" as const}
   const first=yield* activity.begin({correlation,hostRunID:"seam",plane:"augmentation",tool:"read",startedAt:1})
   const before=yield* db.all(sql.raw("SELECT id FROM oxp_invocation WHERE activity_id='"+first.activityID+"'"))
   expect(before).toHaveLength(1)
   const late=yield* activity.begin({correlation,hostRunID:"seam",plane:"augmentation",tool:"read",startedAt:2})
   expect(late.activityID).toBe(first.activityID)
   for(const item of [first,late]){
    yield* OxpHistoryRecorder.admit(events,{
     activityID:item.activityID,invocationID:item.invocationID,
     hostRunID:"seam",plane:"augmentation",tool:"read",
     request:{body:"X".repeat(330000)},turnKind:"attributed",startedAt:1,
    })
   }
   const deleted=yield* events.removeWithDomain(first.activityID,(writer)=>Effect.gen(function*(){
    const owner=yield* writer.select({id:OxpParentActivityTable.id}).from(OxpParentActivityTable)
     .where(eq(OxpParentActivityTable.id,first.activityID)).get().pipe(Effect.orDie)
    if(!owner)return false
    yield* writer.run(sql.raw("INSERT INTO test_capture_manifest(invocation_id,activity_id) SELECT id,activity_id FROM oxp_invocation WHERE activity_id='"+first.activityID+"'")).pipe(Effect.orDie)
    yield* writer.delete(OxpParentActivityTable).where(eq(OxpParentActivityTable.id,first.activityID))
     .run().pipe(Effect.orDie)
    return true
   }),{purgeCanonicalValues:true})
   expect(deleted).toBe(true)
   const rows=yield* db.all(sql.raw("SELECT invocation_id AS id FROM test_capture_manifest ORDER BY invocation_id"))
   expect(rows.map((x:any)=>x.id).sort()).toEqual([first.invocationID,late.invocationID].sort())
   expect(yield* db.select().from(OxpParentActivityTable)
    .where(eq(OxpParentActivityTable.id,first.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
   expect(yield* db.select().from(OxpInvocationTable)
    .where(eq(OxpInvocationTable.activity_id,first.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
   expect(yield* db.select().from(EventTable)
    .where(eq(EventTable.aggregate_id,first.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
   const meta=yield* db.select({refs:EventPayloadMetaTable.refs})
    .from(EventPayloadMetaTable).all().pipe(Effect.orDie)
   expect(meta.every((x)=>x.refs===0)).toBe(true)
   expect(yield* db.all(sql.raw("PRAGMA foreign_key_check"))).toHaveLength(0)
  }).pipe(Effect.provide(graph(file)))))
 })
},120000)
test("Core EventV2 callback failure rolls back both capture intent and parent deletion",async()=>{
 await fixture(async file=>{
  await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
   const {db}=yield* Database.Service
   const activity=yield* OxpActivity.Service
   const events=yield* EventV2.Service
   yield* db.run(sql.raw("CREATE TABLE test_capture_manifest (invocation_id TEXT PRIMARY KEY, activity_id TEXT NOT NULL)")).pipe(Effect.orDie)
   const created=yield* activity.begin({
    correlation:{scheme:"mcp-session-id",digest:"core-seam-rollback",scope:"unknown"},
    hostRunID:"seam",plane:"augmentation",tool:"read",startedAt:1,
   })
   const attempt=yield* Effect.exit(events.removeWithDomain(created.activityID,(writer)=>Effect.gen(function*(){
    yield* writer.run(sql.raw("INSERT INTO test_capture_manifest(invocation_id,activity_id) SELECT id,activity_id FROM oxp_invocation WHERE activity_id='"+created.activityID+"'")).pipe(Effect.orDie)
    yield* writer.delete(OxpParentActivityTable).where(eq(OxpParentActivityTable.id,created.activityID))
     .run().pipe(Effect.orDie)
    return yield* Effect.die(new Error("test-only abort after removal before commit"))
   })))
   expect(Exit.isFailure(attempt)).toBe(true)
   expect(yield* db.all(sql.raw("SELECT * FROM test_capture_manifest"))).toHaveLength(0)
   expect(yield* db.select().from(OxpParentActivityTable)
    .where(eq(OxpParentActivityTable.id,created.activityID)).all().pipe(Effect.orDie)).toHaveLength(1)
   expect(yield* db.select().from(OxpInvocationTable)
    .where(eq(OxpInvocationTable.id,created.invocationID)).all().pipe(Effect.orDie)).toHaveLength(1)
  }).pipe(Effect.provide(graph(file)))))
 })
},120000)
