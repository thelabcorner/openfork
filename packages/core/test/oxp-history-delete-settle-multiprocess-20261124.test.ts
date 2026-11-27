/**
 * P0 cross-process same-WAL delete/settle race acceptance.
 * If settle wins, delete must remove it. If delete wins, the recorder's
 * in-transaction canonical-owner proof must refuse the late settlement.
 * Uses 3 independent disposable SQLite databases, never installed data.
 */
import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventSequenceTable, EventTable, EventPayloadMetaTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpParentActivityTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"

const scratch = resolve(import.meta.dir, "../node_modules/.cache/openfork-performance/oxp-delete-settle-race")
const childFile = resolve(import.meta.dir, "fixtures/oxp-delete-settle-race-child.ts")
const graph = (path: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
  [[Database.node, Database.layerFromPath(path)]],
)
async function raceChild(mode: "delete" | "settle", path: string, activityID: string, invocationID: string) {
  const child = Bun.spawn([process.execPath, childFile, mode, path, activityID, invocationID], {
    cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
  })
  const [exit, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  return { mode, exit, stdout, stderr }
}
test("three independent two-process delete/settle WAL races leave no orphan event or staged reference", async () => {
  mkdirSync(scratch, { recursive: true })
  for (let i = 0; i < 3; i++) {
    const folder = mkdtempSync(join(scratch, "race-"))
    const file = join(folder, "history.db")
    try {
      const started = await Effect.runPromise(Effect.scoped(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const begun = yield* activity.begin({
            correlation: { scheme: "mcp-session-id", digest: "delete-settle-" + i, scope: "unknown" },
            hostRunID: "delete-settle", plane: "augmentation", tool: "read", startedAt: 1,
          })
          yield* OxpHistoryRecorder.admit(events, {
            activityID: begun.activityID, invocationID: begun.invocationID,
            hostRunID: "delete-settle", plane: "augmentation", tool: "read",
            request: { payload: i === 0 ? "R".repeat(330_000) : "short" },
            turnKind: "attributed", startedAt: 1,
          })
          return begun
        }).pipe(Effect.provide(graph(file))),
      ))
      const outcomes = await Promise.all([
        raceChild("delete", file, started.activityID, started.invocationID),
        raceChild("settle", file, started.activityID, started.invocationID),
      ])
      const deleting = outcomes.find((r) => r.mode === "delete")!
      const settling = outcomes.find((r) => r.mode === "settle")!
      expect(deleting.exit).toBe(0)
      expect(deleting.stdout).toContain('"deleted":true')
      expect([0, 17]).toContain(settling.exit)
      await Effect.runPromise(Effect.scoped(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          expect(yield* db.select().from(OxpParentActivityTable)
            .where(eq(OxpParentActivityTable.id, started.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
          expect(yield* db.select().from(OxpInvocationTable)
            .where(eq(OxpInvocationTable.id, started.invocationID)).all().pipe(Effect.orDie)).toHaveLength(0)
          expect(yield* db.select().from(EventTable)
            .where(eq(EventTable.aggregate_id, started.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
          expect(yield* db.select().from(EventSequenceTable)
            .where(eq(EventSequenceTable.aggregate_id, started.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
          const metas = yield* db.select({ refs: EventPayloadMetaTable.refs })
            .from(EventPayloadMetaTable).all().pipe(Effect.orDie)
          expect(metas.every((meta) => meta.refs === 0)).toBe(true)
        }).pipe(Effect.provide(graph(file))),
      ))
    } finally {
      rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  }
}, 120_000)
