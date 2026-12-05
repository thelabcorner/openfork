/**
 * RED release gate: cleanup failure after the SQL commit loses invocation IDs
 * on retry. No production state; disposable SQLite/WAL and gzip fixtures.
 * Immutable scorer: capture file exists after attempted retry of failed cleanup.
 */
import { test, expect } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpToolTranscript } from "@/oxp/tool-transcript"
import { deleteOxpActivityAndTranscripts } from "@/server/routes/instance/httpapi/handlers/global"

const scratch=join(process.cwd(),"node_modules",".cache","openfork-performance","oxp-delete-postcommit-retry")
const graph=(file:string)=>AppNodeBuilder.build(
 LayerNode.group([Database.node,EventV2.node,OxpActivity.node,OxpActivityInspection.node]),
 [[Database.node,Database.layerFromPath(file)]],
)
test("retry after postcommit cleanup failure reclaims capture even after invocation rows are gone",async()=>{
 mkdirSync(scratch,{recursive:true})
 const folder=mkdtempSync(join(scratch,"retry-"))
 const file=join(folder,"retry.db")
 const captures=join(folder,"captures")
 mkdirSync(captures,{recursive:true})
 try{
  await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
   const activity=yield* OxpActivity.Service
   const inspection=yield* OxpActivityInspection.Service
   const created=yield* activity.begin({
    correlation:{scheme:"mcp-session-id",digest:"postcommit-retry",scope:"unknown"},
    hostRunID:"retry-host",plane:"augmentation",tool:"read",startedAt:1,
   })
   const target=join(captures,String(created.invocationID)+".request.json.gz")
   writeFileSync(target,"captured-before-delete")
   const first=yield* deleteOxpActivityAndTranscripts({
    activityID:created.activityID,inspection,activity,
    deleteCaptured:async()=>{throw new Error("simulated process crash before unlink")},
   })
   expect(first).toEqual({deleted:true,captureCleanup:"failed"})
   expect(existsSync(target)).toBe(true)
   const second=yield* deleteOxpActivityAndTranscripts({
    activityID:created.activityID,inspection,activity,
    deleteCaptured:ids=>OxpToolTranscript.deleteForActivity(captures,ids),
   })
   expect(second.deleted).toBe(false)
   expect(existsSync(target)).toBe(false)
  }).pipe(Effect.provide(graph(file)))))
 }finally{rmSync(folder,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
},120_000)
