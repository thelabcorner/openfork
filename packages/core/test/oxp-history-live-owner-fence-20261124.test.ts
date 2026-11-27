/**
 * P0 writer-transaction owner proof for live history recorder.
 * No projector is registered: acceptance must not accidentally rely on
 * optional projector graph composition to reject foreign/deleted invocations.
 * This uses only a disposable file-backed SQLite database.
 */
import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { eq } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpParentActivityTable } from "@opencode-ai/core/oxp-activity/sql"

const scratch = resolve(import.meta.dir, "../node_modules/.cache/openfork-performance/oxp-live-history-fence")
const graph = (path: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
  [[Database.node, Database.layerFromPath(path)]],
)
test("live recorder refuses a foreign aggregate before projector registration", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "foreign-"))
  const file = join(folder, "identity.db")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const real = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "live-foreign-origin", scope: "unknown" },
        hostRunID: "live-owner", plane: "augmentation", tool: "read", startedAt: 1,
      })
      const foreign = "oxpa_legacy_wrong_owner" as never
      yield* db.insert(OxpParentActivityTable).values({
        id: foreign, first_seen_at: 1, last_seen_at: 1,
      }).run().pipe(Effect.orDie)
      const attempt = yield* Effect.exit(OxpHistoryRecorder.admit(events, {
        activityID: foreign, invocationID: real.invocationID,
        hostRunID: "live-owner", plane: "augmentation", tool: "read",
        request: { source: "not-authoritative" }, turnKind: "attributed", startedAt: 1,
      }))
      expect(Exit.isFailure(attempt)).toBe(true)
      expect(yield* db.select().from(EventTable).all().pipe(Effect.orDie)).toHaveLength(0)
    }).pipe(Effect.provide(graph(file)))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
test("late live settlement after atomic activity deletion cannot create orphan durable event", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "late-"))
  const file = join(folder, "late.db")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const started = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "late-after-delete", scope: "unknown" },
        hostRunID: "live-owner", plane: "augmentation", tool: "read", startedAt: 1,
      })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: started.activityID, invocationID: started.invocationID,
        hostRunID: "live-owner", plane: "augmentation", tool: "read",
        request: { phase: "admitted" }, turnKind: "attributed", startedAt: 1,
      })
      expect(yield* activity.deleteHistory(started.activityID)).toBe(true)
      const attempt = yield* Effect.exit(OxpHistoryRecorder.settle(events, {
        activityID: started.activityID, invocationID: started.invocationID,
        status: "success", outcome: { phase: "settled" }, completedAt: 2,
      }))
      expect(Exit.isFailure(attempt)).toBe(true)
      expect(yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, started.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
    }).pipe(Effect.provide(graph(file)))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
test("two live admissions for the same invocation phase must share a global durable identity", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "duplicate-"))
  const file = join(folder, "duplicate.db")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const started = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "same-live-phase", scope: "unknown" },
        hostRunID: "live-owner", plane: "augmentation", tool: "read", startedAt: 1,
      })
      const input = {
        activityID: started.activityID, invocationID: started.invocationID,
        hostRunID: "live-owner", plane: "augmentation" as const, tool: "read",
        request: { value: "same-phase" }, turnKind: "attributed" as const, startedAt: 1,
      }
      yield* OxpHistoryRecorder.admit(events, input)
      const second = yield* Effect.exit(OxpHistoryRecorder.admit(events, input))
      const admissions = yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, started.activityID)).all().pipe(Effect.orDie)
      expect(admissions).toHaveLength(1)
      expect(Exit.isFailure(second)).toBe(true)
    }).pipe(Effect.provide(graph(file)))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
test("two live settlements for one terminal invocation cannot commit two durable phase events", async () => {
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, "settle-duplicate-"))
  const file = join(folder, "settle.db")
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const started = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "duplicate-settlement", scope: "unknown" },
        hostRunID: "settle-id", plane: "augmentation", tool: "read", startedAt: 1,
      })
      yield* activity.settle({ invocationID: started.invocationID, status: "success", completedAt: 2 })
      const input = {
        activityID: started.activityID, invocationID: started.invocationID,
        status: "success" as const, outcome: { value: "canonical" }, completedAt: 2,
      }
      yield* OxpHistoryRecorder.settle(events, input)
      const second = yield* Effect.exit(OxpHistoryRecorder.settle(events, input))
      expect(Exit.isFailure(second)).toBe(true)
      const saved = yield* db.select().from(EventTable).where(
        eq(EventTable.aggregate_id, started.activityID),
      ).all().pipe(Effect.orDie)
      expect(saved).toHaveLength(1)
      expect(saved[0]!.id.startsWith("evt_oxp_settled_")).toBe(true)
    }).pipe(Effect.provide(graph(file)))))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}, 120_000)
