/**
 * P0 OXP activity-admission attribution fixture.
 *
 * Everything here is disposable: temp file-backed WAL databases and a real
 * second Bun process that competes for SQLite's single WAL writer. No
 * production database, Electron app, sidecar, Session or approved root is
 * touched.
 *
 * The fixture separates:
 * - caller-visible beginTotal (the server's activityBegin histogram),
 * - the isolated activity transaction (permit/BEGIN/body/COMMIT),
 * - durable OXP history projection admission (EventV2 primary writer),
 * - SQLite worker queue/native-execute/delivery/permit wait,
 * - event-loop delay and GC pauses,
 * - and a controlled JS event-loop block that cannot be interrupted.
 *
 * Run with OPENFORK_SQLITE_WORKER_TIMING=1 to include worker-lane scalars.
 */
import { expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks"
import { Cause, Effect, Exit, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { sqliteWorkerTimingWindow, sqliteWorkerTimingEnabled } from "@opencode-ai/core/database/sqlite-worker-timing"
import { EventV2 } from "@opencode-ai/core/event"
import { Global } from "@opencode-ai/core/global"
import { OxpActivityIdentity } from "@/oxp/activity-identity"
import { OxpActivityRecorder } from "@/oxp/activity-recorder"
import { OxpAdmissionDiagnostics } from "@/oxp/admission-diagnostics"
import { summarizeMillis } from "../../script/runtime-bench-stats"

const fakeIdentity = Layer.succeed(
  OxpActivityIdentity.Service,
  OxpActivityIdentity.Service.of({
    pseudonymize: (correlation) =>
      Effect.succeed({
        scheme: correlation.scheme,
        digest: "digest:" + Buffer.from(correlation.scheme + "\0" + correlation.value).toString("base64url"),
        scope: correlation.scope,
      }),
  }),
)

const correlation = (value: string) => ({ scheme: "openai/session", value, scope: "conversation" }) as const

const TOOLS = [
  { tool: "read", args: { path: "src/index.ts", limit: 200 } },
  { tool: "find", args: { pattern: "TODO", limit: 100 } },
  { tool: "process", args: { action: "status", processID: "proc_bench" } },
  { tool: "patch", args: { files: [{ path: "src/index.ts", type: "update" }] } },
  { tool: "openfork_worker", args: { action: "status", workerID: "wrk_bench" } },
] as const

const writerScript = join(import.meta.dir, "oxp-activity-admission-writer.ts")
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function recorderGraph(filename: string, dir: string) {
  return AppNodeBuilder.build(
    LayerNode.group([Database.node, OxpActivity.node, OxpActivityRecorder.node]),
    [
      [Database.node, Database.layerFromPath(filename)],
      [Global.node, Global.layerWith({ config: join(dir, "config"), state: join(dir, "state") })],
      [OxpActivityIdentity.node, fakeIdentity],
    ],
  )
}

type GraphOverrides = NonNullable<Parameters<typeof AppNodeBuilder.build>[1]>

function recorderGraphWith(filename: string, dir: string, overrides: GraphOverrides) {
  return AppNodeBuilder.build(
    LayerNode.group([Database.node, OxpActivity.node, OxpActivityRecorder.node]),
    [
      [Database.node, Database.layerFromPath(filename)],
      [Global.node, Global.layerWith({ config: join(dir, "config"), state: join(dir, "state") })],
      [OxpActivityIdentity.node, fakeIdentity],
      ...overrides,
    ],
  )
}

async function withTempDb<T>(label: string, body: (filename: string, dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), `openfork-oxp-admission-${label}-`))
  const filename = join(dir, "activity.sqlite")
  try {
    return await body(filename, dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {})
  }
}

interface WriterHandle {
  readonly child: ReturnType<typeof spawn>
  readonly waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<void>
  readonly done: Promise<number | null>
  readonly output: () => string
}

function startWriter(filename: string, mode: "hold" | "loop", durationMs: number, holdMs = 60, releaseMs = 20): WriterHandle {
  const child = spawn(
    process.execPath,
    [writerScript, filename, mode, String(durationMs), String(holdMs), String(releaseMs)],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  )
  let output = ""
  let errors = ""
  const waiters: Array<() => void> = []
  child.stdout?.on("data", (chunk) => {
    output += String(chunk)
    for (const waiter of waiters.splice(0)) waiter()
  })
  child.stderr?.on("data", (chunk) => {
    errors += String(chunk)
  })
  const waitFor = async (pattern: RegExp, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs
    while (!pattern.test(output)) {
      if (Date.now() >= deadline) throw new Error(`writer readiness timeout: ${output} ${errors}`)
      await new Promise<void>((resolve) => {
        waiters.push(resolve)
        setTimeout(resolve, 25)
      })
    }
  }
  const done = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)))
  return { child, waitFor, done, output: () => output }
}

async function stopWriter(writer: WriterHandle | undefined) {
  if (!writer) return
  if (writer.child.exitCode === null) writer.child.kill()
  await Promise.race([writer.done, sleep(3_000)])
  if (writer.child.exitCode === null && writer.child.pid) {
    spawnSync("taskkill", ["/pid", String(writer.child.pid), "/T", "/F"], { stdio: "ignore" })
  }
}

function createLoopProbe() {
  const delay = monitorEventLoopDelay({ resolution: 20 })
  let gcCount = 0
  let gcTotalMs = 0
  let gcMaxMs = 0
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.entryType !== "gc") continue
      const duration = (entry as PerformanceEntry & { duration: number }).duration
      gcCount++
      gcTotalMs += duration
      gcMaxMs = Math.max(gcMaxMs, duration)
    }
  })
  try {
    observer.observe({ entryTypes: ["gc"] })
  } catch {
    // GC observation is best-effort; event-loop delay remains available.
  }
  delay.enable()
  const nsToMs = (value: number) => Math.round((value / 1e6) * 1_000) / 1_000
  return {
    reset() {
      delay.reset()
      gcCount = 0
      gcTotalMs = 0
      gcMaxMs = 0
    },
    stop() {
      delay.disable()
      observer.disconnect()
      return {
        eventLoopP50Ms: nsToMs(delay.percentile(50)),
        eventLoopP95Ms: nsToMs(delay.percentile(95)),
        eventLoopP99Ms: nsToMs(delay.percentile(99)),
        eventLoopMaxMs: nsToMs(delay.max),
        gcCount,
        gcTotalMs: Math.round(gcTotalMs * 1_000) / 1_000,
        gcMaxMs: Math.round(gcMaxMs * 1_000) / 1_000,
      }
    },
  }
}

type Outcome = "ok" | "timeout" | "unavailable" | "error"

interface Sample {
  readonly sessions: number
  readonly tool: string
  readonly elapsedMs: number
  readonly outcome: Outcome
}

function outcomeOf(exit: Exit.Exit<unknown, unknown>): Outcome {
  if (Exit.isSuccess(exit)) return "ok"
  const squash = Cause.squash(exit.cause)
  const tag =
    squash !== null && typeof squash === "object"
      ? ((squash as { _tag?: unknown })._tag ?? (squash as { constructor?: { _tag?: unknown } }).constructor?._tag)
      : undefined
  if (tag === "OXP_HISTORY_UNAVAILABLE") return "unavailable"
  if (tag === "OXP_ACTIVITY_TIMEOUT" || tag === "ActivityDeadlineExceeded") return "timeout"
  return "error"
}

async function runCalls(
  recorder: OxpActivityRecorder.Interface,
  label: string,
  sessions: number,
  rounds: number,
): Promise<Sample[]> {
  const samples: Sample[] = []
  await Promise.all(
    Array.from({ length: sessions }, (_, session) =>
      (async () => {
        for (let round = 0; round < rounds; round++) {
          const spec = TOOLS[(session + round) % TOOLS.length]!
          const input = {
            parentCorrelation: correlation(`${label}-${session}`),
            tool: spec.tool,
            args: spec.args,
          } as const
          const startedAt = performance.now()
          const exit = await Effect.runPromise(Effect.exit(recorder.begin(input)))
          samples.push({
            sessions,
            tool: spec.tool,
            elapsedMs: performance.now() - startedAt,
            outcome: outcomeOf(exit),
          })
          if (Exit.isSuccess(exit)) {
            await Effect.runPromise(
              recorder.success(exit.value, input, { output: "ok", structured: { ok: true } }),
            )
          }
        }
      })(),
    ),
  )
  return samples
}

function report(label: string, samples: readonly Sample[], phases: ReturnType<typeof OxpAdmissionDiagnostics.snapshot>) {
  const all = summarizeMillis(samples.map((sample) => sample.elapsedMs))
  const byTool = Object.fromEntries(
    [...new Set(samples.map((sample) => sample.tool))].map((tool) => [
      tool,
      summarizeMillis(samples.filter((sample) => sample.tool === tool).map((sample) => sample.elapsedMs)),
    ]),
  )
  const outcomes = samples.reduce<Record<string, number>>((counts, sample) => {
    counts[sample.outcome] = (counts[sample.outcome] ?? 0) + 1
    return counts
  }, {})
  console.info(`OXP_ADMISSION ${label} ${JSON.stringify({ samples: all, outcomes, byTool })}`)
  console.info(`OXP_PHASES ${label} ${JSON.stringify(phases.phases)}`)
  console.info(`OXP_COUNTERS ${label} ${JSON.stringify(phases.counters)}`)
  return { all, byTool, outcomes }
}

test("isolated OXP activity admission p50/p95/p99 under 1/3/6 parallel sessions", async () => {
  await withTempDb("baseline", async (filename, dir) => {
    const loop = createLoopProbe()
    const graph = recorderGraph(filename, dir)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const recorder = yield* OxpActivityRecorder.Service
          const database = yield* Database.Service
          // Warm the identity digest, activity connection, prepared statements
          // and event history projector; measurements start at steady state.
          yield* Effect.promise(() => runCalls(recorder, "warm-baseline", 3, 2))
          OxpAdmissionDiagnostics.reset()
          loop.reset()
          sqliteWorkerTimingWindow()

          const rounds: Record<number, number> = { 1: 19, 3: 9, 6: 6 }
          const results: Array<ReturnType<typeof report>> = []
          for (const sessions of [1, 3, 6] as const) {
            OxpAdmissionDiagnostics.reset()
            sqliteWorkerTimingWindow()
            const samples = yield* Effect.promise(() => runCalls(recorder, `baseline-${sessions}`, sessions, rounds[sessions]))
            const phases = OxpAdmissionDiagnostics.snapshot()
            const result = report(`baseline-sessions=${sessions}`, samples, phases)
            results.push(result)
            expect(samples.every((sample) => sample.outcome === "ok")).toBe(true)
            // The isolated activity writer is a single connection: six
            // concurrent sessions intentionally queue, so the 6-session bound
            // is a queue sanity gate, not a per-call latency target.
            expect(result.all.p95Ms).toBeLessThan(1_000)
            expect(result.all.p99Ms).toBeLessThan(1_500)
          }
          const timing = sqliteWorkerTimingWindow()
          const activityLane = timing.find((lane) => lane.lane === "activity-admission")
          console.info(`OXP_SQLITE baseline ${JSON.stringify(timing)}`)
          if (sqliteWorkerTimingEnabled() && activityLane) {
            // Native execution/delivery is not the admission cost: the worker
            // must be fast even while caller-visible scheduling varies.
            expect(activityLane.nativeExecuteP95Ms).toBeLessThanOrEqual(250)
            expect(activityLane.deliveryP95Ms).toBeLessThanOrEqual(100)
          }

          const rows = yield* database.db.all<{ id: string; count: number }>(
            "SELECT id, COUNT(*) AS count FROM oxp_invocation GROUP BY id HAVING COUNT(*) > 1",
          )
          expect(rows).toEqual([])
          const settled = yield* database.db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM oxp_invocation WHERE status = 'success'",
          )
          expect(settled?.count).toBe(6 + 19 + 27 + 36)
          console.info(`OXP_LOOP baseline ${JSON.stringify(loop.stop())}`)
        }),
      ).pipe(Effect.provide(graph)),
    )
  })
}, 120_000)

test("cross-process WAL writer: permit wait vs native SQL vs history projection", async () => {
  await withTempDb("writer", async (filename, dir) => {
    const loop = createLoopProbe()
    const graph = recorderGraph(filename, dir)
    let writer: WriterHandle | undefined
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const recorder = yield* OxpActivityRecorder.Service
            const database = yield* Database.Service
            yield* database.db.run(
              "CREATE TABLE IF NOT EXISTS oxp_admission_bench_writer (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)",
            )
            yield* database.db.run("INSERT OR IGNORE INTO oxp_admission_bench_writer (id, value) VALUES (1, 0)")
            writer = startWriter(filename, "loop", 12_000, 250, 5)
            yield* Effect.promise(() => writer!.waitFor(/READY/))
            OxpAdmissionDiagnostics.reset()
            loop.reset()
            sqliteWorkerTimingWindow()
            const samples = yield* Effect.promise(() => runCalls(recorder, "writer-6", 6, 4))
            const phases = OxpAdmissionDiagnostics.snapshot()
            const result = report("writer-6x4", samples, phases)
            const timing = sqliteWorkerTimingWindow()
            const activityLane = timing.find((lane) => lane.lane === "activity-admission")
            console.info(`OXP_SQLITE writer ${JSON.stringify(timing)}`)
            // Some calls may fail closed under a sustained writer; every
            // successful call must still be exactly one durable invocation.
            expect(samples.length).toBe(24)
            expect(result.all.p50Ms).toBeGreaterThan(0)
            if (activityLane) {
              // The interruptible admission gate is the owner of queue wait.
              // SQLite's own permit must not show the multi-second queue tail.
              expect(activityLane.permitWaitP95Ms).toBeLessThanOrEqual(250)
              expect(activityLane.nativeExecuteP95Ms).toBeLessThanOrEqual(250)
              expect(activityLane.deliveryP95Ms).toBeLessThanOrEqual(100)
            }
            if (phases.phases.historyAdmission.count > 0) {
              console.info(
                `OXP_ATTRIBUTION history-count=${phases.phases.historyAdmission.count} history-max=${phases.phases.historyAdmission.maxMs} activity-max=${phases.phases.activityTransaction.maxMs}`,
              )
            }
            const duplicates = yield* database.db.all<{ id: string; count: number }>(
              "SELECT id, COUNT(*) AS count FROM oxp_invocation GROUP BY id HAVING COUNT(*) > 1",
            )
            expect(duplicates).toEqual([])
            const rows = yield* database.db.get<{ count: number }>(
              "SELECT COUNT(*) AS count FROM oxp_invocation",
            )
            const ok = samples.filter((sample) => sample.outcome === "ok").length
            // Every successful begin inserts one durable invocation. A begin
            // that timed out after commit is an unknown outcome and may also
            // leave one row; it must never duplicate an invocation ID.
            expect(rows?.count ?? 0).toBeGreaterThanOrEqual(ok)
            expect(rows?.count ?? 0).toBeLessThanOrEqual(samples.length)
            console.info(`OXP_LOOP writer ${JSON.stringify(loop.stop())}`)
          }),
        ).pipe(Effect.provide(graph)),
      )
    } finally {
      await stopWriter(writer)
    }
  })
}, 120_000)

test("JS event-loop block delays the mandatory admission deadline without DB contention", async () => {
  const run = async (blockMs: number) => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-admission-block-"))
    try {
      const graph = recorderGraphWith(":memory:", dir, [
        [
          OxpActivity.node,
          Layer.mock(OxpActivity.Service)({
            begin: () =>
              Effect.sleep("10 seconds").pipe(
                Effect.as({
                  activityID: OxpActivitySchema.ActivityID.make("oxpa_block_probe"),
                  invocationID: OxpActivitySchema.InvocationID.make("oxpi_block_probe"),
                  activityCreated: true,
                }),
              ),
            beginUnattributed: () =>
              Effect.sleep("10 seconds").pipe(
                Effect.as({
                  activityID: OxpActivitySchema.ActivityID.make("oxpa_block_probe"),
                  invocationID: OxpActivitySchema.InvocationID.make("oxpi_block_probe"),
                  activityCreated: true,
                }),
              ),
            beginWithLinks: () =>
              Effect.sleep("10 seconds").pipe(
                Effect.as({
                  activityID: OxpActivitySchema.ActivityID.make("oxpa_block_probe"),
                  invocationID: OxpActivitySchema.InvocationID.make("oxpi_block_probe"),
                  activityCreated: true,
                }),
              ),
            runningHostRuns: () => Effect.succeed([]),
            interruptHostRun: () => Effect.succeed(0),
          }),
        ],
      ])
      return await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const recorder = yield* OxpActivityRecorder.Service
            OxpAdmissionDiagnostics.reset()
            const startedAt = performance.now()
            const pending = Effect.runPromise(
              Effect.exit(
                recorder.begin({
                  parentCorrelation: correlation("block-probe"),
                  tool: "read",
                  args: { path: "src/index.ts" },
                }),
              ),
            )
            yield* Effect.sleep("40 millis")
            if (blockMs > 0) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs)
            }
            const exit = yield* Effect.promise(() => pending)
            const elapsed = performance.now() - startedAt
            const snapshot = OxpAdmissionDiagnostics.snapshot()
            return { elapsed, exit, snapshot }
          }),
        ).pipe(Effect.provide(graph)),
      )
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {})
    }
  }

  const baseline = await run(0)
  const deadline = OxpAdmissionDiagnostics.ADMISSION_DEADLINE_MS
  const blocked = await run(deadline + 200)
  console.info(
    `OXP_DEADLINE baseline=${baseline.elapsed.toFixed(1)} blocked=${blocked.elapsed.toFixed(1)} baselineDeadline=${baseline.snapshot.deadlines.deadlineExceeded} blockedDeadline=${blocked.snapshot.deadlines.deadlineExceeded}`,
  )
  expect(Exit.isFailure(baseline.exit)).toBe(true)
  expect(Exit.isFailure(blocked.exit)).toBe(true)
  expect(baseline.elapsed).toBeGreaterThanOrEqual(deadline - 50)
  expect(baseline.elapsed).toBeLessThan(deadline + 500)
  // The admission timer cannot run while the JS loop is blocked. This is
  // scheduling delay, not DB lane latency; do not claim a hard wall-clock bound.
  expect(blocked.elapsed).toBeGreaterThan(deadline + 150)
  expect(blocked.elapsed).toBeGreaterThan(baseline.elapsed + 100)
  expect(blocked.snapshot.deadlines.deadlineExceeded).toBe(1)
}, 30_000)

test("durable OXP history projection is on the caller-visible begin path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-admission-history-"))
  try {
    const graph = recorderGraphWith(":memory:", dir, [
      [
        EventV2.node,
        Layer.mock(EventV2.Service)({
          publish: ((definition: { type: string }) =>
            definition.type.startsWith("oxpHistory") ? Effect.sleep("2 seconds") : Effect.void) as never,
        }),
      ],
    ])
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const recorder = yield* OxpActivityRecorder.Service
          OxpAdmissionDiagnostics.reset()
          const startedAt = performance.now()
          const handle = yield* recorder.begin({
            parentCorrelation: correlation("history-projection-probe"),
            tool: "read",
            args: { path: "src/index.ts" },
          })
          const elapsed = performance.now() - startedAt
          const snapshot = OxpAdmissionDiagnostics.snapshot()
          console.info(
            `OXP_HISTORY_PATH elapsed=${elapsed.toFixed(1)} historyP50=${snapshot.phases.historyAdmission.p50UpperMs} activityMax=${snapshot.phases.activityTransaction.maxMs}`,
          )
          expect(handle).toBeDefined()
          // Today the durable EventV2 history projection is awaited before the
          // tool may dispatch. Its 15s primary-lane BEGIN retry is outside the
          // activity deadline; this synthetic 2s publish proves the path.
          expect(elapsed).toBeGreaterThan(1_800)
          expect(snapshot.phases.historyAdmission.maxMs).toBeGreaterThan(1_800)
        }),
      ).pipe(Effect.provide(graph)),
    )
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {})
  }
}, 30_000)

test("a possibly committed activity side effect is never replayed after a late ambiguous outcome", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-admission-replay-"))
  try {
    let attempts = 0
    let sideEffects = 0
    const result = {
      activityID: OxpActivitySchema.ActivityID.make("oxpa_late_commit"),
      invocationID: OxpActivitySchema.InvocationID.make("oxpi_late_commit"),
      activityCreated: true,
    }
    const lateCommitted = () =>
      Effect.gen(function* () {
        attempts++
        // Model a transaction whose durable side effect is already applied
        // before its acknowledgement is lost to the optional deadline.
        sideEffects++
        yield* Effect.sleep(OxpAdmissionDiagnostics.ADMISSION_DEADLINE_MS + 200)
        return result
      })
    const graph = recorderGraphWith(":memory:", dir, [
      [
        OxpActivity.node,
        Layer.mock(OxpActivity.Service)({
          begin: lateCommitted,
          beginUnattributed: lateCommitted,
          beginWithLinks: lateCommitted,
          runningHostRuns: () => Effect.succeed([]),
          interruptHostRun: () => Effect.succeed(0),
        }),
      ],
    ])
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const recorder = yield* OxpActivityRecorder.Service
          OxpAdmissionDiagnostics.reset()
          const exit = yield* Effect.exit(
            recorder.begin({
              parentCorrelation: correlation("late-commit-probe"),
              tool: "read",
              args: { path: "src/index.ts" },
            }),
          )
          expect(Exit.isFailure(exit)).toBe(true)
          // Exactly one durable effect and exactly one attempt: no whole-
          // transaction replay after an unknown/late outcome.
          expect(attempts).toBe(1)
          expect(sideEffects).toBe(1)
          const snapshot = OxpAdmissionDiagnostics.snapshot()
          expect(snapshot.deadlines.deadlineExceeded).toBe(1)
          console.info(
            `OXP_UNKNOWN_OUTCOME attempts=${attempts} sideEffects=${sideEffects} deadline=${snapshot.deadlines.deadlineExceeded} late=${snapshot.deadlines.lateSuccess}`,
          )
        }),
      ).pipe(Effect.provide(graph)),
    )
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {})
  }
}, 30_000)

test("a writer outliving the activity lane budget fails closed with zero durable rows", async () => {
  await withTempDb("hold", async (filename, dir) => {
    const graph = recorderGraph(filename, dir)
    let writer: WriterHandle | undefined
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const recorder = yield* OxpActivityRecorder.Service
            const database = yield* Database.Service
            yield* database.db.run(
              "CREATE TABLE IF NOT EXISTS oxp_admission_bench_writer (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)",
            )
            yield* database.db.run("INSERT OR IGNORE INTO oxp_admission_bench_writer (id, value) VALUES (1, 0)")
            writer = startWriter(filename, "hold", 8_000)
            yield* Effect.promise(() => writer!.waitFor(/LOCKED/))
            OxpAdmissionDiagnostics.reset()
            const startedAt = performance.now()
            const exit = yield* Effect.exit(
              recorder.begin({
                parentCorrelation: correlation("hold-probe"),
                tool: "openfork_worker",
                args: { action: "status", workerID: "wrk_hold" },
              }),
            )
            const elapsed = performance.now() - startedAt
            expect(Exit.isFailure(exit)).toBe(true)
            const squash = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
            const tag =
              squash !== null && typeof squash === "object"
                ? ((squash as { _tag?: unknown })._tag ?? (squash as { constructor?: { _tag?: unknown } }).constructor?._tag)
                : undefined
            expect(tag).toBe("OXP_HISTORY_UNAVAILABLE")
            expect(elapsed).toBeLessThan(OxpAdmissionDiagnostics.ADMISSION_DEADLINE_MS + 1_000)
            const rows = yield* database.db.get<{ count: number }>(
              "SELECT COUNT(*) AS count FROM oxp_invocation",
            )
            expect(rows?.count).toBe(0)
            console.info(`OXP_HOLD elapsed=${elapsed.toFixed(1)} rows=${rows?.count} deadline=${OxpAdmissionDiagnostics.snapshot().deadlines.deadlineExceeded}`)
          }),
        ).pipe(Effect.provide(graph)),
      )
    } finally {
      await stopWriter(writer)
    }
  })
}, 60_000)
