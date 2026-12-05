/**
 * P0 filesystem capture delete TOCTOU oracle.
 *
 * A new invocation may be committed after read-only pagination and before
 * deleteHistory acquires the SQLite writer. The new row cascades at deletion,
 * but is missing from the precommit list of gzip filenames to unlink.
 * All files/DB are disposable fixture paths; no installed history is touched.
 */
import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpToolTranscript } from "@/oxp/tool-transcript"
import { deleteOxpActivityAndTranscripts } from "@/server/routes/instance/httpapi/handlers/global"

const scratch=resolve(import.meta.dir,"../../node_modules/.cache/openfork-performance/oxp-delete-capture-race")
const graph=(file:string)=>AppNodeBuilder.build(
  LayerNode.group([Database.node,EventV2.node,OxpActivity.node,OxpActivityInspection.node]),
  [[Database.node,Database.layerFromPath(file)]],
)
test("a concurrent invocation committed between capture listing and domain deletion must not strand a gzip file",async()=>{
  mkdirSync(scratch,{recursive:true})
  const folder=mkdtempSync(join(scratch,"late-"))
  const file=join(folder,"history.db")
  const captureDir=join(folder,"captures")
  try{
    await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activity=yield* OxpActivity.Service
      const inspection=yield* OxpActivityInspection.Service
      const correlation={scheme:"mcp-session-id" as const,digest:"delete-capture-race",scope:"unknown" as const}
      const first=yield* activity.begin({
        correlation,hostRunID:"capture-race",plane:"augmentation",tool:"read",startedAt:1,
      })
      expect(yield* Effect.promise(()=>OxpToolTranscript.writeTranscript(
        captureDir,first.invocationID,"request",OxpToolTranscript.requestTranscript({value:"first"}),
      ))).toBe(true)
      let lateID:string|undefined
      const activityWithInterleave={
        deleteHistory:(id:typeof first.activityID)=>Effect.gen(function*(){
          const late=yield* activity.begin({
            correlation,hostRunID:"capture-race",plane:"augmentation",tool:"read",startedAt:2,
          })
          expect(late.activityID).toBe(first.activityID)
          lateID=late.invocationID
          expect(yield* Effect.promise(()=>OxpToolTranscript.writeTranscript(
            captureDir,late.invocationID,"request",OxpToolTranscript.requestTranscript({value:"late"}),
          ))).toBe(true)
          return yield* activity.deleteHistory(id)
        }),
      }
      const result=yield* deleteOxpActivityAndTranscripts({
        activityID:first.activityID,inspection,
        activity:activityWithInterleave,
        deleteCaptured:ids=>OxpToolTranscript.deleteForActivity(captureDir,ids),
      })
      expect(result.deleted).toBe(true)
      expect(yield* Effect.promise(()=>OxpToolTranscript.readTranscript(captureDir,first.invocationID,"request"))).toBeUndefined()
      expect(lateID).toBeDefined()
      // RED: the SQL transaction deleted the late invocation but its capture
      // file survived because the filename was absent from the earlier page.
      expect(yield* Effect.promise(()=>OxpToolTranscript.readTranscript(captureDir,lateID!,"request"))).toBeUndefined()
    }).pipe(Effect.provide(graph(file)))))
  }finally{rmSync(folder,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
},120_000)
test("postcommit gzip cleanup failure remains retryable after parent rows are gone", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "crash-after-commit-"))
  const file = join(folder, "history.db")
  const captureDir = join(folder, "captures")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const started = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "postcommit-file-failure", scope: "unknown" },
        hostRunID: "crash-retry", plane: "augmentation", tool: "read", startedAt: 1,
      })
      expect(yield* Effect.promise(() => OxpToolTranscript.writeTranscript(
        captureDir, started.invocationID, "request", OxpToolTranscript.requestTranscript({ value: "should reclaim" }),
      ))).toBe(true)
      const first = yield* deleteOxpActivityAndTranscripts({
        activityID: started.activityID, inspection, activity,
        deleteCaptured: async () => { throw new Error("injected after-commit IO failure") },
      })
      expect(first).toEqual({ deleted: true, captureCleanup: "failed" })
      expect(yield* Effect.promise(() =>
        OxpToolTranscript.readTranscript(captureDir, started.invocationID, "request"),
      )).toBeDefined()
      // With no durable deletion intent/manifest, the retry has no invocation
      // IDs left to enumerate. A 'deleted:false' return is not a recovery.
      const retry = yield* deleteOxpActivityAndTranscripts({
        activityID: started.activityID, inspection, activity,
        deleteCaptured: ids => OxpToolTranscript.deleteForActivity(captureDir, ids),
      })
      expect(retry).toEqual({ deleted: false })
      expect(yield* Effect.promise(() =>
        OxpToolTranscript.readTranscript(captureDir, started.invocationID, "request"),
      )).toBeUndefined()
    }).pipe(Effect.provide(graph(file)))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
