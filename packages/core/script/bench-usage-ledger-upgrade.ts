#!/usr/bin/env bun
/**
 * Old-database bootstrap cost for the per-message usage ledger.
 *
 * Run from packages/core:
 *   bun script/bench-usage-ledger-upgrade.ts
 *
 * The migration itself is DDL-only. This seeds a disposable DB with legacy
 * Message/Part rows, then removes the ledger table + migration journal row and
 * measures the next open (migration reapply). No application/installed DB.
 */
import { mkdirSync, rmSync } from "node:fs"
import path from "node:path"
import { Database as SQLite } from "bun:sqlite"
import { Effect } from "effect"
import { Database } from "../src/database/database"
import { Project } from "../src/project"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { MessageTable, PartTable, SessionTable } from "../src/session/sql"
import { SessionSchema } from "../src/session/schema"
import { SessionV1 } from "../src/v1/session"

const root = path.resolve(import.meta.dir, "../../../node_modules/.cache/openfork-performance/acp-usage")
mkdirSync(root, { recursive: true })
const MIGRATION_ID = "20261123172353_session_message_usage_ledger"

const openDatabase = async (file: string) => {
  const started = performance.now()
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Database.Service
    }).pipe(Effect.provide(Database.layerFromPath(file))),
  )
  return performance.now() - started
}

const seed = async (file: string, rowsPerSession: number, sessions: number) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      for (let session = 0; session < sessions; session++) {
        const sessionID = SessionSchema.ID.make(`ses_ledger_upgrade_${session}`)
        yield* db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: `ledger-upgrade-${session}`,
            directory: "/project",
            title: "ledger upgrade",
            version: "test",
            cost: rowsPerSession,
            time_created: 1,
            time_updated: 2,
          })
          .run()
          .pipe(Effect.orDie)
        const batch = 500
        for (let offset = 0; offset < rowsPerSession; offset += batch) {
          const messages = Array.from({ length: Math.min(batch, rowsPerSession - offset) }, (_, index) => {
            const ordinal = offset + index
            return {
              id: SessionV1.MessageID.make(
                `msg_upgrade_${session}_${String(ordinal).padStart(7, "0")}`,
              ) as never,
              session_id: sessionID,
              time_created: 10 + ordinal,
              time_updated: 10 + ordinal,
              recovery_state: "assistant_closed" as const,
              data: {
                role: "assistant",
                providerID: "test",
                modelID: "test",
                cost: 1,
                tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
                time: { created: 10 + ordinal },
              } as never,
            }
          })
          yield* db.insert(MessageTable).values(messages).run().pipe(Effect.orDie)
          const parts = messages.map((message, index) => ({
            id: `prt_upgrade_${session}_${String(offset + index).padStart(7, "0")}` as never,
            message_id: message.id,
            session_id: sessionID,
            time_created: 10 + offset + index,
            time_updated: 10 + offset + index,
            data: {
              type: "step-finish",
              reason: "stop",
              cost: 1,
              tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
            } as never,
          }))
          yield* db.insert(PartTable).values(parts).run().pipe(Effect.orDie)
        }
      }
    }).pipe(Effect.provide(Database.layerFromPath(file))),
  )
}

const scenarios = [
  { label: "1x5k", sessions: 1, rowsPerSession: 5_000 },
  { label: "1x20k", sessions: 1, rowsPerSession: 20_000 },
  { label: "1x100k", sessions: 1, rowsPerSession: 100_000 },
  { label: "6x20k", sessions: 6, rowsPerSession: 20_000 },
] as const
const results: {
  scenario: string
  sessions: number
  rowsPerSession: number
  totalRows: number
  controlOpenMs: number
  upgradeOpenMs: number
  deltaMs: number
}[] = []
for (const scenario of scenarios) {
  const file = path.join(root, `ledger-upgrade-${scenario.label}-${process.pid}.db`)
  rmSync(file, { force: true })
  await seed(file, scenario.rowsPerSession, scenario.sessions)
  const controlOpenMs = await openDatabase(file)
  const raw = new SQLite(file)
  raw.run("DROP TABLE session_message_usage")
  raw.run("DELETE FROM migration WHERE id = ?", [MIGRATION_ID])
  raw.close()
  const upgradeOpenMs = await openDatabase(file)
  results.push({
    scenario: scenario.label,
    sessions: scenario.sessions,
    rowsPerSession: scenario.rowsPerSession,
    totalRows: scenario.sessions * scenario.rowsPerSession,
    controlOpenMs: Number(controlOpenMs.toFixed(2)),
    upgradeOpenMs: Number(upgradeOpenMs.toFixed(2)),
    deltaMs: Number((upgradeOpenMs - controlOpenMs).toFixed(2)),
  })
}

console.log(
  JSON.stringify(
    {
      kind: "usage-ledger-old-db-upgrade-benchmark",
      isolated: true,
      migrationIsDdlOnly: true,
      note: "No row scan or JSON decode occurs in the migration; lazy ledger initialization is bounded to the touched message.",
      results,
    },
    null,
    2,
  ),
)
