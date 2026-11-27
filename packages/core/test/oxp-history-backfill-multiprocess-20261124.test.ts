/**
 * Two independent Bun OS processes race the SAME physical SQLite/WAL backfill.
 * Conflicting migration publishers must not produce two durable admissions.
 * Every database is disposable, file-backed and fully cleaned up.
 */
import { test, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpParentActivityTable, OxpInvocationTable, OxpHistoryPayloadTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivity as Schema } from "@opencode-ai/schema/oxp-activity"

const scratch = resolve(import.meta.dir, "../node_modules/.cache/openfork-performance/oxp-phase-race")
const childPath = resolve(import.meta.dir, "fixtures/oxp-backfill-phase-race-child.ts")
const graph = (file: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpHistoryProjector.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
async function child(file: string) {
  const proc = Bun.spawn([process.execPath, childPath, file], {
    cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
  })
  const [exit, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exit, stdout, stderr }
}
test("two OS processes cannot commit duplicate admission/settlement phases for the same invocation", async () => {
  mkdirSync(scratch, { recursive: true })
  for (let iteration = 0; iteration < 3; iteration++) {
    const folder = mkdtempSync(join(scratch, "race-"))
    const file = join(folder, "race.db")
    try {
      const activityID = ("oxpa_phase_race_" + iteration) as never
      const invocationID = ("oxpi_phase_race_" + iteration) as never
      await Effect.runPromise(Effect.scoped(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          yield* db.insert(OxpParentActivityTable).values({
            id: activityID, first_seen_at: 1, last_seen_at: 1,
          }).run().pipe(Effect.orDie)
          yield* db.insert(OxpInvocationTable).values({
            id: invocationID, activity_id: activityID,
            host_run_id: "phase-race-child",
            plane: "augmentation", tool: "read",
            status: "success", time_started: 1, time_completed: 2,
          }).run().pipe(Effect.orDie)
        }).pipe(Effect.provide(graph(file))),
      ))
      const results = await Promise.all([child(file), child(file)])
      expect(results.some((x) => x.exit === 0)).toBe(true)
      for (const result of results) {
        expect([0, 17]).toContain(result.exit)
      }
      await Effect.runPromise(Effect.scoped(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          const admittedDef = Schema.HistoryEvent.InvocationAdmitted
          const settledDef = Schema.HistoryEvent.InvocationSettled
          if (!admittedDef.durable || !settledDef.durable) throw new Error("durable history definitions missing")
          const admittedType = EventV2.versionedType(admittedDef.type, admittedDef.durable.version)
          const settledType = EventV2.versionedType(settledDef.type, settledDef.durable.version)
          const admissions = yield* db.select().from(EventTable).where(and(
            eq(EventTable.aggregate_id, activityID), eq(EventTable.type, admittedType),
          )).all().pipe(Effect.orDie)
          const settlements = yield* db.select().from(EventTable).where(and(
            eq(EventTable.aggregate_id, activityID), eq(EventTable.type, settledType),
          )).all().pipe(Effect.orDie)
          const pointer = yield* db.select().from(OxpHistoryPayloadTable)
            .where(eq(OxpHistoryPayloadTable.invocation_id, invocationID)).get().pipe(Effect.orDie)
          expect(admissions).toHaveLength(1)
          expect(settlements).toHaveLength(1)
          expect(pointer?.admitted_seq).toBe(admissions[0]?.seq)
          expect(pointer?.settled_seq).toBe(settlements[0]?.seq)
        }).pipe(Effect.provide(graph(file))),
      ))
    } finally {
      rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  }
}, 120_000)
