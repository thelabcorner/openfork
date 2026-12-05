/**
 * Child-process driver for the atomic-boundary order race.
 *
 * This is TEST-ONLY. It publishes one exact jumbo admitted event through the
 * normal EventV2.publish path so a parent can deterministically commit an
 * exact existing jumbo between publishWithAdmission's outside fast-path check
 * and its in-transaction by-ID compare.
 *
 * Usage: bun oxp-atomic-boundary-jumbo-child.ts '{"db":...,"eventID":...,...}'
 */
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"
import { admittedAtomicEvent } from "./oxp-atomic-boundary-reference"

type Input = {
  readonly db: string
  readonly eventID: string
  readonly activityID: string
  readonly invocationID: string
  readonly size: number
}

const raw = process.argv[2]
if (raw === undefined || raw.length === 0) {
  process.stderr.write("missing jumbo child input\n")
  process.exit(2)
}

const input = JSON.parse(raw) as Input

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node]),
  [[Database.node, Database.layerFromPath(input.db)]],
)

try {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        const data = admittedAtomicEvent(
          input.eventID,
          input.activityID,
          input.invocationID,
          "host-ref",
          "augmentation",
          "read",
          "x".repeat(input.size),
        ).data
        yield* events.publish(OxpActivity.HistoryEvent.InvocationAdmitted, data as never, {
          id: input.eventID as never,
        })
      }),
    ).pipe(Effect.provide(layer)),
  )
  process.exit(0)
} catch (cause) {
  process.stderr.write(cause instanceof Error ? cause.stack ?? cause.message : String(cause))
  process.exit(1)
}
