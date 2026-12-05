/** Independent Bun process exercising canonical OXP phase ID in EventV2.publish. */
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"

const [file, activityID, invocationID] = process.argv.slice(2)
if (!file || !activityID || !invocationID) throw new Error("expected OXP race fixture arguments")
const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
try {
  await Effect.runPromise(Effect.scoped(
    Effect.gen(function* () {
      const events = yield* EventV2.Service
      yield* OxpHistoryRecorder.admit(events, {
        activityID: activityID as never, invocationID: invocationID as never,
        hostRunID: "same-phase-race", plane: "augmentation",
        tool: "read", request: { exact: "same logical phase" },
        turnKind: "attributed", startedAt: 1,
      })
    }).pipe(Effect.provide(layer)),
  ))
  console.log("COMMITTED")
} catch (error) {
  console.log("REFUSED", error instanceof Error ? error.message : String(error))
  process.exitCode = 17
}
