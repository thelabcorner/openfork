/**
 * Disposable child for the pre-dispatch phantom oracle.
 *
 * It commits a real OXP activity invocation, prints the exact durable IDs, and
 * exits without settling or attempting history admission. The parent treats
 * this as a crash between the activity commit and mandatory history admission.
 */
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { Global } from "@opencode-ai/core/global"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { RuntimeOwner } from "@opencode-ai/core/runtime-owner"

const [filename, configDir, stateDir] = process.argv.slice(2)
if (!filename || !configDir || !stateDir) {
  console.error("usage: oxp-predispatch-crash-child <db> <config> <state>")
  process.exit(64)
}

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node, RuntimeOwner.node]),
  [
    [Database.node, Database.layerFromPath(filename)],
    [Global.node, Global.layerWith({ config: configDir, state: stateDir })],
  ],
)

const program = Effect.gen(function* () {
  const runtime = yield* RuntimeOwner.Service
  yield* runtime.retain
  const activity = yield* OxpActivity.Service
  const result = yield* activity.begin({
    correlation: {
      scheme: "openai/session",
      digest: "digest:crash-between-commits",
      scope: "conversation",
    },
    hostRunID: runtime.id,
    plane: "augmentation",
    tool: "read",
  })
  process.stdout.write(
    JSON.stringify({
      hostRunID: runtime.id,
      activityID: result.activityID,
      invocationID: result.invocationID,
    }) + "\n",
  )
  // Deliberately do not settle or publish history. Process exit is the crash.
})

Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(layer)))).catch((cause) => {
  console.error(cause)
  process.exitCode = 1
})
