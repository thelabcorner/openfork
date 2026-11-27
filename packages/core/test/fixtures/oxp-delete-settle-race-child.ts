/**
 * Competing OXP deletion/settlement process for native WAL race acceptance.
 * Only disposable test paths supplied by the parent are permitted.
 */
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"

const [mode, file, activityID, invocationID] = process.argv.slice(2)
if (!["delete", "settle"].includes(mode || "") || !file || !activityID || !invocationID) {
  throw new Error("invalid OXP delete-settle race child parameters")
}
const graph = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
try {
  const result = await Effect.runPromise(Effect.scoped(
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      if (mode === "delete") {
        return { deleted: yield* activity.deleteHistory(activityID as never) }
      }
      yield* OxpHistoryRecorder.settle(events, {
        activityID: activityID as never, invocationID: invocationID as never,
        status: "success", completedAt: 2, outcome: { value: "late-or-early" },
      })
      return { settled: true }
    }).pipe(Effect.provide(graph)),
  ))
  console.log(JSON.stringify({ status: "committed", result }))
} catch (error) {
  console.log(JSON.stringify({ status: "refused", message: error instanceof Error ? error.message : String(error) }))
  process.exitCode = 17
}
