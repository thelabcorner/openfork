/**
 * Independent process-kill-like OXP deletion recovery acceptance.
 * Distinct from injected rejected Promise: child performs real SQLite COMMIT
 * then calls process.exit(83) before unlinking any valid preexisting gzip.
 * The server is reconstructed in a second OS process.
 * No installed DB, service, or capture directory is used.
 */
import { test,expect } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join,resolve } from "node:path"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpInvocationTable,OxpParentActivityTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpToolTranscript } from "@/oxp/tool-transcript"
import { deleteOxpActivityAndTranscripts } from "@/server/routes/instance/httpapi/handlers/global"

const scratch=resolve(import.meta.dir,"../../node_modules/.cache/openfork-performance/oxp-capture-hard-exit")
const childScript=resolve(import.meta.dir,"../fixtures/oxp-delete-capture-kill-child.ts")
const graph=(file:string)=>AppNodeBuilder.build(
 LayerNode.group([Database.node,EventV2.node,OxpActivity.node,OxpActivityInspection.node]),
 [[Database.node,Database.layerFromPath(file)]],
)
test("after hard child exit following SQL COMMIT a restarted server can finish legacy gzip cleanup",async()=>{
 mkdirSync(scratch,{recursive:true})
 const folder=mkdtempSync(join(scratch,"hard-exit-"))
 const file=join(folder,"parent.db")
 const captureDir=join(folder,"captures")
 const identityFile=join(folder,"test-observation-only.json")
 try{
  const proc=Bun.spawn([process.execPath,childScript,file,captureDir,identityFile],{
   cwd:resolve(import.meta.dir,"../.."),stdout:"ignore",stderr:"ignore",
  })
  const exit=await proc.exited
  expect(exit).toBe(83)
  expect(existsSync(identityFile)).toBe(true)
  const ids=JSON.parse(readFileSync(identityFile,"utf8")) as {
   activityID:string,invocationID:string,
  }
  expect(yieldedString(ids.activityID)).toBe(true)
  expect(yieldedString(ids.invocationID)).toBe(true)
  const before=await OxpToolTranscript.readTranscript(captureDir,ids.invocationID,"request")
  expect(before?.projection).toBe("captured-request/v1")
  await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
   const {db}=yield* Database.Service
   const activity=yield* OxpActivity.Service
   const inspection=yield* OxpActivityInspection.Service
   const parents=yield* db.select().from(OxpParentActivityTable)
    .where(eq(OxpParentActivityTable.id,ids.activityID as never)).all().pipe(Effect.orDie)
   const invocations=yield* db.select().from(OxpInvocationTable)
    .where(eq(OxpInvocationTable.id,ids.invocationID as never)).all().pipe(Effect.orDie)
   expect(parents).toHaveLength(0)
   expect(invocations).toHaveLength(0)
   const retry=yield* deleteOxpActivityAndTranscripts({
    activityID:ids.activityID as never,inspection,activity,
    deleteCaptured:values=>OxpToolTranscript.deleteForActivity(captureDir,values),
   })
   expect(retry.deleted).toBe(false)
  }).pipe(Effect.provide(graph(file)))))
  // Immutable primary outcome; a passing test requires durable recovery.
  expect(await OxpToolTranscript.readTranscript(captureDir,ids.invocationID,"request")).toBeUndefined()
 }finally{rmSync(folder,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
},120_000)
function yieldedString(value:unknown){return typeof value==="string"&&value.length>8}
