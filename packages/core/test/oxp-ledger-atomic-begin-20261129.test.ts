import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivity as ActivityContract } from "@opencode-ai/schema/oxp-activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpHistoryPayloadTable } from "@opencode-ai/core/oxp-activity/sql"

const layer = () =>
  AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]), [
    [Database.node, Database.layerFromPath(":memory:")],
  ])

describe("Core atomic OXP identity+original history admission", () => {
  test("rejects the legacy host's distinct activity/EventV2 connections BEFORE opening either writer transaction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-atomic-legacy-refuse-"))
    try {
      const fileLayer = AppNodeBuilder.build(
        LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]),
        [[Database.node, Database.layerFromPath(join(dir, "native.db"))]],
      )
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const { db, activityAdmissionDb } = yield* Database.Service
          expect(activityAdmissionDb).toBeDefined()
          expect(yield* activityAdmissionDb!()).not.toBe(db)
          const rejected = yield* Effect.exit(
            activity.beginWithHistory(
              {
                correlation: { scheme: "mcp-session-id", digest: "must-never-admit", scope: "unknown" },
                hostRunID: "legacy-refusal",
                plane: "augmentation",
                tool: "read",
              },
              (handle) =>
                OxpHistoryRecorder.admitDeferred(events, {
                  ...handle,
                  hostRunID: "legacy-refusal",
                  plane: "augmentation",
                  tool: "read",
                  request: { shouldNeverAppear: true },
                  turnKind: "attributed",
                }),
            ),
          )
          expect(rejected._tag).toBe("Failure")
          const check = yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation")
          expect(check?.count).toBe(0)
        }).pipe(Effect.provide(fileLayer), Effect.timeout("15 seconds")),
      )
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 30_000)

  test("unattributed OXP calls do not manufacture a Session and commit exact original history atomically", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        let notified = 0
        const unsubscribe = yield* events.listenType(ActivityContract.HistoryEvent.InvocationAdmitted, () =>
          Effect.sync(() => {
            notified++
          }),
        )
        const input = { hostRunID: "unattributed-owner", plane: "augmentation" as const, tool: "read" }
        const failed = yield* Effect.exit(
          activity.beginUnattributedWithHistory(input, (handle) =>
            Effect.gen(function* () {
              yield* OxpHistoryRecorder.admitDeferred(events, {
                ...handle,
                ...input,
                request: { marker: "failed" },
                turnKind: "unattributed",
              })
              return yield* Effect.fail(new Error("fault-before-COMMIT"))
            }),
          ),
        )
        expect(failed._tag).toBe("Failure")
        expect(notified).toBe(0)
        expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation"))?.count).toBe(0)

        const handle = yield* activity.beginUnattributedWithHistory(input, (result) =>
          OxpHistoryRecorder.admitDeferred(events, {
            ...result,
            ...input,
            request: { marker: "real durable unattributed" },
            turnKind: "unattributed",
          }),
        )
        expect(String(handle.activityID)).toBe("oxpa_unattributed_unattributed-owner")
        expect(notified).toBe(1)
        expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation"))?.count).toBe(1)
        expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event"))?.count).toBe(1)
        yield* unsubscribe
      }).pipe(Effect.provide(layer()), Effect.timeout("15 seconds")),
    )
  }, 20_000)

  test("rolls back every row and emits ZERO phantom events if history callback fails AFTER durable inner savepoint", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        let observed = 0
        let invocationID: string | undefined
        const unsubscribe = yield* events.listenType(ActivityContract.HistoryEvent.InvocationAdmitted, () =>
          Effect.sync(() => {
            observed++
          }),
        )
        const attempt = yield* Effect.exit(
          activity.beginWithHistory(
            {
              correlation: { scheme: "mcp-session-id", digest: "oxp-atomic-failure-case", scope: "unknown" },
              hostRunID: "atomic-begin-suite",
              plane: "augmentation",
              tool: "read",
              detail: { args: { rootID: "approved" } },
            },
            (handle) =>
              Effect.gen(function* () {
                invocationID = handle.invocationID
                yield* OxpHistoryRecorder.admitDeferred(events, {
                  ...handle,
                  hostRunID: "atomic-begin-suite",
                  plane: "augmentation",
                  tool: "read",
                  request: { evidence: "never-committed" },
                  turnKind: "attributed",
                })
                return yield* Effect.fail(new Error("inject-before-activity-COMMIT"))
              }),
          ),
        )
        expect(attempt._tag).toBe("Failure")
        expect(invocationID).toBeString()
        for (const table of [
          "oxp_parent_activity",
          "oxp_invocation",
          "oxp_history_payload",
          "event",
          "event_sequence",
        ]) {
          const count = yield* db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM "${table}"`)
          expect(count?.count).toBe(0)
        }
        expect(observed).toBe(0)
        yield* unsubscribe
      }).pipe(Effect.provide(layer()), Effect.timeout("15 seconds")),
    )
  }, 20_000)

  test("16MiB-compatible original EventV2 staging stays under ONE outer commit and notifies once AFTER commit", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        const history = "source-evidence-🧠".repeat(32000)
        let observed = 0
        let sawDurableID: string | undefined
        const unsubscribe = yield* events.listenType(ActivityContract.HistoryEvent.InvocationAdmitted, (event) =>
          Effect.sync(() => {
            observed++
            sawDurableID = event.id
          }),
        )
        const handle = yield* activity.beginWithHistory(
          {
            correlation: { scheme: "mcp-session-id", digest: "oxp-atomic-success-case", scope: "unknown" },
            hostRunID: "atomic-begin-suite",
            plane: "augmentation",
            tool: "read",
          },
          (result) =>
            OxpHistoryRecorder.admitDeferred(events, {
              ...result,
              hostRunID: "atomic-begin-suite",
              plane: "augmentation",
              tool: "read",
              request: { marker: "exact-original-transcript", body: history },
              turnKind: "attributed",
            }),
        )
        expect(observed).toBe(1)
        expect(sawDurableID).toBeString()
        const parent = yield* db.get<{ count: number }>("SELECT count(*) AS count FROM oxp_parent_activity")
        const invocations = yield* db.get<{ count: number }>("SELECT count(*) AS count FROM oxp_invocation")
        const eventsCount = yield* db.get<{ count: number }>("SELECT count(*) AS count FROM event")
        const pointers = yield* db.select().from(OxpHistoryPayloadTable).all()
        const chunks = yield* db.get<{ count: number }>("SELECT count(*) AS count FROM event_payload_chunk")
        const meta = yield* db.get<{ refs: number }>("SELECT refs FROM event_payload_meta LIMIT 1")
        expect(parent?.count).toBe(1)
        expect(invocations?.count).toBe(1)
        expect(eventsCount?.count).toBe(1)
        expect(pointers).toHaveLength(1)
        expect(pointers[0]!.invocation_id).toBe(handle.invocationID)
        expect(chunks?.count).toBeGreaterThan(0)
        expect(meta?.refs).toBe(1)
        yield* unsubscribe
      }).pipe(Effect.provide(layer()), Effect.timeout("25 seconds")),
    )
  }, 30_000)
})
