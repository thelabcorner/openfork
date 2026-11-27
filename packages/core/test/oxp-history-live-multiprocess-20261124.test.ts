/**
 * P0 durable identity/late-writer tests with separate Bun OS processes.
 * Same physical disposable WAL, no projector graph registration.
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
import { EventTable, EventPayloadMetaTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpParentActivityTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivity as Schema } from "@opencode-ai/schema/oxp-activity"

const scratch = resolve(import.meta.dir, "../node_modules/.cache/openfork-performance/oxp-live-race")
const childScript = resolve(import.meta.dir, "fixtures/oxp-live-history-race-child.ts")
const graph = (file: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
async function child(file: string, operation: "admit" | "settle" | "delete", a: string, i: string) {
  const proc = Bun.spawn([process.execPath, childScript, file, operation, a, i], {
    cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
  })
  const [exit, stdout, stderr] = await Promise.all([
    proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
  ])
  return { exit, stdout, stderr }
}
test("two independent live admissions: global ID admits exactly one phase per invocation", async () => {
  mkdirSync(scratch, { recursive: true })
  for (let iteration = 0; iteration < 4; iteration++) {
    const dir = mkdtempSync(join(scratch, "admit-"))
    const file = join(dir, "race.db")
    try {
      const created = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        return yield* activity.begin({
          correlation: { scheme: "mcp-session-id", digest: "live-two-process-" + iteration, scope: "unknown" },
          hostRunID: "race-host", plane: "augmentation", tool: "read", startedAt: 1,
        })
      }).pipe(Effect.provide(graph(file)))))
      const result = await Promise.all([
        child(file, "admit", created.activityID, created.invocationID),
        child(file, "admit", created.activityID, created.invocationID),
      ])
      expect(result.map(x=>x.exit).sort()).toEqual([0,17])
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const { db } = yield* Database.Service
        const rows = yield* db.select().from(EventTable)
          .where(eq(EventTable.aggregate_id, created.activityID)).all().pipe(Effect.orDie)
        expect(rows).toHaveLength(1)
        const definition = Schema.HistoryEvent.InvocationAdmitted
        if (!definition.durable) throw new Error("admission not durable")
        expect(rows[0]?.type).toBe(EventV2.versionedType(definition.type, definition.durable.version))
      }).pipe(Effect.provide(graph(file)))))
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  }
}, 120_000)

test("late settlement racing atomic deletion cannot strand an orphan after either commit order", async () => {
  mkdirSync(scratch, { recursive: true })
  for (let iteration=0; iteration<4; iteration++) {
    const dir=mkdtempSync(join(scratch, "delete-"))
    const file=join(dir,"race.db")
    try{
      const started=await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const activity=yield* OxpActivity.Service
        const events=yield* EventV2.Service
        const row=yield* activity.begin({
          correlation:{scheme:"mcp-session-id",digest:"late-process-" + iteration,scope:"unknown"},
          hostRunID:"race-host",plane:"augmentation",tool:"read",startedAt:1,
        })
        yield* OxpHistoryRecorder.admit(events,{
          activityID:row.activityID,invocationID:row.invocationID,
          hostRunID:"race-host",plane:"augmentation",tool:"read",
          request:{body:"X".repeat(330_000)},turnKind:"attributed",startedAt:1,
        })
        return row
      }).pipe(Effect.provide(graph(file)))))
      const result=await Promise.all([
        child(file,"delete",started.activityID,started.invocationID),
        child(file,"settle",started.activityID,started.invocationID),
      ])
      expect(result[0]?.exit).toBe(0)
      expect([0,17]).toContain(result[1]?.exit)
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const {db}=yield* Database.Service
        expect(yield* db.select().from(OxpParentActivityTable)
          .where(eq(OxpParentActivityTable.id,started.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
        expect(yield* db.select().from(OxpInvocationTable)
          .where(eq(OxpInvocationTable.id,started.invocationID)).all().pipe(Effect.orDie)).toHaveLength(0)
        expect(yield* db.select().from(EventTable)
          .where(eq(EventTable.aggregate_id,started.activityID)).all().pipe(Effect.orDie)).toHaveLength(0)
        const refs=yield* db.select({refs:EventPayloadMetaTable.refs})
          .from(EventPayloadMetaTable).all().pipe(Effect.orDie)
        expect(refs.every((row)=>row.refs===0)).toBe(true)
      }).pipe(Effect.provide(graph(file)))))
    }finally{rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
  }
},120_000)
