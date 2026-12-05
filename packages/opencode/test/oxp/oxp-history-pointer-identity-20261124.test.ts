/**
 * Independent projector pointer-order and identity counterexample.
 * Only disposable file-backed WAL databases. This test documents RED behavior;
 * a passing test means the bug was reproduced, not that the projector is fixed.
 * Run from packages/opencode with:
 * bun test ./node_modules/.cache/openfork-performance/oxp-projector-integrity-oracle.test.ts
 */
import {test,expect} from "bun:test"
import {mkdirSync,mkdtempSync,rmSync} from "node:fs"
import {join} from "node:path"
import {Effect,Exit} from "effect"
import {AppNodeBuilder} from "@opencode-ai/core/effect/app-node-builder"
import {LayerNode} from "@opencode-ai/core/effect/layer-node"
import {Database} from "@opencode-ai/core/database/database"
import {EventV2} from "@opencode-ai/core/event"
import {EventTable} from "@opencode-ai/core/event/sql"
import {OxpHistoryProjector} from "@opencode-ai/core/oxp-activity/projector"
import {OxpHistoryPayloadTable,OxpInvocationTable,OxpParentActivityTable} from "@opencode-ai/core/oxp-activity/sql"
import {OxpActivity as Activity} from "@opencode-ai/schema/oxp-activity"
import {eq} from "drizzle-orm"

const base=join(process.cwd(),"node_modules",".cache","openfork-performance","oxp-projector-integrity")
const graph=(filename:string)=>AppNodeBuilder.build(
  LayerNode.group([Database.node,EventV2.node,OxpHistoryProjector.node]),
  [[Database.node,Database.layerFromPath(filename)]]
)
async function harness<A>(label:string,fn:(file:string)=>Promise<A>){
  mkdirSync(base,{recursive:true})
  const dir=mkdtempSync(join(base,label+"-"))
  try{return await fn(join(dir,"data.db"))}
  finally{rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
}
const setup=(activityIDs:readonly string[],invocationID:string)=>Effect.gen(function*(){
  const {db}=yield* Database.Service
  for(const id of activityIDs){
    yield* db.insert(OxpParentActivityTable).values({id:id as never,first_seen_at:1,last_seen_at:1})
      .run().pipe(Effect.orDie)
  }
  yield* db.insert(OxpInvocationTable).values({
    id:invocationID as never,activity_id:activityIDs[0] as never,
    host_run_id:"host-integrity",plane:"augmentation",tool:"read",time_started:1
  }).run().pipe(Effect.orDie)
})
const admit=(activityID:string,invocationID:string)=>({
  activityID:activityID as never,invocationID:invocationID as never,
  hostRunID:"host-integrity",plane:"augmentation" as const,tool:"read",
  request:{sentinel:"admission"},requestProvenance:"original" as const,
  requestPayloadState:"inline" as const,startedAt:1,turnKind:"attributed" as const,
})
const settle=(activityID:string,invocationID:string)=>({
  activityID:activityID as never,invocationID:invocationID as never,
  status:"success" as const,outcome:{sentinel:"settlement"},
  outcomeProvenance:"original" as const,outcomePayloadState:"inline" as const,completedAt:2,
})
const pointer=(id:string)=>Effect.gen(function*(){
  const {readDb}=yield* Database.Service
  return yield* readDb.select().from(OxpHistoryPayloadTable)
    .where(eq(OxpHistoryPayloadTable.invocation_id,id as never)).get().pipe(Effect.orDie)
})
test("acceptance: settled-first then admitted fills both pointers",async()=>{
  await harness("settled-first",async filename=>
    Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activityID="oxpa_order_a",invocationID="oxpi_order"
      yield* setup([activityID],invocationID)
      const events=yield* EventV2.Service
      const settled=yield* events.publish(Activity.HistoryEvent.InvocationSettled,settle(activityID,invocationID))
      const admitted=yield* events.publish(Activity.HistoryEvent.InvocationAdmitted,admit(activityID,invocationID))
      const p=yield* pointer(invocationID)
      expect(p).toBeDefined()
      expect(String(p?.activity_id)).toBe(activityID)
      expect(p?.settled_seq).toBe(settled.durable?.seq)
      expect(p?.admitted_seq).toBe(admitted.durable?.seq)
      expect(admitted.durable?.seq).toBeGreaterThanOrEqual(0)
    }).pipe(Effect.provide(graph(filename)))))
  )
},60_000)
test("acceptance: foreign settlement rolls back without corrupting the pointer",async()=>{
  await harness("foreign-settlement",async filename=>
    Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activityA="oxpa_cross_a",activityB="oxpa_cross_b",invocationID="oxpi_cross"
      yield* setup([activityA,activityB],invocationID)
      const events=yield* EventV2.Service
      const admitted=yield* events.publish(Activity.HistoryEvent.InvocationAdmitted,admit(activityA,invocationID))
      const foreign=yield* Effect.exit(events.publish(Activity.HistoryEvent.InvocationSettled,settle(activityB,invocationID)))
      const p=yield* pointer(invocationID)
      expect(p).toBeDefined()
      expect(String(p?.activity_id)).toBe(activityA)
      expect(p?.admitted_seq).toBe(admitted.durable?.seq)
      expect(p?.settled_seq).toBeNull()
      expect(Exit.isFailure(foreign)).toBe(true)
    }).pipe(Effect.provide(graph(filename)))))
  )
},60_000)
test("acceptance: foreign admission is rejected with no durable event or pointer",async()=>{
  await harness("foreign-admission",async filename=>
    Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activityA="oxpa_foreign_admission_a",activityB="oxpa_foreign_admission_b",invocationID="oxpi_foreign_admission"
      yield* setup([activityA,activityB],invocationID)
      const events=yield* EventV2.Service
      const exit=yield* Effect.exit(events.publish(Activity.HistoryEvent.InvocationAdmitted,admit(activityB,invocationID)))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(yield* pointer(invocationID)).toBeUndefined()
      const {db}=yield* Database.Service
      const foreignEvents=yield* db.select({id:EventTable.id}).from(EventTable)
        .where(eq(EventTable.aggregate_id,activityB)).all().pipe(Effect.orDie)
      expect(foreignEvents).toHaveLength(0)
    }).pipe(Effect.provide(graph(filename)))))
  )
},60_000)

test("acceptance: duplicate admitted event does not replace the canonical request",async()=>{
  await harness("duplicate-admitted",async filename=>
    Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activityID="oxpa_duplicate_admitted",invocationID="oxpi_duplicate_admitted"
      yield* setup([activityID],invocationID)
      const events=yield* EventV2.Service
      const first=yield* events.publish(Activity.HistoryEvent.InvocationAdmitted,admit(activityID,invocationID))
      const exit=yield* Effect.exit(events.publish(Activity.HistoryEvent.InvocationAdmitted,admit(activityID,invocationID)))
      expect(Exit.isFailure(exit)).toBe(true)
      expect((yield* pointer(invocationID))?.admitted_seq).toBe(first.durable?.seq)
      const {db}=yield* Database.Service
      const eventsLeft=yield* db.select({id:EventTable.id}).from(EventTable)
        .where(eq(EventTable.aggregate_id,activityID)).all().pipe(Effect.orDie)
      expect(eventsLeft).toHaveLength(1)
    }).pipe(Effect.provide(graph(filename)))))
  )
},60_000)

test("acceptance: duplicate settlement does not replace an existing outcome",async()=>{
  await harness("duplicate-settled",async filename=>
    Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activityID="oxpa_duplicate_settled",invocationID="oxpi_duplicate_settled"
      yield* setup([activityID],invocationID)
      const events=yield* EventV2.Service
      yield* events.publish(Activity.HistoryEvent.InvocationAdmitted,admit(activityID,invocationID))
      const first=yield* events.publish(Activity.HistoryEvent.InvocationSettled,settle(activityID,invocationID))
      const exit=yield* Effect.exit(events.publish(Activity.HistoryEvent.InvocationSettled,settle(activityID,invocationID)))
      expect(Exit.isFailure(exit)).toBe(true)
      expect((yield* pointer(invocationID))?.settled_seq).toBe(first.durable?.seq)
      const {db}=yield* Database.Service
      const eventsLeft=yield* db.select({id:EventTable.id}).from(EventTable)
        .where(eq(EventTable.aggregate_id,activityID)).all().pipe(Effect.orDie)
      expect(eventsLeft).toHaveLength(2)
    }).pipe(Effect.provide(graph(filename)))))
  )
},60_000)
test("acceptance: migrated provenance is recorded atomically with durable admission",async()=>{
  await harness("migration-provenance",async filename=>
    Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activityID="oxpa_provenance_atomic",invocationID="oxpi_provenance_atomic"
      yield* setup([activityID],invocationID)
      const events=yield* EventV2.Service
      const result=yield* events.publish(Activity.HistoryEvent.InvocationAdmitted,{
        ...admit(activityID,invocationID),
        requestProvenance:"legacy_transcript_v1" as const,
      })
      const p=yield* pointer(invocationID)
      expect(p?.admitted_seq).toBe(result.durable?.seq)
      expect(p?.request_provenance).toBe("legacy_transcript_v1")
      expect(p?.migrated_from).toBe("transcript-v1")
    }).pipe(Effect.provide(graph(filename)))))
  )
},60_000)
