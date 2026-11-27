import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable, EventSequenceTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryPayloadTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"

describe("OxpPermanentHistorySmoke (plan I.3)", () => {
  test("dispatch -> restart (file-backed) -> archive/unarchive -> explicit delete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-history-smoke-"))
    const dbPath = join(dir, "smoke.db")
    const makeLayer = () =>
      AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          EventV2.node,
          OxpActivity.node,
          OxpActivityInspection.node,
          OxpHistoryProjector.node,
        ]),
        [[Database.node, Database.layerFromPath(dbPath)]],
      )

    try {
      // -- Phase 1: dispatch via one OXP call boundary (no live sidecar) --
      const admitted = await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const started = yield* activity.begin({
            correlation: { scheme: "mcp-session-id", digest: "smoke-parent", scope: "unknown" as const },
            hostRunID: "host-smoke",
            plane: "augmentation",
            tool: "read",
            detail: { args: { path: "src/smoke.ts", offset: 3 } },
            startedAt: 1700000000000,
          })
          yield* OxpHistoryRecorder.admit(events, {
            activityID: started.activityID,
            invocationID: started.invocationID,
            hostRunID: "host-smoke",
            plane: "augmentation",
            tool: "read",
            request: { path: "src/smoke.ts", offset: 3, nested: { flags: ["a", "b"] } },
            turnKind: "attributed",
            startedAt: 1700000000000,
          })
          yield* OxpHistoryRecorder.settle(events, {
            activityID: started.activityID,
            invocationID: started.invocationID,
            status: "success",
            outcome: { output: "smoke outcome text\nline2", metadata: { exitCode: 0 } },
            completedAt: 1700000000100,
          })
          yield* activity.settle({
            invocationID: started.invocationID,
            status: "success",
            detail: { output: "smoke outcome text\nline2", metadata: { exitCode: 0 } },
            completedAt: 1700000000100,
          })
          return started
        }).pipe(Effect.provide(makeLayer())),
      )
      expect(admitted.invocationID).toBeDefined()

      // -- Phase 2: simulated restart — new layer on same file DB --
      const reopened = await Effect.runPromise(
        Effect.gen(function* () {
          const inspection = yield* OxpActivityInspection.Service
          const { db } = yield* Database.Service
          const page = yield* inspection.invocations({ activityID: admitted.activityID })
          expect(page.items).toHaveLength(1)
          expect(page.items[0]?.status).toBe("success")
          const detail = yield* inspection.invocationDetail(admitted.invocationID)
          expect(detail?.request).toEqual({ args: { path: "src/smoke.ts", offset: 3 } })
          expect(detail?.outcome).toEqual({ output: "smoke outcome text\nline2", metadata: { exitCode: 0 } })
          const payloads = yield* db.select().from(OxpHistoryPayloadTable).where(eq(OxpHistoryPayloadTable.invocation_id, admitted.invocationID)).all().pipe(Effect.orDie)
          expect(payloads).toHaveLength(1)
          const events = yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, String(admitted.activityID))).all().pipe(Effect.orDie)
          expect(events.length).toBeGreaterThan(0)
          const types = events.map((e) => e.type)
          expect(types.some((t) => t.startsWith("oxpHistory.invocation.admitted"))).toBe(true)
          expect(types.some((t) => t.startsWith("oxpHistory.invocation.settled"))).toBe(true)
          const decode = (stored: unknown) => {
            if (typeof stored === "string") return JSON.parse(stored)
            if (stored instanceof Uint8Array) {
              const text = new TextDecoder().decode(stored)
              return JSON.parse(text)
            }
            return stored as Record<string, unknown>
          }
          const admittedEvent = events.find((e) => e.type.startsWith("oxpHistory.invocation.admitted"))
          const settledEvent = events.find((e) => e.type.startsWith("oxpHistory.invocation.settled"))
          expect(admittedEvent).toBeDefined()
          expect(settledEvent).toBeDefined()
          expect(decode(admittedEvent!.data).request).toEqual({ path: "src/smoke.ts", offset: 3, nested: { flags: ["a", "b"] } })
          expect(decode(settledEvent!.data).outcome).toEqual({ output: "smoke outcome text\nline2", metadata: { exitCode: 0 } })
          return page
        }).pipe(Effect.provide(makeLayer())),
      )
      expect(reopened.items[0]?.id).toBe(admitted.invocationID)

      // -- Phase 3: archive/unarchive preserves history --
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const inspection = yield* OxpActivityInspection.Service
          const { db } = yield* Database.Service
          expect(yield* activity.archive(admitted.activityID, true)).toBe(true)
          const archivedPage = yield* inspection.invocations({ activityID: admitted.activityID })
          expect(archivedPage.items).toHaveLength(1)
          const archivedEvents = yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, String(admitted.activityID))).all().pipe(Effect.orDie)
          expect(archivedEvents.length).toBeGreaterThan(0)
          expect(yield* activity.archive(admitted.activityID, false)).toBe(true)
          expect((yield* inspection.get(admitted.activityID))?.time_archived).toBeNull()
          const restoredPage = yield* inspection.invocations({ activityID: admitted.activityID })
          expect(restoredPage.items).toHaveLength(1)
          yield* Effect.log("archive/unarchive ok")
        }).pipe(Effect.provide(makeLayer())),
      )

      // -- Phase 4: explicit delete cascades everything --
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const inspection = yield* OxpActivityInspection.Service
          const { db } = yield* Database.Service
          expect(yield* activity.deleteHistory(admitted.activityID)).toBe(true)
          expect(yield* inspection.get(admitted.activityID)).toBeUndefined()
          expect(yield* inspection.invocationDetail(admitted.invocationID)).toBeUndefined()
          const eventRows = yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, String(admitted.activityID))).all().pipe(Effect.orDie)
          expect(eventRows).toHaveLength(0)
          const seqRows = yield* db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, String(admitted.activityID))).all().pipe(Effect.orDie)
          expect(seqRows).toHaveLength(0)
          const invocations = yield* db.select().from(OxpInvocationTable).where(eq(OxpInvocationTable.id, admitted.invocationID)).all().pipe(Effect.orDie)
          expect(invocations).toHaveLength(0)
          const payloads = yield* db.select().from(OxpHistoryPayloadTable).where(eq(OxpHistoryPayloadTable.invocation_id, admitted.invocationID)).all().pipe(Effect.orDie)
          expect(payloads).toHaveLength(0)
          yield* Effect.log("explicit delete ok")
        }).pipe(Effect.provide(makeLayer())),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
