import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { reclaimOrphanedEventPayloads } from "@opencode-ai/core/event-payload"

const filename = process.argv[2]
if (!filename) {
  console.error("usage: event-payload-reclaim-child <db>")
  process.exit(64)
}

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node]),
  [[Database.node, Database.layerFromPath(filename)]],
)

Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* Database.Service
      const result = yield* reclaimOrphanedEventPayloads(database.db, { limit: 8 })
      process.stdout.write(JSON.stringify(result) + "\n")
    }),
  ).pipe(Effect.provide(layer)),
).catch((cause) => {
  console.error(cause)
  process.exitCode = 1
})
