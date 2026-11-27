/**
 * Independent P0 partial-pointer scaling counterexample.
 * Disposable WAL file only; never touches installed OpenFork storage.
 *
 * Run from packages/opencode:
 *   bun test node_modules/.cache/openfork-performance/oxp-partial-pointer-cap-oracle.test.ts
 *
 * This originally RED acceptance test must pass once a verified pointer can
 * survive unrelated legacy phase volume; it does not certify an indexed
 * phase-claim migration or recovery of an unknown missing phase.
 */
import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import { sql } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventSequenceTable } from "@opencode-ai/core/event/sql"
import { OxpHistoryPayloadTable, OxpInvocationTable, OxpParentActivityTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivity as Activity } from "@opencode-ai/schema/oxp-activity"
import { readHistoryPayload } from "@/server/routes/instance/httpapi/handlers/global"

const scratch=join(process.cwd(),"node_modules",".cache","openfork-performance","oxp-partial-pointer-cap")
const graph=(path:string)=>AppNodeBuilder.build(LayerNode.group([Database.node,EventV2.node]),[
  [Database.node,Database.layerFromPath(path)],
])
async function withDb<A>(fn:(path:string)=>Promise<A>):Promise<A>{
  mkdirSync(scratch,{recursive:true})
  const dir=mkdtempSync(join(scratch,"run-"))
  try{return await fn(join(dir,"oracle.db"))}
  finally{rmSync(dir,{recursive:true,force:true,maxRetries:6,retryDelay:100})}
}
const quote=(value:string)=>"'" + value.replaceAll("'","''") + "'"

test("acceptance: partial admitted pointer stays readable among 4097 unrelated settlements",async()=>{
  await withDb(async path=>{
    await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activityID=Activity.ActivityID.create()
      const invocationID=Activity.InvocationID.create()
      const database=yield* Database.Service
      const events=yield* EventV2.Service
      const db=database.db
      yield* db.insert(OxpParentActivityTable).values({
        id:activityID,first_seen_at:1,last_seen_at:1,
      }).run().pipe(Effect.orDie)
      yield* db.insert(OxpInvocationTable).values({
        id:invocationID,activity_id:activityID,host_run_id:"independent-oracle",
        plane:"augmentation",tool:"read",time_started:1,
      }).run().pipe(Effect.orDie)
      const admitted=yield* events.publish(Activity.HistoryEvent.InvocationAdmitted,{
        activityID,invocationID,hostRunID:"independent-oracle",
        plane:"augmentation",tool:"read",request:{sentinel:"correct-request"},
        requestProvenance:"original",requestPayloadState:"inline",startedAt:1,
        turnKind:"attributed",
      })
      const admittedSeq=admitted.durable?.seq
      if(admittedSeq===undefined)throw new Error("missing durable admission sequence")
      yield* db.insert(OxpHistoryPayloadTable).values({
        invocation_id:invocationID,activity_id:activityID,admitted_seq:admittedSeq,
      }).run().pipe(Effect.orDie)
      const settledDef=Activity.HistoryEvent.InvocationSettled
      if(!settledDef.durable)throw new Error("missing durable settled definition")
      const settledType=EventV2.versionedType(settledDef.type,settledDef.durable.version)
      yield* db.insert(EventSequenceTable).values({aggregate_id:activityID,seq:20_000})
        .onConflictDoUpdate({target:EventSequenceTable.aggregate_id,set:{seq:20_000}})
        .run().pipe(Effect.orDie)
      const insertSql="WITH RECURSIVE nums(n) AS ("+
        "SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n < 4096) "+
        "INSERT INTO event (id,aggregate_id,seq,type,data) "+
        "SELECT printf('evt_partial_pointer_%05d',n), "+quote(activityID)+
        ", 20001+n, "+quote(settledType)+", '{}' FROM nums"
      yield* db.run(sql.raw(insertSql)).pipe(Effect.orDie)
      const result=yield* Effect.exit(readHistoryPayload(invocationID))
      expect(Exit.isSuccess(result)).toBe(true)
      if(Exit.isSuccess(result)) expect(result.value?.request).toEqual({sentinel:"correct-request"})
      const pointer=yield* db.select().from(OxpHistoryPayloadTable).get().pipe(Effect.orDie)
      expect(pointer?.admitted_seq).toBe(admittedSeq)
      expect(pointer?.settled_seq).toBeNull()
    }).pipe(Effect.provide(graph(path)))))
  })
},120_000)
