/**
 * Tier-0 OXP delete coordinator acceptance.
 * Pure fake database/capture callbacks: no installed files or runtime.
 */
import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { OxpActivity as Schema } from "@opencode-ai/schema/oxp-activity"
import {
  collectOxpHistoryDeletionBatches,
  deleteOxpActivityAndTranscripts,
} from "@/server/routes/instance/httpapi/handlers/global"
import type { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import type { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"

const activityID=Schema.ActivityID.make("oxpa_deletion_coordinator")

function fakePage(ids: string[], more: boolean, before?: { startedAt: number, id: string }) {
  return {
    items: ids.map((id) => ({ id, time_started: 1 })),
    links: [],
    more,
    ...(before ? {before} : {}),
  }
}
function source(pages: ReturnType<typeof fakePage>[]) {
  const queries: unknown[]=[]
  let next=0
  const inspection={
    invocations: (input: unknown)=>Effect.sync(()=>{
      queries.push(input)
      if(next>=pages.length) throw new Error("unexpected page query")
      return pages[next++]!
    }),
  } as unknown as Pick<OxpActivityInspection.Interface,"invocations">
  return {inspection,queries}
}
function actor(callback:()=>boolean|never) {
  return {deleteHistory: (_id:unknown)=>Effect.sync(callback)} as unknown as Pick<OxpActivity.Interface,"deleteHistory">
}
test("enumerates 201 invocations before invoking SQL delete, cleans in page order",async()=>{
  const first=Array.from({length:200},(_,i)=>"oxpi_del_"+String(i).padStart(5,"0"))
  const last=["oxpi_del_00200"]
  const {inspection,queries}=source([
    fakePage(first,true,{startedAt:1,id:first[199]!}),
    fakePage(last,false),
  ])
  const effects:string[]=[]
  const result=await Effect.runPromise(deleteOxpActivityAndTranscripts({
    activityID,inspection,
    activity:actor(()=>{effects.push("db");return true}),
    deleteCaptured:async ids=>{effects.push("files-"+ids.length)},
  }))
  expect(result).toEqual({deleted:true,captureCleanup:"complete"})
  expect(effects).toEqual(["db","files-200","files-1"])
  expect(queries).toHaveLength(2)
  expect((queries[1] as any).before).toEqual({startedAt:1,id:first[199]})
})
test("SQL delete failure leaves all source transcript bytes untouched",async()=>{
  const {inspection}=source([fakePage(["oxpi_001"],false)])
  let touched=false
  const result=await Effect.runPromise(Effect.exit(deleteOxpActivityAndTranscripts({
    activityID,inspection,
    activity:actor(()=>{throw new Error("forced SQL rollback")}),
    deleteCaptured:async()=>{touched=true},
  })))
  expect(Exit.isFailure(result)).toBe(true)
  expect(touched).toBe(false)
})
test("missing parent never triggers unrelated transcript deletion",async()=>{
  const {inspection}=source([fakePage(["oxpi_001"],false)])
  let touched=false
  const result=await Effect.runPromise(deleteOxpActivityAndTranscripts({
    activityID,inspection,
    activity:actor(()=>false),
    deleteCaptured:async()=>{touched=true},
  }))
  expect(result).toEqual({deleted:false})
  expect(touched).toBe(false)
})
test("postcommit cleanup failure is returned as explicit failed, not a false SQL rollback",async()=>{
  const first=Array.from({length:200},(_,i)=>"oxpi_fail_"+String(i).padStart(5,"0"))
  const {inspection}=source([
    fakePage(first,true,{startedAt:1,id:first[199]!}),
    fakePage(["oxpi_fail_00200"],false),
  ])
  const events:string[]=[]
  const result=await Effect.runPromise(deleteOxpActivityAndTranscripts({
    activityID,inspection,
    activity:actor(()=>{events.push("db");return true}),
    deleteCaptured:async ids=>{
      events.push("files-"+ids.length)
      if(ids.length===200)throw new Error("forced IO error")
    },
  }))
  expect(result).toEqual({deleted:true,captureCleanup:"failed"})
  expect(events).toEqual(["db","files-200","files-1"])
})
test("malformed pagination cannot make a partially collected manifest destructive",async()=>{
  const {inspection}=source([fakePage(["oxpi_001"],true)])
  let deleted=false
  const result=await Effect.runPromise(Effect.exit(deleteOxpActivityAndTranscripts({
    activityID,inspection,
    activity:actor(()=>{deleted=true;return true}),
    deleteCaptured:async()=>{},
  })))
  expect(Exit.isFailure(result)).toBe(true)
  expect(deleted).toBe(false)
})
test("bounded collector refuses an activity exceeding 10000 invocations before delete",async()=>{
  const pages=Array.from({length:51},(_,page)=>{
    const ids=Array.from({length:200},(_,index)=>"oxpi_large_"+String(page*200+index).padStart(6,"0"))
    return fakePage(ids,true,{startedAt:1,id:ids[199]!})
  })
  const {inspection}=source(pages)
  let deleted=false
  const result=await Effect.runPromise(Effect.exit(deleteOxpActivityAndTranscripts({
    activityID,inspection,
    activity:actor(()=>{deleted=true;return true}),
    deleteCaptured:async()=>{},
  })))
  expect(Exit.isFailure(result)).toBe(true)
  expect(deleted).toBe(false)
})
