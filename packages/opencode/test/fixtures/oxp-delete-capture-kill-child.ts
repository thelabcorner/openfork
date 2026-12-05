/**
 * Disposable child deliberately exits AFTER an actual DB COMMIT but BEFORE
 * any legacy gzip unlink. Never run against installed state.
 */
import { writeFileSync } from "node:fs"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpToolTranscript } from "@/oxp/tool-transcript"
import { deleteOxpActivityAndTranscripts } from "@/server/routes/instance/httpapi/handlers/global"

const [file, captureDir, identityFile] = process.argv.slice(2)
if (!file || !captureDir || !identityFile) throw Error("missing disposable child arguments")
const graph=AppNodeBuilder.build(
 LayerNode.group([Database.node,EventV2.node,OxpActivity.node,OxpActivityInspection.node]),
 [[Database.node,Database.layerFromPath(file)]],
)
await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
 const activity=yield* OxpActivity.Service
 const inspection=yield* OxpActivityInspection.Service
 const started=yield* activity.begin({
  correlation:{scheme:"mcp-session-id",digest:"hard-exit-test-only",scope:"unknown"},
  hostRunID:"kill-test-child",plane:"augmentation",tool:"read",startedAt:1,
 })
 const captured=yield* Effect.promise(()=>OxpToolTranscript.writeTranscript(
  captureDir,started.invocationID,"request",OxpToolTranscript.requestTranscript({literal:"existing-legacy-gzip"}),
 ))
 if(!captured)throw Error("unable to seed legacy gzip")
 // This artifact exists ONLY for test assertion, not as an input to the cleanup
 // API; the production code cannot read it on restart.
 writeFileSync(identityFile,JSON.stringify({
   activityID:started.activityID,invocationID:started.invocationID,
 }),{flag:"wx"})
 yield* deleteOxpActivityAndTranscripts({
  activityID:started.activityID,inspection,activity,
  deleteCaptured:async()=>{process.exit(83)},
 })
 throw Error("child unexpectedly survived postcommit hard exit")
}).pipe(Effect.provide(graph))))
