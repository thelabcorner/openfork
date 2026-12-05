/**
 * RED native acceptance: invocation admitted between deletion manifest scan
 * and SQL writer acquisition. The old pre-delete scan cannot list it.
 * Disposable WAL and disposable gzip filenames only.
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

const scratch=join(process.cwd(),"node_modules",".cache","openfork-performance","oxp-delete-precommit-race")
const graph=(file:string)=>AppNodeBuilder.build(
  LayerNode.group([Database.node,EventV2.node,OxpActivity.node,OxpActivityInspection.node]),
  [[Database.node,Database.layerFromPath(file)]],
)
test("capture created for an invocation admitted after pre-delete scan must also be removed",async()=>{
  mkdirSync(scratch,{recursive:true})
  const folder=mkdtempSync(join(scratch,"race-"))
  const file=join(folder,"race.db")
  const captures=join(folder,"captures")
  mkdirSync(captures,{recursive:true})
  try{
    await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activity=yield* OxpActivity.Service
      const inspection=yield* OxpActivityInspection.Service
      const correlation={scheme:"mcp-session-id" as const,digest:"deletion-scan-race",scope:"unknown" as const}
      const first=yield* activity.begin({
        correlation,hostRunID:"race-host",plane:"augmentation",tool:"read",startedAt:1,
      })
      const firstFile=join(captures,String(first.invocationID)+".request.json.gz")
      writeFileSync(firstFile,"original")
      let secondFile:string|undefined
      const wrapped={
        deleteHistory:(id:typeof first.activityID)=>Effect.gen(function*(){
          const second=yield* activity.begin({
            correlation,hostRunID:"race-host",plane:"augmentation",tool:"read",startedAt:2,
          })
          expect(second.activityID).toBe(first.activityID)
          expect(second.invocationID).not.toBe(first.invocationID)
          secondFile=join(captures,String(second.invocationID)+".request.json.gz")
          writeFileSync(secondFile,"late-before-sql-commit")
          return yield* activity.deleteHistory(id)
        }),
      }
      const result=yield* deleteOxpActivityAndTranscripts({
        activityID:first.activityID,inspection,activity:wrapped,
        deleteCaptured:ids=>OxpToolTranscript.deleteForActivity(captures,ids),
      })
      expect(result.deleted).toBe(true)
      expect(existsSync(firstFile)).toBe(false)
      expect(secondFile).toBeDefined()
      expect(existsSync(secondFile!)).toBe(false)
    }).pipe(Effect.provide(graph(file)))))
  }finally{rmSync(folder,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
},120_000)
