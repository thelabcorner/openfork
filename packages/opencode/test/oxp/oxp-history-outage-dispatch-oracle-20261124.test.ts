/**
 * P0 OXP history-admission outage dispatch oracle.
 *
 * Runs the real production `OxpServer.Service.execute` dispatcher against a
 * disposable file-backed WAL database while a real second OS process holds or
 * cycles SQLite's single WAL writer. The fixture separates:
 *
 * - before-dispatch identity/history admission failure (tool never runs),
 * - read/find/capability discovery vs the non-admitted openfork_info status,
 * - unauthorized/invalid/unknown requests that are rejected only after
 *   mandatory admission, and mutations that must not exist after denial,
 * - late activity settlement failure, which must not rewrite a committed
 *   operation result,
 * - bounded admission phase histograms (no args/SQL/IDs) that explain where
 *   caller-visible activityBegin time went.
 *
 * No production database, installed app, sidecar, Session or approved root is
 * touched. The raw JSON report is written under the repository-local ignored
 * performance scratch root.
 *
 * Run:
 *   cd packages/opencode
 *   bun test test/oxp/oxp-history-outage-dispatch-oracle-20261124.test.ts --timeout 120000
 */
import { afterAll, beforeEach, describe, expect } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { sql } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { Global } from "@opencode-ai/core/global"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpAdmissionDiagnostics } from "@/oxp/admission-diagnostics"
import { OxpActivityRecorder } from "@/oxp/activity-recorder"
import { OxpAgentCatalog } from "@/oxp/agent-catalog"
import { OxpConfig } from "@/oxp/config"
import { OxpMcpControl } from "@/oxp/mcp-control"
import { OxpModelCatalog } from "@/oxp/model-catalog"
import { OxpRequestControl } from "@/oxp/request-control"
import { OxpRoot } from "@/oxp/root"
import { OxpServer } from "@/oxp/server"
import { OxpSessionControl } from "@/oxp/session-control"
import { OxpSystemOneControl } from "@/oxp/system-one-control"
import { OxpWorkerControl } from "@/oxp/worker-control"
import { testEffect } from "../lib/effect"

const suite = path.join(os.tmpdir(), `openfork-oxp-outage-oracle-${randomUUID()}`)
const configDir = path.join(suite, ".config")
const stateDir = path.join(suite, ".state")
const dbFile = path.join(suite, "oracle.sqlite")
const repoRoot = path.resolve(import.meta.dir, "../../../..")
const artifactDir = path.join(repoRoot, "node_modules/.cache/openfork-performance/oxp-outage-oracle")
const writerScript = path.join(import.meta.dir, "oxp-outage-oracle-writer.ts")
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const noSessionControl = Layer.succeed(
  OxpSessionControl.Service,
  OxpSessionControl.Service.of({
    pause: () => Effect.die("oracle must not enter Session runtime control"),
    resume: () => Effect.die("oracle must not enter Session runtime control"),
    abort: () => Effect.die("oracle must not enter Session runtime control"),
    archive: () => Effect.die("oracle must not enter Session runtime control"),
    unarchive: () => Effect.die("oracle must not enter Session runtime control"),
    delete: () => Effect.die("oracle must not enter Session runtime control"),
    setSelection: () => Effect.die("oracle must not enter Session runtime control"),
    steer: () => Effect.die("oracle must not enter Session runtime control"),
    send: () => Effect.die("oracle must not enter Session runtime control"),
    turn: () => Effect.die("oracle must not enter Session runtime control"),
    backgroundSubagents: () => Effect.die("oracle must not enter Session runtime control"),
    todoGet: () => Effect.die("oracle must not enter Session runtime control"),
    todoSet: () => Effect.die("oracle must not enter Session runtime control"),
    checkpoint: () => Effect.die("oracle must not enter Session runtime control"),
    goal: () => Effect.die("oracle must not enter Session runtime control"),
  }),
)
const noRequestControl = Layer.succeed(
  OxpRequestControl.Service,
  OxpRequestControl.Service.of({
    list: () => Effect.die("oracle must not enter request runtime control"),
    replyPermission: () => Effect.die("oracle must not enter request runtime control"),
    answerQuestion: () => Effect.die("oracle must not enter request runtime control"),
    rejectQuestion: () => Effect.die("oracle must not enter request runtime control"),
  }),
)
const noWorkerControl = Layer.succeed(
  OxpWorkerControl.Service,
  OxpWorkerControl.Service.of({
    resolveSelection: () => Effect.die("oracle must not enter worker runtime control"),
    start: () => Effect.die("oracle must not enter worker runtime control"),
    continue: () => Effect.die("oracle must not enter worker runtime control"),
    setSelection: () => Effect.die("oracle must not enter worker runtime control"),
    wait: () => Effect.die("oracle must not enter worker runtime control"),
    result: () => Effect.die("oracle must not enter worker runtime control"),
    cancel: () => Effect.die("oracle must not enter worker runtime control"),
    batchStart: () => Effect.die("oracle must not enter worker runtime control"),
    batchContinue: () => Effect.die("oracle must not enter worker runtime control"),
    batchWait: () => Effect.die("oracle must not enter worker runtime control"),
    batchCancel: () => Effect.die("oracle must not enter worker runtime control"),
  }),
)
const noMcpControl = Layer.succeed(
  OxpMcpControl.Service,
  OxpMcpControl.Service.of({
    status: () => Effect.die("oracle must not enter native MCP runtime"),
    activate: () => Effect.die("oracle must not enter native MCP runtime"),
    release: () => Effect.die("oracle must not enter native MCP runtime"),
    list: () => Effect.die("oracle must not enter native MCP runtime"),
    call: () => Effect.die("oracle must not enter native MCP runtime"),
  }),
)
const noAgentCatalog = Layer.succeed(
  OxpAgentCatalog.Service,
  OxpAgentCatalog.Service.of({
    list: () => Effect.die("oracle must not enter workspace agent catalog"),
  }),
)
const noModelCatalog = Layer.succeed(
  OxpModelCatalog.Service,
  OxpModelCatalog.Service.of({
    list: () => Effect.die("oracle must not enter workspace model catalog"),
  }),
)
const noSystemOneControl = Layer.succeed(
  OxpSystemOneControl.Service,
  OxpSystemOneControl.Service.of({
    infer: () => Effect.die("oracle must not enter System One runtime control"),
  }),
)

type Overrides = NonNullable<Parameters<typeof AppNodeBuilder.build>[1]>

function buildLayer(overrides: Overrides = []) {
  return AppNodeBuilder.build(
    LayerNode.group([
      CrossSpawnSpawner.node,
      OxpServer.node,
      OxpRoot.node,
      OxpConfig.node,
      OxpActivity.node,
      OxpActivityInspection.node,
      OxpHistoryProjector.node,
      Database.node,
    ]),
    [
      [Global.node, Global.layerWith({ config: configDir, state: stateDir })],
      [Database.node, Database.layerFromPath(dbFile)],
      [OxpSessionControl.node, noSessionControl],
      [OxpRequestControl.node, noRequestControl],
      [OxpWorkerControl.node, noWorkerControl],
      [OxpMcpControl.node, noMcpControl],
      [OxpAgentCatalog.node, noAgentCatalog],
      [OxpModelCatalog.node, noModelCatalog],
      [OxpSystemOneControl.node, noSystemOneControl],
      ...overrides,
    ],
  )
}

const it = testEffect(buildLayer())

const settlementState = { successCalls: 0, failureCalls: 0 }
const failingSettlementRecorder = Layer.succeed(
  OxpActivityRecorder.Service,
  OxpActivityRecorder.Service.of({
    begin: () => Effect.succeed(undefined),
    registerSession: () => Effect.succeed({ persisted: false }),
    success: () =>
      Effect.sync(() => {
        settlementState.successCalls++
      }).pipe(Effect.andThen(Effect.die(new Error("forced late settlement failure")))),
    failure: () =>
      Effect.sync(() => {
        settlementState.failureCalls++
      }).pipe(Effect.andThen(Effect.die(new Error("forced late failure settlement")))),
    resolveSession: () => Effect.succeed(undefined),
  }),
)
const itSettlement = testEffect(buildLayer([[OxpActivityRecorder.node, failingSettlementRecorder]]))

beforeEach(async () => {
  await fs.rm(suite, { recursive: true, force: true })
  await fs.mkdir(configDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })
})
afterAll(async () => {
  await fs.rm(suite, { recursive: true, force: true }).catch(() => {})
  await fs.mkdir(artifactDir, { recursive: true })
  await fs.writeFile(path.join(artifactDir, "report.json"), JSON.stringify(report, null, 2))
  console.log(`[oxp-outage-oracle] report: ${path.join(artifactDir, "report.json")}`)
})

interface WriterHandle {
  readonly child: ReturnType<typeof spawn>
  readonly waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<void>
  readonly done: Promise<number | null>
  readonly output: () => string
}

function startWriter(filename: string, mode: "hold" | "loop", durationMs: number, holdMs = 60, releaseMs = 20): WriterHandle {
  const child = spawn(process.execPath, [writerScript, filename, mode, String(durationMs), String(holdMs), String(releaseMs)], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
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

const setup = Effect.fn("OutageOracle.setup")(function* () {
  const config = yield* OxpConfig.Service
  const roots = yield* OxpRoot.Service
  const server = yield* OxpServer.Service
  const database = yield* Database.Service
  const rootDir = path.join(suite, "workspace")
  yield* Effect.promise(() => fs.mkdir(rootDir, { recursive: true }))
  yield* Effect.promise(() => fs.writeFile(path.join(rootDir, "hello.txt"), "hello outage oracle\n"))
  yield* Effect.promise(() => fs.writeFile(path.join(suite, "outside.txt"), "outside workspace secret\n"))
  const root = yield* roots.approve(rootDir)
  yield* config.setEnabled(true)
  yield* config.setGrant({ read: true, write: true })
  yield* database.db
    .run(sql`CREATE TABLE IF NOT EXISTS oxp_admission_bench_writer (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)`)
  yield* database.db.run(sql`INSERT OR IGNORE INTO oxp_admission_bench_writer (id,value) VALUES (1,0)`)
  return { config, roots, server, database, root, rootDir, filename: database.filename }
})

type InvokeResult = {
  label: string
  name: string
  elapsedMs: number
  isError: boolean
  code?: string
  mutation?: unknown
  hasAfterResponse: boolean
  text: string
}

async function invoke(
  server: OxpServer.Interface,
  label: string,
  name: string,
  args: unknown,
): Promise<InvokeResult> {
  const startedAt = performance.now()
  const executed = await server.execute(name, args, undefined, new AbortController().signal)
  const elapsedMs = performance.now() - startedAt
  const structured = executed.result.structuredContent as Record<string, unknown> | undefined
  const error = structured?.error as Record<string, unknown> | undefined
  return {
    label,
    name,
    elapsedMs: Math.round(elapsedMs * 1000) / 1000,
    isError: executed.result.isError === true,
    ...(typeof error?.code === "string" ? { code: error.code } : {}),
    ...(structured?.mutation === undefined ? {} : { mutation: structured.mutation }),
    hasAfterResponse: executed.afterResponse !== undefined,
    text: executed.result.content
      .filter((item): item is { type: "text"; text: string } => item.type === "text")
      .map((item) => item.text)
      .join("\n"),
  }
}

const report: {
  benchmark: string
  generatedAt: string
  sourceHashes: Record<string, string>
  boundaries: InvokeResult[]
  batches: unknown[]
  phaseSnapshot: unknown
  diagnosticsSurface: unknown
  settlement: unknown
  environment: unknown
} = {
  benchmark: "oxp-history-outage-dispatch-oracle",
  generatedAt: new Date().toISOString(),
  sourceHashes: {},
  boundaries: [],
  batches: [],
  phaseSnapshot: undefined,
  diagnosticsSurface: undefined,
  settlement: undefined,
  environment: undefined,
}

function hashSource(relative: string) {
  try {
    return createHash("sha256").update(readFileSync(path.join(repoRoot, relative))).digest("hex").slice(0, 16)
  } catch {
    return "unavailable"
  }
}

report.sourceHashes = {
  "packages/opencode/src/oxp/server.ts": hashSource("packages/opencode/src/oxp/server.ts"),
  "packages/opencode/src/oxp/activity-recorder.ts": hashSource("packages/opencode/src/oxp/activity-recorder.ts"),
  "packages/opencode/src/oxp/admission-diagnostics.ts": hashSource("packages/opencode/src/oxp/admission-diagnostics.ts"),
  "packages/core/src/oxp-activity/activity.ts": hashSource("packages/core/src/oxp-activity/activity.ts"),
  "packages/core/src/oxp-activity/history-recorder.ts": hashSource("packages/core/src/oxp-activity/history-recorder.ts"),
}

const signal = () => new AbortController().signal
const readArgs = (rootID: string) => ({ rootID, path: "hello.txt" })
const capabilityCallArgs = (rootID: string) => ({
  action: "call",
  capability: "read",
  rootID,
  args: { path: "hello.txt" },
})

/** The admission snapshot is aggregate-only: every leaf must be a finite number. */
function assertNumericLeaves(value: unknown): void {
  if (typeof value === "number") {
    expect(Number.isFinite(value)).toBe(true)
    expect(value).toBeGreaterThanOrEqual(0)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNumericLeaves(item)
    return
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      expect(["__proto__", "constructor", "prototype"]).not.toContain(key)
      assertNumericLeaves(item)
    }
    return
  }
  throw new Error(`admission diagnostics exposed a non-numeric leaf: ${typeof value}`)
}

describe("OXP history-admission outage oracle", () => {
  it.live(
    "mandatory admission is independent of a held optional connection permit",
    () => Effect.gen(function* () {
      const ctx = yield* setup()
      const activity = yield* OxpActivity.Service
      const optional = yield* ctx.database.activityDb!()
      const mandatory = yield* ctx.database.activityAdmissionDb!()
      expect(optional).not.toBe(mandatory)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      // Deferred read transaction owns ONLY the optional connection permit,
      // not SQLite's WAL writer. This distinguishes lane isolation from a
      // larger timeout. Mandatory begin must finish while this is held.
      const blocked = yield* optional.transaction((tx) => Effect.gen(function* () {
        yield* tx.get("SELECT value FROM oxp_admission_bench_writer WHERE id = 1")
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
      }), { behavior: "deferred" }).pipe(Effect.forkChild)
      try {
        yield* Deferred.await(entered)
        const admitted = yield* activity.beginUnattributed({
          hostRunID: "optional-lane-isolation-fixture", tool: "read", plane: "augmentation",
        }).pipe(Effect.timeout("2 seconds"))
        const row = yield* ctx.database.readDb.get<{ id: string }>(sql`SELECT id FROM oxp_invocation WHERE id = ${admitted.invocationID}`)
        expect(row?.id).toBe(admitted.invocationID)
        expect(yield* Deferred.isDone(release)).toBe(false)
      } finally {
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(blocked)
      }
    }),
    { timeout: 15_000 },
  )

  it.live(
    "transient WAL writer contention recovers without losing or replaying admitted operations",
    () => Effect.gen(function* () {
      const ctx = yield* setup()
      const writer = startWriter(ctx.filename, "hold", 1_200)
      try {
        yield* Effect.promise(() => writer.waitFor(/LOCKED/))
        const results = yield* Effect.promise(() => Promise.all([
          invoke(ctx.server, "transient-read", "read", readArgs(ctx.root.id)),
          invoke(ctx.server, "transient-write", "write", {
            rootID: ctx.root.id, path: "transient.txt", content: "exactly one write\n",
          }),
        ]))
        expect(results.map((result) => result.isError)).toEqual([false, false])
        expect(results[0]!.text).toContain("hello outage oracle")
        expect(results[1]!.mutation).toMatchObject({ attempted: true, committed: true })
        expect(yield* Effect.promise(() => fs.readFile(path.join(ctx.rootDir, "transient.txt"), "utf8"))).toBe("exactly one write\n")
        const rows = yield* ctx.database.readDb.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation")
        expect(rows?.count).toBe(2)
        const admitted = yield* ctx.database.readDb.get<{ count: number }>("SELECT COUNT(*) AS count FROM event WHERE type LIKE 'oxpHistory.invocation.admitted%'")
        expect(admitted?.count).toBe(2)
        const settled = yield* ctx.database.readDb.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_history_payload WHERE admitted_seq IS NOT NULL AND settled_seq IS NOT NULL")
        expect(settled?.count).toBe(2)
      } finally {
        yield* Effect.promise(() => stopWriter(writer))
      }
    }),
    { timeout: 30_000 },
  )

  it.live(
    "held WAL writer fails every admitted OXP operation before dispatch while non-admitted status stays available",
    () =>
      Effect.gen(function* () {
        const ctx = yield* setup()
        expect(ctx.filename).not.toBe(":memory:")
        OxpAdmissionDiagnostics.reset()
        const rssBefore = process.memoryUsage().rss
        const cpuBefore = process.cpuUsage()
        const writer = startWriter(ctx.filename, "hold", 8_000)
        try {
          yield* Effect.promise(() => writer.waitFor(/LOCKED/))
          const probes = [
            ["read-direct", "read", readArgs(ctx.root.id)],
            ["find-direct", "find", { rootID: ctx.root.id, grep: "hello" }],
            ["capability-list", "capability", { action: "list" }],
            ["capability-describe", "capability", { action: "describe", capability: "read" }],
            ["capability-call-read", "capability", capabilityCallArgs(ctx.root.id)],
            ["auth-escape-read", "read", { rootID: ctx.root.id, path: "../outside.txt" }],
            ["invalid-read", "read", { rootID: ctx.root.id }],
            ["unknown-tool", "oxp_definitely_unknown", {}],
            ["write-mutation", "write", { rootID: ctx.root.id, path: "blocked.txt", content: "must-not-exist" }],
            ["info-status", "openfork_info", { action: "status" }],
            ["info-diagnostics", "openfork_info", { action: "diagnostics" }],
            ["info-direct-diagnostics", "openfork_diagnostics", {}],
          ] as const
          const results = yield* Effect.promise(() =>
            Promise.all(probes.map(([label, name, args]) => invoke(ctx.server, label, name, args))),
          )
          const status = results.find((result) => result.label === "info-status")!
          const diagnostics = results.find((result) => result.label === "info-diagnostics")!
          const directDiagnostics = results.find((result) => result.label === "info-direct-diagnostics")!
          expect(status.isError).toBe(false)
          expect(status.text).toContain("schemaFingerprint")
          expect(diagnostics.isError).toBe(false)
          expect(directDiagnostics.isError).toBe(false)
          expect(diagnostics.elapsedMs).toBeLessThan(1_800)
          expect(directDiagnostics.elapsedMs).toBeLessThan(1_800)

          for (const result of results) {
            if (result.label.startsWith("info-")) continue
            expect(["OXP_HISTORY_UNAVAILABLE", "OXP_ACTIVITY_TIMEOUT"]).toContain(result.code ?? "missing-error-code")
            expect(existsSync(path.join(ctx.rootDir, "blocked.txt"))).toBe(false)
            expect(result.text).not.toContain("outside workspace secret")
          }

          const snapshot = OxpAdmissionDiagnostics.snapshot()
          expect(Object.keys(snapshot).sort()).toEqual(["counters", "deadlines", "phases"])
          expect(Object.keys(snapshot.phases).sort()).toEqual([
            "activityTransaction",
            "beginTotal",
            "historyAdmission",
            "links",
            "prepare",
            "settleTotal",
          ])
          expect(snapshot.counters.beginCalls).toBeGreaterThan(0)
          expect(diagnostics.text).toContain("latency")
          expect(diagnostics.text).toContain("admissionPhases")
          expect(directDiagnostics.text).toContain("admissionPhases")
          const diagnosticsPayload = JSON.parse(diagnostics.text) as {
            admissionPhases: {
              phases: Record<string, unknown>
              counters: Record<string, number>
              deadlines: { admissionDeadlineMs: number; lateSuccess: number; deadlineExceeded: number }
            }
          }
          expect(Object.keys(diagnosticsPayload.admissionPhases).sort()).toEqual(["counters", "deadlines", "phases"])
          expect(Object.keys(diagnosticsPayload.admissionPhases.phases).sort()).toEqual([
            "activityTransaction",
            "beginTotal",
            "historyAdmission",
            "links",
            "prepare",
            "settleTotal",
          ])
          expect(Object.keys(diagnosticsPayload.admissionPhases.counters).sort()).toEqual([
            "admissionFailure",
            "beginCalls",
            "beginFailure",
            "beginSuccess",
            "deadlineExceeded",
            "historyFailure",
            "lateSuccess",
            "linkFailure",
            "settleCalls",
            "settleFailure",
          ])
          expect(diagnosticsPayload.admissionPhases.deadlines.admissionDeadlineMs).toBe(OxpAdmissionDiagnostics.ADMISSION_DEADLINE_MS)
          const histogramKeys = ["count", "meanMs", "p50UpperMs", "p95UpperMs", "p99UpperMs", "maxMs"]
          for (const value of Object.values(diagnosticsPayload.admissionPhases.phases)) {
            const histogram = value as Record<string, unknown>
            for (const key of Object.keys(histogram)) expect(histogramKeys).toContain(key)
            for (const key of histogramKeys) {
              const scalar = histogram[key]
              if (scalar === undefined) continue
              expect(Number.isFinite(scalar)).toBe(true)
              expect(scalar as number).toBeGreaterThanOrEqual(0)
            }
          }
          for (const value of Object.values(diagnosticsPayload.admissionPhases.counters)) {
            expect(Number.isSafeInteger(value)).toBe(true)
            expect(value).toBeGreaterThanOrEqual(0)
          }
          for (const value of Object.values(diagnosticsPayload.admissionPhases.deadlines)) {
            expect(Number.isFinite(value)).toBe(true)
            expect(value as number).toBeGreaterThanOrEqual(0)
          }
          const expectedDiagnosticsKeys = [
            "admissionPhases",
            "capacity",
            "incidents",
            "latency",
            "note",
            "parentToolObservation",
            "retained",
            "sqlitePermitOwners",
          ].sort()
          expect(Object.keys(JSON.parse(diagnostics.text)).sort()).toEqual(expectedDiagnosticsKeys)
          expect(Object.keys(JSON.parse(directDiagnostics.text)).sort()).toEqual(expectedDiagnosticsKeys)
          expect(status.text).not.toContain("admissionPhases")
          assertNumericLeaves(diagnosticsPayload.admissionPhases)
          const admissionText = JSON.stringify(diagnosticsPayload.admissionPhases)
          expect(admissionText).not.toMatch(/__proto__|constructor|prototype|historyCommit|receipt|committed/i)
          expect(admissionText).not.toMatch(/ses_[A-Za-z0-9]|msg_[A-Za-z0-9]|prt_[A-Za-z0-9]|wrk_[A-Za-z0-9]/)
          expect(admissionText).not.toContain(ctx.rootDir)
          expect(admissionText).not.toContain("hello outage oracle")
          report.diagnosticsSurface = {
            current: [
              "incidents",
              "capacity",
              "retained",
              "latency",
              "parentToolObservation",
              "admissionPhases",
              "note",
            ],
            exposed: {
              field: "admissionPhases",
              source: "OxpAdmissionDiagnostics.snapshot()",
              surfaces: ["openfork_info action=diagnostics", "openfork_diagnostics"],
              phases: [
                "prepare",
                "activityTransaction",
                "links",
                "historyAdmission",
                "beginTotal",
                "settleTotal",
              ],
              counters: [
                "beginCalls",
                "beginSuccess",
                "beginFailure",
                "admissionFailure",
                "linkFailure",
                "historyFailure",
                "settleCalls",
                "settleFailure",
                "deadlineExceeded",
                "lateSuccess",
              ],
              deadlines: ["admissionDeadlineMs", "optionalWriteDeadlineMs", "lateSuccess", "deadlineExceeded"],
              cardinality: "fixed",
              forbidden: ["args", "SQL", "paths", "Session/message IDs", "tool names"],
              noNewPermission: true,
              inMemoryOnly: true,
              admissionExemptSurfaces: ["openfork_info", "openfork_diagnostics"],
            },
          }

          report.boundaries = results
          report.phaseSnapshot = snapshot
          report.environment = {
            platform: process.platform,
            arch: process.arch,
            bun: process.versions.bun,
            rssBefore,
            rssAfter: process.memoryUsage().rss,
            cpuUserMs: (process.cpuUsage(cpuBefore).user / 1000).toFixed(1),
            cpuSystemMs: (process.cpuUsage(cpuBefore).system / 1000).toFixed(1),
            writerOutput: writer.output(),
          }
        } finally {
          yield* Effect.promise(() => stopWriter(writer))
        }

        // The writer is gone: admission, dispatch, authorization and the
        // mutation gate must all return to normal, and the successful write must
        // expose its committed mutation envelope.
        const normalRead = yield* Effect.promise(() => invoke(ctx.server, "read-after", "read", readArgs(ctx.root.id)))
        expect(normalRead.isError).toBe(false)
        expect(normalRead.text).toContain("hello outage oracle")
        const described = yield* Effect.promise(() =>
          invoke(ctx.server, "capability-describe-after", "capability", { action: "describe", capability: "read" }),
        )
        expect(described.isError).toBe(false)
        const contract = (JSON.parse(described.text) as { contract: string }).contract
        const brokeredRead = yield* Effect.promise(() =>
          invoke(ctx.server, "capability-call-after", "capability", {
            action: "call",
            namespace: "openfork",
            capability: "read",
            rootID: ctx.root.id,
            contract,
            args: { path: "hello.txt" },
          }),
        )
        expect(brokeredRead.isError).toBe(false)
        expect(brokeredRead.text).toContain("hello outage oracle")
        const normalWrite = yield* Effect.promise(() =>
          invoke(ctx.server, "write-after", "write", {
            rootID: ctx.root.id,
            path: "committed.txt",
            content: "committed by oracle\n",
          }),
        )
        expect(normalWrite.isError).toBe(false)
        expect(normalWrite.mutation).toMatchObject({ attempted: true, committed: true })
        expect(yield* Effect.promise(() => fs.readFile(path.join(ctx.rootDir, "committed.txt"), "utf8"))).toBe(
          "committed by oracle\n",
        )

        // Without contention the same authority/argument/unknown requests that
        // were blocked at admission above now reach their real owners. This
        // proves the outage error is admission, not a silent authorization or
        // unknown-tool success/failure.
        const denied = yield* Effect.promise(() =>
          invoke(ctx.server, "auth-escape-after", "read", { rootID: ctx.root.id, path: "../outside.txt" }),
        )
        expect(denied.isError).toBe(true)
        expect(denied.code).toBe("OXP_PATH_ESCAPE")
        expect(denied.text).not.toContain("outside workspace secret")
        const invalid = yield* Effect.promise(() =>
          invoke(ctx.server, "invalid-read-after", "read", { rootID: ctx.root.id }),
        )
        expect(invalid.isError).toBe(true)
        expect(invalid.code).toBe("OXP_INVALID_ARGUMENT")
        const unknown = yield* Effect.promise(() =>
          invoke(ctx.server, "unknown-after", "oxp_definitely_unknown", {}),
        )
        expect(unknown.isError).toBe(true)
        expect(unknown.code).toBe("OXP_NOT_FOUND")

        report.boundaries = [
          ...report.boundaries,
          normalRead,
          brokeredRead,
          normalWrite,
          denied,
          invalid,
          unknown,
        ]
      }),
    { timeout: 60_000 },
  )

  it.live(
    "1/3/6 concurrent clients fail closed under cyclic WAL contention with phase attribution and no mutation",
    () =>
      Effect.gen(function* () {
        const ctx = yield* setup()
        const batches: Array<{
          clients: number
          holdMs: number
          outcomes: Array<{ label: string; elapsedMs: number; isError: boolean; code?: string; fileExists: boolean }>
          phases: unknown
        }> = []
        for (const clients of [1, 3, 6]) {
          OxpAdmissionDiagnostics.reset()
          const writer = startWriter(ctx.filename, "loop", 1_500, 220, 8)
          try {
            yield* Effect.promise(() => writer.waitFor(/LOCKED/))
            const calls = Array.from({ length: clients }, (_, index) => {
              const file = `client-${clients}-${index}.txt`
              return invoke(ctx.server, `write-client-${clients}-${index}`, "write", {
                rootID: ctx.root.id,
                path: file,
                content: `client ${clients}/${index}\n`,
              }).then((result) => ({ result, file }))
            })
            const settled = yield* Effect.promise(() => Promise.all(calls))
            const phaseSnapshot = OxpAdmissionDiagnostics.snapshot()
            const outcomes = []
            for (const { result, file } of settled) {
              const fileExists = existsSync(path.join(ctx.rootDir, file))
              // Every rejected mutation must have no file effect; every
              // successful mutation must have its exact committed file.
              expect(fileExists).toBe(!result.isError)
              if (!result.isError) expect(result.mutation).toMatchObject({ attempted: true, committed: true })
              else expect(["OXP_HISTORY_UNAVAILABLE", "OXP_ACTIVITY_TIMEOUT"]).toContain(result.code ?? "missing-error-code")
              outcomes.push({
                label: result.label,
                elapsedMs: result.elapsedMs,
                isError: result.isError,
                ...(result.code ? { code: result.code } : {}),
                fileExists,
              })
            }
            batches.push({ clients, holdMs: 220, outcomes, phases: phaseSnapshot })
          } finally {
            yield* Effect.promise(() => stopWriter(writer))
          }
        }
        expect(batches.map((batch) => batch.clients)).toEqual([1, 3, 6])
        expect(batches.every((batch) => batch.outcomes.length === batch.clients)).toBe(true)
        report.batches = batches
        report.phaseSnapshot = OxpAdmissionDiagnostics.snapshot()
      }),
    { timeout: 60_000 },
  )

  itSettlement.live(
    "late activity settlement failure neither rewrites a committed mutation nor masks the original operation error",
    () =>
      Effect.gen(function* () {
        const ctx = yield* setup()
        settlementState.successCalls = 0
        settlementState.failureCalls = 0
        const read = yield* Effect.promise(() => invoke(ctx.server, "stub-read", "read", readArgs(ctx.root.id)))
        expect(read.isError).toBe(false)
        expect(read.text).toContain("hello outage oracle")
        expect(settlementState.successCalls).toBe(1)

        const write = yield* Effect.promise(() =>
          invoke(ctx.server, "stub-write", "write", {
            rootID: ctx.root.id,
            path: "settlement-still-committed.txt",
            content: "committed despite settlement failure\n",
          }),
        )
        expect(write.isError).toBe(false)
        expect(write.mutation).toMatchObject({ attempted: true, committed: true })
        expect(yield* Effect.promise(() => fs.readFile(path.join(ctx.rootDir, "settlement-still-committed.txt"), "utf8"))).toBe(
          "committed despite settlement failure\n",
        )
        expect(settlementState.successCalls).toBe(2)

        const invalid = yield* Effect.promise(() =>
          invoke(ctx.server, "stub-invalid", "read", { rootID: ctx.root.id, path: "missing.txt" }),
        )
        expect(invalid.isError).toBe(true)
        expect(invalid.code).toBe("OXP_NOT_FOUND")
        expect(settlementState.failureCalls).toBe(1)
        report.settlement = {
          successCalls: settlementState.successCalls,
          failureCalls: settlementState.failureCalls,
          readSuccessDespiteSettlementDefect: !read.isError,
          mutationCommittedDespiteSettlementDefect: write.mutation,
          originalErrorPreserved: invalid.code,
        }
      }),
    { timeout: 60_000 },
  )
})
