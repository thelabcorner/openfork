/**
 * Disposable external process for the OXP same-WAL migration race.
 * Intentionally emits no real tool effects and never touches installed data.
 */
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { backfillLegacyHistory } from "@opencode-ai/core/oxp-activity/backfill"

const file = process.argv[2]
if (!file) throw new Error("backfill race child requires a test database path")
const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpHistoryProjector.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
try {
  const result = await Effect.runPromise(Effect.scoped(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      return yield* backfillLegacyHistory(db, events, { limit: 1 })
    }).pipe(Effect.provide(layer)),
  ))
  console.log(JSON.stringify({ status: "committed", result }))
} catch (e) {
  const message = e instanceof Error ? e.message : String(e)
  console.log(JSON.stringify({ status: "refused", message }))
  process.exitCode = 17
}
