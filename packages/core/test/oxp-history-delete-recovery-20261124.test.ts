/**
 * P0 OXP history deletion crash-gap acceptance.
 * Simulates a historical two-commit deletion crash gap: the old parent-row
 * DELETE committed before EventV2.remove(aggregateID). Current deleteHistory
 * is atomic; this tests the recovery of preexisting orphan history on retry.
 * Disposable file-backed WAL; never touches an installed database.
 */
import {test,expect} from "bun:test"
import {mkdirSync,mkdtempSync,rmSync} from "node:fs"
import {join,resolve} from "node:path"
import {eq} from "drizzle-orm"
import {Effect} from "effect"
import {AppNodeBuilder} from "@opencode-ai/core/effect/app-node-builder"
import {LayerNode} from "@opencode-ai/core/effect/layer-node"
import {Database} from "@opencode-ai/core/database/database"
import {EventV2} from "@opencode-ai/core/event"
import {EventTable} from "@opencode-ai/core/event/sql"
import {OxpActivity} from "@opencode-ai/core/oxp-activity/activity"
import {OxpHistoryProjector} from "@opencode-ai/core/oxp-activity/projector"
import {OxpParentActivityTable,OxpInvocationTable,OxpHistoryPayloadTable} from "@opencode-ai/core/oxp-activity/sql"
import {OxpHistoryRecorder} from "@opencode-ai/core/oxp-activity/history-recorder"

const scratch=resolve(import.meta.dir,"../node_modules/.cache/openfork-performance/oxp-delete-crash-window")
const graph=(filename:string)=>AppNodeBuilder.build(
  LayerNode.group([Database.node,EventV2.node,OxpActivity.node,OxpHistoryProjector.node]),
  [[Database.node,Database.layerFromPath(filename)]],
)
test("a crash after parent-delete commit cannot leave permanent orphan events after retry",async()=>{
  mkdirSync(scratch,{recursive:true})
  const dir=mkdtempSync(join(scratch,"crash-"))
  const filename=join(dir,"delete.db")
  try{
    const id=await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activity=yield* OxpActivity.Service
      const events=yield* EventV2.Service
      const {db}=yield* Database.Service
      const handle=yield* activity.begin({
        correlation:{scheme:"mcp-session-id",digest:"crash-delete-20261124",scope:"unknown"},
        hostRunID:"delete-host",plane:"augmentation",tool:"read",startedAt:1,
      })
      yield* OxpHistoryRecorder.admit(events,{
        activityID:handle.activityID,invocationID:handle.invocationID,
        hostRunID:"delete-host",plane:"augmentation",tool:"read",
        request:{sentinel:"durable"},turnKind:"attributed",startedAt:1,
      })
      expect(yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id,handle.activityID)).all().pipe(Effect.orDie)).toHaveLength(1)
      // Exact same first-phase writer mutation as deleteHistory, followed by
      // simulated power loss before the separate events.remove invocation.
      yield* db.transaction(tx=>tx.delete(OxpParentActivityTable)
        .where(eq(OxpParentActivityTable.id,handle.activityID)).run().pipe(Effect.orDie),
        {behavior:"immediate"}).pipe(Effect.orDie)
      expect(yield* db.select().from(OxpInvocationTable).all().pipe(Effect.orDie)).toHaveLength(0)
      expect(yield* db.select().from(OxpHistoryPayloadTable).all().pipe(Effect.orDie)).toHaveLength(0)
      return handle.activityID
    }).pipe(Effect.provide(graph(filename)))))
    await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
      const activity=yield* OxpActivity.Service
      const {db}=yield* Database.Service
      const retry=yield* activity.deleteHistory(id)
      expect(retry).toBe(false) // parent is already gone
      const orphan=yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id,id)).all().pipe(Effect.orDie)
      expect(orphan).toHaveLength(0) // RED: event cleanup was skipped forever
    }).pipe(Effect.provide(graph(filename)))))
  } finally {rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100})}
},120_000)
