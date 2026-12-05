#!/usr/bin/env bun
/**
 * Read-only microbenchmark for the compact ACP usage projection.
 *
 * Run from packages/core:
 *   bun script/bench-session-usage-projection.ts
 *
 * This uses disposable repository-local SQLite files under
 * node_modules/.cache/openfork-performance/acp-usage/ and never touches a live
 * database. It measures the projection query itself, not HTTP or ACP latency.
 */
import { mkdirSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { Database } from "../src/database/database"
import { Project } from "../src/project"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { MessageTable, SessionTable } from "../src/session/sql"
import { SessionUsageProjection } from "../src/session/usage-projection"
import { SessionSchema } from "../src/session/schema"
import { SessionV1 } from "../src/v1/session"

const ROUNDS = 40
const root = path.resolve(import.meta.dir, "../../../node_modules/.cache/openfork-performance/acp-usage")
mkdirSync(root, { recursive: true })

type Result = {
  readonly scenario: string
  readonly rows: number
  readonly assistantRows: number
  readonly certified: boolean
  readonly p50Ms: number
  readonly p95Ms: number
  readonly maxMs: number
  readonly found: string | undefined
}

const quantile = (samples: readonly number[], q: number) => {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))]!
}

const seed = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  input: {
    readonly sessionID: SessionSchema.ID
    readonly rows: number
    readonly assistants: number
    readonly certified: boolean
  },
) {
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: input.sessionID,
      project_id: Project.ID.global,
      slug: "bench",
      directory: "/project",
      title: "bench",
      version: "test",
      cost: input.assistants,
      time_created: 1,
      time_updated: 2,
    })
    .run()
    .pipe(Effect.orDie)

  const batch = 500
  for (let offset = 0; offset < input.rows; offset += batch) {
    const rows = Array.from({ length: Math.min(batch, input.rows - offset) }, (_, index) => {
      const ordinal = offset + index
      const isAssistant = ordinal < input.assistants
      return {
        id: SessionV1.MessageID.make(`msg_bench_${String(ordinal).padStart(6, "0")}`) as never,
        session_id: input.sessionID,
        time_created: 10 + ordinal,
        time_updated: 10 + ordinal,
        recovery_state: input.certified ? (isAssistant ? ("assistant_closed" as const) : ("user" as const)) : null,
        data: {
          role: isAssistant ? "assistant" : "user",
          providerID: "test",
          modelID: "test-model",
          mode: "build",
          agent: "build",
          cost: isAssistant ? 1 : 0,
          tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 10 + ordinal },
        } as never,
      }
    })
    yield* db.insert(MessageTable).values(rows).run().pipe(Effect.orDie)
  }
})

const scenarios = [
  { scenario: "certified-5k", rows: 5_000, assistants: 2_500, certified: true },
  { scenario: "certified-20k", rows: 20_000, assistants: 10_000, certified: true },
  { scenario: "certified-no-assistant-20k", rows: 20_000, assistants: 0, certified: true },
  { scenario: "legacy-5k", rows: 5_000, assistants: 2_500, certified: false },
  { scenario: "legacy-20k", rows: 20_000, assistants: 10_000, certified: false },
] as const

const results: Result[] = []
for (const scenario of scenarios) {
  const dbPath = path.join(root, `bench-${scenario.scenario}-${process.pid}.db`)
  const sessionID = SessionSchema.ID.make(`ses_bench_${scenario.scenario}`)
  const layer = Database.layerFromPath(dbPath)
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* seed(db, { sessionID, rows: scenario.rows, assistants: scenario.assistants, certified: scenario.certified })
      for (let index = 0; index < 5; index++) yield* SessionUsageProjection.readOn(db, sessionID)
      const samples: number[] = []
      let found: string | undefined
      for (let index = 0; index < ROUNDS; index++) {
        const started = performance.now()
        const projection = yield* SessionUsageProjection.readOn(db, sessionID)
        samples.push(performance.now() - started)
        found = projection?.latestAssistant?.messageID
      }
      return {
        scenario: scenario.scenario,
        rows: scenario.rows,
        assistantRows: scenario.assistants,
        certified: scenario.certified,
        p50Ms: Number(quantile(samples, 0.5).toFixed(4)),
        p95Ms: Number(quantile(samples, 0.95).toFixed(4)),
        maxMs: Number(Math.max(...samples).toFixed(4)),
        found,
      } satisfies Result
    }).pipe(Effect.provide(layer)),
  )
  results.push(result)
}

console.log(
  JSON.stringify(
    {
      kind: "compact-acp-usage-projection-microbenchmark",
      rounds: ROUNDS,
      isolated: true,
      installedElectronP95: "unavailable",
      results,
    },
    null,
    2,
  ),
)
