/**
 * Disposable matched benchmark for keyed Usage.summary singleflight.
 *
 * Run:
 *   bun test/usage/bench-summary-singleflight.ts [smallSize] [largeSize] [rounds]
 *
 * One service layer is built for the whole run; only cache resets and the
 * summary calls themselves are timed. No live app/DB, no installed p95 claim.
 */
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { Effect, Layer, Ref } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { Usage } from "../../src/usage/usage"

const sizes = [Number(process.argv[2] ?? 5_000), Number(process.argv[3] ?? 20_000)]
const rounds = Number(process.argv[4] ?? 5)
const concurrencies = [1, 12, 48]
const BASE = 1_700_000_000_000
const SCRATCH = join(import.meta.dir, "../../../../node_modules/.cache/openfork-performance/usage-summary-singleflight")

const CATALOG: Record<string, ModelsDev.Provider> = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    env: [],
    models: {
      "claude-3.5": {
        id: "claude-3.5",
        name: "Claude 3.5",
        family: "claude",
        release_date: "2024-01-01",
        attachment: true,
        reasoning: true,
        temperature: true,
        tool_call: true,
        limit: { context: 200_000, output: 100_000 },
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3 },
      },
    },
  },
}

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

mkdirSync(SCRATCH, { recursive: true })
const dbPath = join(SCRATCH, "usage.db")
for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true })

const catalogReads = await Effect.runPromise(Ref.make(0))
const catalogLayer = Layer.succeed(
  ModelsDev.Service,
  ModelsDev.Service.of({
    getCached: () => Effect.succeed({}),
    getForSelectedProvider: () => Effect.succeed(CATALOG),
    getDecisionModels: () => Effect.succeed({}),
    refresh: () => Effect.void,
    get: () => Ref.update(catalogReads, (n) => n + 1).pipe(Effect.as(CATALOG)),
  }),
)

const usageLayer = LayerNode.compile(Usage.node, [
  [Database.node, Database.layerFromPath(dbPath, { scanReaders: 2 })],
  [ModelsDev.node, catalogLayer],
])

const seed = (count: number) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`
      WITH RECURSIVE nums(n) AS (
        SELECT 0 UNION ALL SELECT n + 1 FROM nums WHERE n < ${count - 1}
      )
      INSERT INTO usage_record (
        message_id, session_id, provider_id, model_id, agent, mode,
        created_at, completed_at, cost_usd,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens
      )
      SELECT printf('bench_%d_m_%06d', ${count}, n), printf('bench_%d_s_%03d', ${count}, n % 100),
        'anthropic', 'claude-3.5', 'build', 'primary',
        ${BASE} + n * 1_000, ${BASE} + n * 1_000 + 500, 0.001,
        100, 0, 0, 50, 0
      FROM nums
    `)
  })

const summaryFor = (count: number, concurrency: number) =>
  Effect.gen(function* () {
    const usage = yield* Usage.Service
    const request = {
      since: BASE,
      until: BASE + count * 1_000 + 1_000,
      resolution: "hour" as const,
      projectID: null,
    }
    const all = yield* Effect.all(
      Array.from({ length: concurrency }, () => usage.summary(request)),
      { concurrency: "unbounded" },
    )
    if (!all.every((value) => value === all[0])) throw new Error("singleflight identity violated")
    return all[0]!
  })

try {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(usageLayer)
        for (const count of sizes) {
          yield* seed(count).pipe(Effect.provide(Database.layerFromPath(dbPath)))
          const cold: Record<number, number[]> = { 1: [], 12: [], 48: [] }
          const warm: Record<number, number[]> = { 1: [], 12: [], 48: [] }
          const baselineRss = process.memoryUsage().rss
          let peakRss = baselineRss

          for (const concurrency of concurrencies) {
            for (let round = 0; round < rounds; round++) {
              yield* Ref.set(catalogReads, 0)
              Usage.resetUsageSummaryCache()
              const coldStart = performance.now()
              const coldValue = yield* summaryFor(count, concurrency).pipe(Effect.provide(context))
              cold[concurrency]!.push(performance.now() - coldStart)
              if ((yield* Ref.get(catalogReads)) !== 1) throw new Error("cold scan was not coalesced")

              const warmStart = performance.now()
              const warmValue = yield* summaryFor(count, concurrency).pipe(Effect.provide(context))
              warm[concurrency]!.push(performance.now() - warmStart)
              if (warmValue !== coldValue) throw new Error("warm cache identity violated")
              if ((yield* Ref.get(catalogReads)) !== 1) throw new Error("warm call re-scanned")
              peakRss = Math.max(peakRss, process.memoryUsage().rss)
            }
          }

          const format = (samples: number[]) =>
            `p50=${median(samples).toFixed(1)}ms max=${Math.max(...samples).toFixed(1)}ms`
          console.log(
            JSON.stringify({
              rows: count,
              rounds,
              cold: Object.fromEntries(concurrencies.map((n) => [n, format(cold[n]!)])),
              warm: Object.fromEntries(concurrencies.map((n) => [n, format(warm[n]!)])),
              catalogReadsPerColdFlight: 1,
              catalogReadsPerWarmFlight: 0,
              rssBaselineMiB: (baselineRss / 1048576).toFixed(1),
              rssPeakMiB: (peakRss / 1048576).toFixed(1),
            }),
          )
        }
      }),
    ),
  )
} finally {
  rmSync(SCRATCH, { recursive: true, force: true })
}
