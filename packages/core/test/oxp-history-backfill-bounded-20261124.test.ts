/**
 * P0 bounded backfill acceptance: a migration limit cannot still SELECT the
 * entire historical invocation table. Disposable in-memory SQLite only.
 */
import { test, expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpInvocationTable, OxpParentActivityTable } from "@opencode-ai/core/oxp-activity/sql"
import { backfillLegacyHistory } from "@opencode-ai/core/oxp-activity/backfill"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpHistoryProjector.node]),
  [[Database.node, Database.layerFromPath(":memory:")]],
)
test("limit=1 never materializes all 512 invocations in a single SELECT", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const activity = "oxpa_bounded_probe" as never
      yield* db.insert(OxpParentActivityTable).values({
        id: activity, first_seen_at: 1, last_seen_at: 1,
      }).run().pipe(Effect.orDie)
      const rows = Array.from({ length: 512 }, (_, i) => ({
        id: ("oxpi_bounded_" + String(i).padStart(5,"0")) as never,
        activity_id: activity, host_run_id: "host-bounded",
        plane: "augmentation" as const, tool: "read", time_started: i + 1,
        // A completed legacy row, not an invocation still owned by a live
        // recorder. The test measures bounded read materialization.
        time_completed: i + 2, status: "success" as const,
      }))
      yield* db.insert(OxpInvocationTable).values(rows).run().pipe(Effect.orDie)

      const selectedRows: number[] = []
      const wrap = (builder: any): any => new Proxy(builder, {
        get(target, key) {
          if (key === "all") return (...args: any[]) =>
            Effect.map(target.all(...args) as Effect.Effect<any[]>, (result) => {
              selectedRows.push(result.length)
              return result
            })
          const property = Reflect.get(target, key, target)
          if (typeof property !== "function") return property
          return (...args: any[]) => {
            const next = property.apply(target,args)
            return next && typeof next === "object" && typeof next.all === "function"
              ? wrap(next) : next
          }
        },
      })
      const observed = new Proxy(db as any, {
        get(target, key) {
          if (key === "select") return (...args: any[]) => wrap(target.select(...args))
          return Reflect.get(target,key,target)
        },
      })
      const result = yield* backfillLegacyHistory(observed as any,events,{limit:1})
      expect(result.migrated).toBe(1)
      expect(selectedRows.length).toBeGreaterThan(0)
      expect(Math.max(...selectedRows)).toBeLessThanOrEqual(128)
    }).pipe(Effect.provide(layer))),
  )
},120_000)
