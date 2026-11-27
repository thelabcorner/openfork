/**
 * P0 same-WAL phase uniqueness: TWO independent OS processes race a normal
 * OxpHistoryRecorder.admit for the same canonical invocation identity.
 * No projector and no S1 outbox schema activation. Disposable SQLite only.
 */
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"
import { phaseEventID } from "@opencode-ai/core/oxp-activity/history-event-id"

const scratch = resolve(import.meta.dir, "../node_modules/.cache/openfork-performance/oxp-live-phase-race")
const childScript = resolve(import.meta.dir, "fixtures/oxp-live-phase-race-child.ts")
const layer = (file: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
async function participant(file: string, activityID: string, invocationID: string) {
  const proc = Bun.spawn([process.execPath, childScript, file, activityID, invocationID], {
    cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
  })
  const [exit, stdout, stderr] = await Promise.all([
    proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
  ])
  return { exit, stdout, stderr }
}

test("two independent live writers cannot commit more than one admission event per invocation", async () => {
  mkdirSync(scratch, { recursive: true })
  for (let iteration = 0; iteration < 4; iteration++) {
    const dir = mkdtempSync(join(scratch, "race-"))
    const file = join(dir, "same-phase.db")
    try {
      const handle = await Effect.runPromise(Effect.scoped(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          return yield* activity.begin({
            correlation: { scheme: "mcp-session-id", digest: "same-phase-race-" + iteration, scope: "unknown" },
            hostRunID: "same-phase-race", plane: "augmentation", tool: "read", startedAt: 1,
          })
        }).pipe(Effect.provide(layer(file))),
      ))
      const responses = await Promise.all([
        participant(file, handle.activityID, handle.invocationID),
        participant(file, handle.activityID, handle.invocationID),
      ])
      expect(responses.filter((response) => response.exit === 0)).toHaveLength(1)
      expect(responses.filter((response) => response.exit === 17)).toHaveLength(1)
      await Effect.runPromise(Effect.scoped(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          const def = Contract.HistoryEvent.InvocationAdmitted
          if (!def.durable) throw new Error("required admission event is not durable")
          const type = EventV2.versionedType(def.type, def.durable.version)
          const rows = yield* db.select().from(EventTable)
            .where(and(eq(EventTable.aggregate_id, handle.activityID), eq(EventTable.type, type)))
            .all().pipe(Effect.orDie)
          expect(rows).toHaveLength(1)
          expect(rows[0]!.id).toBe(phaseEventID(handle.invocationID, "admitted"))
        }).pipe(Effect.provide(layer(file))),
      ))
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    }
  }
}, 120_000)

test("phase ID stays stable and separates phases and invocations", () => {
  const a = phaseEventID("oxpi_stable", "admitted")
  expect(a).toBe(phaseEventID("oxpi_stable", "admitted"))
  expect(a).not.toBe(phaseEventID("oxpi_stable", "settled"))
  expect(a).not.toBe(phaseEventID("oxpi_another", "admitted"))
  expect(a).toMatch(/^evt_oxp_admitted_[0-9a-f]{64}$/)
  expect(phaseEventID("oxpi_stable", "settled")).toMatch(/^evt_oxp_settled_[0-9a-f]{64}$/)
})
