/**
 * Focused proofs for keyed Usage.summary singleflight under multi-reader scan
 * leases. Every catalog coordination uses published Deferred signals, never a
 * sleep race. The DB is disposable; no live app/DB is touched.
 */
import { afterAll, describe, expect, it } from "bun:test"
import path from "node:path"
import { sql } from "drizzle-orm"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Ref } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { UsageRevision } from "@opencode-ai/core/usage/revision"
import { Usage } from "@/usage/usage"
import { tmpdir } from "../fixture/fixture"

const BASE = 1_700_000_000_000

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

const tmp = await tmpdir()
const dbPath = path.join(tmp.path, "summary-singleflight.db")
afterAll(async () => {
  await tmp[Symbol.asyncDispose]()
})

await Effect.runPromise(
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`
      INSERT INTO usage_record (
        message_id, session_id, provider_id, model_id, agent, mode,
        created_at, completed_at, cost_usd,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens
      ) VALUES
        ('sf-m1', 'sf-s1', 'anthropic', 'claude-3.5', 'build', 'primary', ${BASE}, ${BASE + 1_000}, 0.003, 100, 0, 0, 50, 0),
        ('sf-m2', 'sf-s1', 'anthropic', 'claude-3.5', 'build', 'primary', ${BASE + 60_000}, ${BASE + 70_000}, 0.002, 50, 150, 30, 80, 20),
        ('sf-m3', 'sf-s2', 'anthropic', 'claude-3.5', 'build', 'primary', ${BASE + 3_600_000}, ${BASE + 3_601_000}, NULL, 200, 100, 0, 40, 0)
    `)
  }).pipe(Effect.provide(Database.layerFromPath(dbPath))),
)

const reads = await Effect.runPromise(Ref.make(0))
const failNext = await Effect.runPromise(Ref.make(false))
const delayMs = await Effect.runPromise(Ref.make(0))
const barrierArmed = await Effect.runPromise(Ref.make(false))
const gateArmed = await Effect.runPromise(Ref.make(false))
const blank = await Effect.runPromise(Deferred.make<void>())
const startedRef = await Effect.runPromise(Ref.make(blank))
const releaseRef = await Effect.runPromise(Ref.make(blank))
const barrierRef = await Effect.runPromise(Ref.make(blank))

const catalogLayer = Layer.succeed(
  ModelsDev.Service,
  ModelsDev.Service.of({
    getCached: () => Effect.succeed({}),
    getForSelectedProvider: () => Effect.succeed(CATALOG),
    getDecisionModels: () => Effect.succeed({}),
    refresh: () => Effect.void,
    get: () =>
      Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(reads, (n) => n + 1)
        yield* Deferred.succeed(yield* Ref.get(startedRef), undefined)
        if (yield* Ref.get(failNext)) return yield* Effect.die(new Error("catalog-down"))
        const delay = yield* Ref.get(delayMs)
        if (delay > 0) yield* Effect.sleep(`${delay} millis`)
        if (yield* Ref.get(barrierArmed)) {
          const barrier = yield* Ref.get(barrierRef)
          if (count >= 2) yield* Deferred.succeed(barrier, undefined)
          yield* Deferred.await(barrier).pipe(Effect.timeoutOption("5 seconds"))
        }
        if (yield* Ref.get(gateArmed)) yield* Deferred.await(yield* Ref.get(releaseRef))
        return CATALOG
      }),
  }),
)

const usageLayer = LayerNode.compile(Usage.node, [
  [Database.node, Database.layerFromPath(dbPath)],
  [ModelsDev.node, catalogLayer],
])

type Config = {
  readonly fail?: boolean
  readonly delay?: number
  readonly barrier?: boolean
  readonly gate?: boolean
}

async function configure(config: Config = {}) {
  const [started, release, barrier] = await Promise.all([
    Effect.runPromise(Deferred.make<void>()),
    Effect.runPromise(Deferred.make<void>()),
    Effect.runPromise(Deferred.make<void>()),
  ])
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Ref.set(startedRef, started)
      yield* Ref.set(releaseRef, release)
      yield* Ref.set(barrierRef, barrier)
      yield* Ref.set(reads, 0)
      yield* Ref.set(failNext, config.fail ?? false)
      yield* Ref.set(delayMs, config.delay ?? 0)
      yield* Ref.set(barrierArmed, config.barrier ?? false)
      yield* Ref.set(gateArmed, config.gate ?? false)
      Usage.resetUsageSummaryCache()
    }),
  )
  return { started, release, barrier }
}

const request = (offset = 0) => ({
  since: BASE + 1_000 + offset,
  until: BASE + 8_002_345 + offset,
  resolution: "hour" as const,
  projectID: null,
})

const run = <A, E>(effect: Effect.Effect<A, E, Usage.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(usageLayer)))

const summary = (offset = 0) =>
  Effect.flatMap(Usage.Service, (usage) => usage.summary(request(offset)))

const readCount = () => Effect.runPromise(Ref.get(reads))

describe("Usage.summary keyed singleflight", () => {
  it("coalesces 1, 12 and 48 concurrent same-key calls into one object and one cold scan", async () => {
    for (const count of [1, 12, 48]) {
      await configure()
      const summaries = await run(
        Effect.all(Array.from({ length: count }, () => summary()), { concurrency: "unbounded" }),
      )
      expect(summaries).toHaveLength(count)
      expect(summaries.every((value) => value === summaries[0])).toBe(true)
      expect(summaries[0]?.totals.messages).toBe(3)
      expect(await readCount()).toBe(1)
      const warm = await run(summary())
      expect(warm).toBe(summaries[0])
      expect(await readCount()).toBe(1)
    }
  }, 30_000)

  it("runs distinct cache keys concurrently through separate scan flights", async () => {
    const { barrier } = await configure({ barrier: true })
    const [first, second] = await run(
      Effect.all([summary(0), summary(2_000_000)], { concurrency: "unbounded" }).pipe(
        Effect.timeout("8 seconds"),
      ),
    )
    expect(first).not.toBe(second)
    expect(first?.totals.messages).toBe(3)
    expect(second?.totals.messages).toBe(1)
    expect(await readCount()).toBe(2)
    // Both catalog reads observed the same published barrier; a global lock
    // would have deadlocked until the timeout instead of releasing both.
    expect(await Effect.runPromise(Deferred.isDone(barrier))).toBe(true)
  }, 15_000)

  it("interrupting one waiter leaves the owner and sibling waiters healthy", async () => {
    const { started, release } = await configure({ gate: true })
    const results = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const usage = yield* Usage.Service
          const fibers = yield* Effect.forEach(
            [0, 1, 2],
            () => usage.summary(request()).pipe(Effect.forkScoped),
            { concurrency: "unbounded" },
          )
          yield* Deferred.await(started)
          const interrupted = yield* Effect.exit(Fiber.interrupt(fibers[0]!))
          yield* Deferred.succeed(release, undefined)
          const survivors = yield* Effect.all(
            fibers.slice(1).map((fiber) => Fiber.join(fiber)),
            { concurrency: "unbounded" },
          )
          return { interrupted, survivors }
        }),
      ),
    )
    expect(Exit.isSuccess(results.interrupted)).toBe(true)
    expect(results.survivors).toHaveLength(2)
    expect(results.survivors[0]).toBe(results.survivors[1])
    expect(results.survivors[0]?.totals.messages).toBe(3)
    expect(await readCount()).toBe(1)
  }, 15_000)

  it("removes a failed owner and lets the next caller retry", async () => {
    await configure({ fail: true })
    const failed = await run(
      Effect.flatMap(Usage.Service, (usage) => Effect.exit(usage.summary(request()))),
    )
    expect(Exit.isFailure(failed)).toBe(true)
    expect(await readCount()).toBe(1)
    await Effect.runPromise(Ref.set(failNext, false))
    const recovered = await run(summary())
    expect(recovered.totals.messages).toBe(3)
    expect(await readCount()).toBe(2)
    expect(await run(summary())).toBe(recovered)
    expect(await readCount()).toBe(2)
  }, 15_000)

  it("does not serve a cached result under a newer usage revision", async () => {
    await configure()
    const first = await run(summary())
    // A committed settlement advances the monotonic in-process revision. A
    // result cached under the old revision must not be reused as current.
    UsageRevision.advance()
    const second = await run(summary())
    expect(second.totals.messages).toBe(first.totals.messages)
    expect(second).not.toBe(first)
    expect(await readCount()).toBe(2)
  }, 15_000)

  it("returns a fresh object after the cache TTL expires", async () => {
    await configure()
    const first = await run(summary())
    await Effect.runPromise(Effect.sleep(3_100))
    const second = await run(summary())
    expect(second).not.toBe(first)
    expect(second.totals.messages).toBe(first.totals.messages)
    expect(await readCount()).toBe(2)
  }, 15_000)

  it("does not hold the SQLite lease while the model catalog is gated", async () => {
    const { started, release } = await configure({ gate: true })
    const { profile, summary: result } = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const usage = yield* Usage.Service
          const owner = yield* usage.summary(request()).pipe(Effect.forkScoped)
          yield* Deferred.await(started)
          // Force a cold modelProfile read so it must acquire the same scan lease.
          UsageRevision.advance()
          const profile = yield* usage.modelProfile().pipe(Effect.timeoutOption("2 seconds"))
          yield* Deferred.succeed(release, undefined)
          return { profile, summary: yield* Fiber.join(owner) }
        }),
      ),
    )
    expect(Option.isSome(profile)).toBe(true)
    expect(result.totals.messages).toBe(3)
  }, 15_000)
})
