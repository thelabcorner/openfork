import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"

const layer = () =>
  AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]), [
    [Database.node, Database.layerFromPath(":memory:")],
  ])

describe("P4 atomic begin feasibility: existing Core producers", () => {
  test("nested Core begin plus original EventV2 publish rollback must leave no committed identity/event", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        let observerNotified = 0
        const unlisten = yield* events.listenType(OxpActivityContract.HistoryEvent.InvocationAdmitted, () =>
          Effect.sync(() => {
            observerNotified++
          }),
        )
        let invocationID: string | undefined
        const trial = yield* Effect.exit(
          db.transaction(
            () =>
              Effect.gen(function* () {
                const handle = yield* activity.begin({
                  correlation: { scheme: "mcp-session-id", digest: "p4-probe", scope: "unknown" },
                  hostRunID: "atomic-test",
                  plane: "augmentation",
                  tool: "read",
                })
                invocationID = handle.invocationID
                yield* OxpHistoryRecorder.admit(events, {
                  ...handle,
                  hostRunID: "atomic-test",
                  plane: "augmentation",
                  tool: "read",
                  request: { original: "reconstructed", jumbo: "X".repeat(400_000) },
                  turnKind: "attributed",
                })
                // Inject the exact failure BETWEEN a committed-looking inner
                // publication and an outer admission ACK. Any invocation or event
                // left behind would be unsafe to dispatch or replay.
                return yield* Effect.fail(new Error("forced-after-history-before-outer-commit"))
              }),
            { behavior: "immediate" },
          ),
        )
        expect(trial._tag).toBe("Failure")
        const invocation = yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation")
        const event = yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event")
        const pointer = yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_history_payload")
        const payload = yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event_payload_meta")
        expect(invocation?.count).toBe(0)
        expect(event?.count).toBe(0)
        expect(pointer?.count).toBe(0)
        expect(payload?.count).toBe(0)
        expect(invocationID).toBeString()
        // Existing EventV2.publish emits an in-memory notification after its
        // NESTED savepoint, BEFORE the outer transaction is committed. Never
        // enable this naive wrapping as a real atomic OXP admission route.
        // A correct producer must defer all observable notifications until
        // the outermost transaction has an acknowledged durable COMMIT.
        expect(observerNotified).toBeGreaterThan(0)
        yield* unlisten
      }).pipe(Effect.provide(layer()), Effect.timeout("12 seconds")),
    )
  }, 20_000)
})
