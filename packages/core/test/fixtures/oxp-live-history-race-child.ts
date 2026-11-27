/**
 * Disposable child process for real OXP EventV2 history-phase races.
 * No live database or external tool effect.
 */
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"

const [file, operation, activityID, invocationID] = process.argv.slice(2)
if (!file || !operation || !activityID || !invocationID) throw new Error("missing race child args")
const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
try {
  const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const activity = yield* OxpActivity.Service
    const events = yield* EventV2.Service
    if (operation === "delete") return yield* activity.deleteHistory(activityID as never)
    if (operation === "admit") {
      yield* OxpHistoryRecorder.admit(events, {
        activityID: activityID as never, invocationID: invocationID as never,
        hostRunID: "race-host", plane: "augmentation", tool: "read",
        request: { message: "race" }, turnKind: "attributed", startedAt: 1,
      })
      return true
    }
    if (operation === "settle") {
      yield* OxpHistoryRecorder.settle(events, {
        activityID: activityID as never, invocationID: invocationID as never,
        status: "success", outcome: { message: "race-done" }, completedAt: 2,
      })
      return true
    }
    throw new Error("unknown operation " + operation)
  }).pipe(Effect.provide(layer))))
  console.log(JSON.stringify({ status: "ok", result }))
} catch (e) {
  console.log(JSON.stringify({ status: "refused", error: e instanceof Error ? e.message : String(e) }))
  process.exitCode = 17
}
