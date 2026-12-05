/**
 * Explicit opt-in, disposable end-to-end latency/resource benchmark for real V1
 * Sessions, the local HTTP server, ACP prompt completion, SQLite worker timing,
 * GC/event-loop behavior, ChunkDB worker pools, and instance residency.
 *
 * Safety model:
 * - This file never imports an OpenFork module before the child process has
 *   replaced every config/data/cache/state/temp root and OPENCODE_DB with paths
 *   inside a fresh system-temp directory.
 * - It never talks to the installed Electron app, its sidecar, or its database.
 * - Scenarios run in an isolated child process with a loopback fake provider.
 * - Telemetry is scalar-only and validated before every JSONL append.
 *
 * Run from packages/opencode:
 *   bun script/bench-runtime-latency.ts
 *   bun script/bench-runtime-latency.ts --sessions 1,3,6 --history 5000,20000 --requests 20
 *   bun script/bench-runtime-latency.ts --sessions 1 --history 500 --requests 3 --memory-budget-mib 1024
 *
 * The supervisor prints a JSON report. It never claims installed-Electron p95.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { spawnSync } from "node:child_process"
import type { OpencodeClient } from "@opencode-ai/sdk/v2"
import type { PromptRequest, SessionNotification } from "@agentclientprotocol/sdk"
import type { Effect as EffectType } from "effect"
import type { v1DrainResidencyStats } from "../src/session/v1-drain-residency"
import {
  allGatesPassed,
  failedGates,
  gate,
  summarizeMillis,
  summarizeNumbers,
  summaryDelta,
  type BenchmarkGate,
  type MillisecondSummary,
} from "./runtime-bench-stats"
import {
  appendTelemetry,
  assertTelemetryRecord,
  memoryRecord,
  newRunID,
  PHASE,
  RUNTIME_BENCH_TELEMETRY_VERSION,
  type TelemetryRecord,
} from "./runtime-bench-telemetry"

type Mode = "supervisor" | "child"
type Options = {
  mode: Mode
  sessions: number[]
  histories: number[]
  requests: number
  acpRequests: number
  promptTimeoutMs: number
  requestTimeoutMs: number
  holdMs: number
  childTimeoutMs: number
  memoryBudgetMiB: number
  maxAcpUsageMessagesCalls: number
  componentPayloads: number[]
  skipComponent: boolean
  skipAcp: boolean
  skipWorking: boolean
  keepTemp: boolean
  root?: string
  jsonl?: string
  out?: string
  compare?: string
  sessionsOverride?: number
  historyOverride?: number
}

const MiB = 1024 * 1024
const DEFAULT_SESSIONS = [1, 3, 6]
const DEFAULT_HISTORIES = [5_000, 20_000]
const DEFAULT_COMPONENT_PAYLOADS = [262_144, 1_048_576, 4_194_304]
const FAMILIES = [
  "health",
  "session.list",
  "session.get",
  "session.message",
  "session.open",
  "session.timeline",
  "agent.list",
] as const
type Family = (typeof FAMILIES)[number]

type LlmHit = { body: Record<string, unknown>; receivedAt: number }
type LlmService = {
  url: string
  pushMatch: (match: (hit: LlmHit) => boolean, ...input: unknown[]) => EffectType.Effect<void, never, never>
  hits: EffectType.Effect<LlmHit[], never, never>
}

function parseList(value: string | undefined, fallback: number[], label: string) {
  if (!value) return fallback
  const parsed = value.split(",").map((item) => Number(item.trim()))
  if (parsed.some((item) => !Number.isSafeInteger(item) || item < 1)) throw new Error(`invalid ${label}`)
  return parsed
}

function parseArgs(argv: string[]): Options {
  const get = (name: string) => {
    const index = argv.indexOf(`--${name}`)
    if (index === -1) return undefined
    return argv[index + 1]
  }
  const has = (name: string) => argv.includes(`--${name}`)
  const number = (name: string, fallback: number) => {
    const raw = get(name)
    if (raw === undefined) return fallback
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 0) throw new Error(`invalid --${name}`)
    return value
  }
  const child = has("child") || has("worker")
  return {
    mode: child ? "child" : "supervisor",
    sessions: parseList(get("sessions"), DEFAULT_SESSIONS, "session counts"),
    histories: parseList(get("history"), DEFAULT_HISTORIES, "history counts"),
    requests: Math.max(1, Math.floor(number("requests", 20))),
    acpRequests: Math.max(0, Math.floor(number("acp-requests", 3))),
    promptTimeoutMs: Math.max(1_000, number("prompt-timeout-ms", 180_000)),
    requestTimeoutMs: Math.max(1_000, number("request-timeout-ms", 60_000)),
    holdMs: Math.min(120_000, Math.floor(number("hold-ms", 0))),
    childTimeoutMs: Math.max(60_000, number("child-timeout-ms", 15 * 60_000)),
    memoryBudgetMiB: Math.max(128, number("memory-budget-mib", 4_096)),
    maxAcpUsageMessagesCalls: Math.max(0, Math.floor(number("max-acp-usage-messages-calls", 1))),
    componentPayloads: parseList(get("component-payloads"), DEFAULT_COMPONENT_PAYLOADS, "component payload sizes"),
    skipComponent: has("skip-component"),
    skipAcp: has("skip-acp"),
    skipWorking: has("skip-working"),
    keepTemp: has("keep"),
    root: get("root"),
    jsonl: get("jsonl"),
    out: get("out"),
    compare: get("compare"),
    sessionsOverride: get("sessions") ? undefined : undefined,
    historyOverride: get("history") ? undefined : undefined,
  }
}

function childArgs(options: Options, sessions: number, history: number, root: string, jsonl: string) {
  return [
    import.meta.path,
    "--child",
    "--sessions",
    String(sessions),
    "--history",
    String(history),
    "--requests",
    String(options.requests),
    "--acp-requests",
    String(options.acpRequests),
    "--prompt-timeout-ms",
    String(options.promptTimeoutMs),
    "--request-timeout-ms",
    String(options.requestTimeoutMs),
    "--hold-ms",
    String(options.holdMs),
    "--memory-budget-mib",
    String(options.memoryBudgetMiB),
    "--max-acp-usage-messages-calls",
    String(options.maxAcpUsageMessagesCalls),
    "--component-payloads",
    options.componentPayloads.join(","),
    ...(options.skipComponent ? ["--skip-component"] : []),
    ...(options.skipAcp ? ["--skip-acp"] : []),
    ...(options.skipWorking ? ["--skip-working"] : []),
    ...(options.keepTemp ? ["--keep"] : []),
    "--root",
    root,
    "--jsonl",
    jsonl,
  ]
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key === "OPENCODE_DB" ||
      key.startsWith("XDG_") ||
      key === "OPENCODE_CONFIG_DIR" ||
      key === "OPENCODE_TEST_HOME" ||
      key === "OPENCODE_SERVER_PASSWORD" ||
      key === "OPENCODE_SERVER_USERNAME" ||
      key.startsWith("OPENFORK_BENCH_") ||
      key.startsWith("OPENFORK_SQLITE_")
    ) {
      delete env[key]
    }
  }
  return env
}

function readTelemetry(path: string): TelemetryRecord[] {
  if (!existsSync(path)) return []
  const text = readFileSync(path, "utf8")
  const records: TelemetryRecord[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parsed: unknown = JSON.parse(line)
    assertTelemetryRecord(parsed)
    records.push(parsed)
  }
  return records
}

function recordList(records: TelemetryRecord[], prediction: (record: TelemetryRecord) => boolean) {
  return records.filter(prediction)
}

function scenarioStem(sessions: number, history: number) {
  return `s${sessions}_h${history}`
}

function childSummary(records: TelemetryRecord[], sessions: number, history: number) {
  const gates: BenchmarkGate[] = recordList(records, (record) => record.kind === "gate").map((record) => ({
    name: typeof record.gateName === "string" ? record.gateName : "unknown",
    ok: record.ok === true,
    ...(typeof record.observed === "number" ? { observed: record.observed } : {}),
    ...(typeof record.expected === "number" ? { expected: record.expected } : {}),
  }))
  const windows = recordList(records, (record) => record.kind === "window")
  const environment = records.find((record) => record.kind === "environment")
  const families = new Map<string, TelemetryRecord[]>()
  for (const record of windows) {
    const family = typeof record.family === "string" ? record.family : undefined
    if (!family) continue
    const key = `${String(record.phaseId)}:${family}`
    const list = families.get(key) ?? []
    list.push(record)
    families.set(key, list)
  }
  const peak = (field: "rssBytes" | "heapUsedBytes") => {
    let max = 0
    for (const record of windows) {
      const memory = record.memory
      if (!memory || typeof memory !== "object" || Array.isArray(memory)) continue
      const value = memory[field]
      if (typeof value === "number") max = Math.max(max, value)
    }
    return max
  }
  const peakEventLoopP99 = windows.reduce((max, record) => {
    const delay = record.eventLoopDelay
    if (!delay || typeof delay !== "object" || Array.isArray(delay)) return max
    return Math.max(max, typeof delay.p99Ms === "number" ? delay.p99Ms : 0)
  }, 0)
  const peakGcPause = windows.reduce((max, record) => {
    const gc = record.gc
    if (!gc || typeof gc !== "object" || Array.isArray(gc)) return max
    return Math.max(max, typeof gc.maxPauseMs === "number" ? gc.maxPauseMs : 0)
  }, 0)
  const phases = new Set(windows.map((record) => String(record.phaseId)))
  const latencies: Record<string, unknown> = {}
  for (const [key, list] of families) {
    latencies[key] = list.map((record) =>
      Object.fromEntries(
        Object.entries(record).filter(
          ([field]) => !["kind", "runId", "scenarioId", "phaseId", "family", "load", "window"].includes(field),
        ),
      ),
    )
  }
  const requestMetrics: Record<string, unknown> = {}
  const requestGroups = new Map<string, TelemetryRecord[]>()
  for (const record of records) {
    if (record.kind !== "request") continue
    const key = `${String(record.phaseId)}:${String(record.family)}${typeof record.variant === "string" ? `:${record.variant}` : ""}`
    const list = requestGroups.get(key) ?? []
    list.push(record)
    requestGroups.set(key, list)
  }
  for (const [key, list] of requestGroups) {
    const successful = list.filter(record => record.statusCode === 200)
    const numbers = (field: string) =>
      successful.flatMap((record) => {
        const value = record[field]
        return typeof value === "number" ? [value] : []
      })
    requestMetrics[key] = {
      count: list.length,
      successful: successful.length,
      statusCodes: Object.fromEntries([...new Set(list.map(record => String(record.statusCode)))].map(code => [code, list.filter(record => String(record.statusCode) === code).length])),
      latency: summarizeMillis(numbers("durationMs")),
      responseBytes: summarizeNumbers(numbers("responseBytes")),
      ...(list.some((record) => typeof record.jsonParseMs === "number")
        ? { jsonParse: summarizeMillis(numbers("jsonParseMs")) }
        : {}),
      ...(list.some((record) => typeof record.holdMs === "number")
        ? { hold: summarizeMillis(numbers("holdMs")), completionAfterRelease: summarizeMillis(numbers("completionAfterReleaseMs")) }
        : {}),
    }
  }
  return {
    scenarioId: scenarioStem(sessions, history),
    sessions,
    history,
    environment,
    phases: [...phases].sort(),
    gates,
    passed: allGatesPassed(gates),
    failedGates: failedGates(gates),
    peakRssBytes: peak("rssBytes"),
    peakHeapUsedBytes: peak("heapUsedBytes"),
    peakEventLoopP99Ms: peakEventLoopP99,
    peakGcPauseMs: peakGcPause,
    gcSupported: environment?.gcEntriesSupported === true,
    families: latencies,
    requests: requestMetrics,
  }
}

function runSupervisor(options: Options) {
  const parentRoot = mkdtempSync(join(tmpdir(), "openfork-runtime-bench-"))
  const runId = newRunID()
  const scenarios: ReturnType<typeof childSummary>[] = []
  let exitCode = 0
  try {
    for (const sessions of options.sessions) {
      for (const history of options.histories) {
        const id = scenarioStem(sessions, history)
        const childRoot = join(parentRoot, id)
        const jsonl = join(childRoot, "telemetry.jsonl")
        mkdirSync(childRoot, { recursive: true })
        const result = spawnSync(process.execPath, childArgs(options, sessions, history, childRoot, jsonl), {
          cwd: resolve(import.meta.dir, ".."),
          env: cleanEnv(),
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: options.childTimeoutMs,
          maxBuffer: 16 * MiB,
        })
        if (result.error) throw result.error
        if (result.status !== 0) {
          process.stderr.write(`scenario ${id} child exited ${result.status ?? "signal"}\n`)
          if (result.stderr) process.stderr.write(result.stderr.slice(0, 8_000))
          exitCode = 1
        }
        const records = readTelemetry(jsonl)
        if (records.length === 0) {
          process.stderr.write(`scenario ${id} emitted no scalar telemetry\n`)
          exitCode = 1
          continue
        }
        const summary = childSummary(records, sessions, history)
        if (result.status !== 0) summary.passed = false
        scenarios.push(summary)
        if (!summary.passed) {
          exitCode = 1
          process.stderr.write(`scenario ${id} failed gates: ${summary.failedGates.join(", ")}\n`)
        }
        process.stdout.write(
          `${id}: sessions=${sessions} history=${history} p95(eventLoop)=${summary.peakEventLoopP99Ms}ms rss=${Math.round(summary.peakRssBytes / MiB)}MiB gates=${summary.passed ? "pass" : "fail"}\n`,
        )
      }
    }
    const report = {
      benchmark: "openfork-disposable-runtime-latency",
      telemetryVersion: RUNTIME_BENCH_TELEMETRY_VERSION,
      runId,
      generatedAt: new Date().toISOString(),
      scenarioCount: scenarios.length,
      scenarios,
      gatesPassed: scenarios.length > 0 && scenarios.every((scenario) => scenario.passed),
      isolation: {
        disposable: true,
        temporaryRoot: true,
        productionDatabaseTouched: false,
        installedSidecarTouched: false,
        installedElectronRestarted: false,
        network: "loopback-fake-provider-only",
        scalarTelemetry: true,
        pathsInReport: false,
      },
      installedComparison: {
        available: false,
        reason: "no-installed-electron-trace",
        installedElectronP95: "unavailable",
        knownInstalledHeapCeilingMiB: 4_096,
        note: "isolated heap/GC/latency is not an installed Electron p95; compare only matched isolated runs",
      },
      comparison: undefined as unknown,
    }
    if (options.compare && existsSync(options.compare)) {
      const previous = JSON.parse(readFileSync(options.compare, "utf8")) as {
        scenarios?: { scenarioId?: string; requests?: Record<string, { latency?: MillisecondSummary }> }[]
      }
      const deltas: unknown[] = []
      for (const scenario of scenarios) {
        const old = previous.scenarios?.find((item) => item.scenarioId === scenario.scenarioId)
        if (!old?.requests) continue
        for (const [family, entry] of Object.entries(scenario.requests)) {
          const current = (entry as { latency?: MillisecondSummary }).latency
          const baseline = old.requests[family]?.latency
          if (current && baseline) deltas.push({ scenarioId: scenario.scenarioId, family, ...summaryDelta(baseline, current) })
        }
      }
      report.comparison = { reference: "isolated-prior-run", deltas }
    }
    const text = JSON.stringify(report, null, 2)
    if (options.out) writeFileSync(options.out, `${text}\n`, "utf8")
    process.stdout.write(`${text}\n`)
  } finally {
    if (!options.keepTemp) {
      try {
        rmSync(parentRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      } catch (error) {
        if (error instanceof Error) process.stderr.write(`temporary benchmark cleanup deferred\n`)
      }
    } else {
      process.stderr.write(`benchmark temp root retained\n`)
    }
  }
  process.exit(exitCode)
}

// ---------------------------------------------------------------------------
// Child process: isolated fixture and measurements
// ---------------------------------------------------------------------------

type Probe = {
  snapshot(): {
    memory: ReturnType<typeof memoryRecord>
    gc: { supported: boolean; count: number; maxPauseMs: number; totalPauseMs: number }
    eventLoopDelay: { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number }
    cpuUserMicros: number
    cpuSystemMicros: number
    drainOwners?: ReturnType<typeof v1DrainResidencyStats>
  }
  close(): void
}

function gcEntriesSupported() {
  const supported = (requirePerfHooks().PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] })
    .supportedEntryTypes
  return supported?.includes("gc") === true
}

function createProbe(ownerCounts: () => ReturnType<typeof v1DrainResidencyStats> | undefined): Probe {
  const { PerformanceObserver, monitorEventLoopDelay } = requirePerfHooks()
  const gcSupported = gcEntriesSupported()
  let gc = { count: 0, totalPauseMs: 0, maxPauseMs: 0 }
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gc.count++
      gc.totalPauseMs += entry.duration
      gc.maxPauseMs = Math.max(gc.maxPauseMs, entry.duration)
    }
  })
  try {
    observer.observe({ entryTypes: ["gc"] })
  } catch {}
  const delay = monitorEventLoopDelay({ resolution: 20 })
  delay.enable()
  let lastCpu = process.cpuUsage()
  return {
    snapshot() {
      const currentGc = gc
      gc = { count: 0, totalPauseMs: 0, maxPauseMs: 0 }
      const currentCpu = process.cpuUsage(lastCpu)
      lastCpu = process.cpuUsage()
      const drainOwners = ownerCounts()
      const nsToMs = (value: number) => (Number.isFinite(value) && value >= 0 ? Math.round(value / 1_000) / 1_000 : 0)
      const result = {
        memory: memoryRecord(process.memoryUsage()),
        gc: {
          supported: gcSupported,
          count: currentGc.count,
          maxPauseMs: Math.round(currentGc.maxPauseMs * 1_000) / 1_000,
          totalPauseMs: Math.round(currentGc.totalPauseMs * 1_000) / 1_000,
        },
        eventLoopDelay: {
          p50Ms: nsToMs(delay.percentile(50)),
          p95Ms: nsToMs(delay.percentile(95)),
          p99Ms: nsToMs(delay.percentile(99)),
          maxMs: nsToMs(delay.max),
        },
        cpuUserMicros: currentCpu.user,
        cpuSystemMicros: currentCpu.system,
        ...(drainOwners ? { drainOwners } : {}),
      }
      delay.reset()
      return result
    },
    close() {
      observer.disconnect()
      delay.disable()
    },
  }
}

function requirePerfHooks() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("node:perf_hooks") as typeof import("node:perf_hooks")
}

function makePayload(bytes: number) {
  // Deterministic low-compressibility payload, so a jumbo frame stays above
  // the decompression worker threshold and the codec actually does work.
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"
  let state = 0x9e3779b9
  const chars: string[] = []
  const count = Math.max(1, Math.ceil(bytes))
  for (let index = 0; index < count; index++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    chars.push(alphabet[(state >>> 0) % alphabet.length]!)
  }
  return JSON.stringify({ kind: "bench", blob: chars.join("") })
}

function safeHash(bytes: Uint8Array) {
  // crypto is only used for a local byte-identity assertion; the digest is not
  // included in telemetry.
  const { createHash } = require("node:crypto") as typeof import("node:crypto")
  return createHash("sha256").update(bytes).digest("hex")
}

/** Rename external counter fields so telemetry never carries a raw "error" key. */
function poolCounters(stats: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(stats).map(([key, value]) => [key.replace(/error/gi, "failure"), value]))
}

function sleep(ms: number) {
  return new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms))
}

/** Bound disposable teardown; background fibers must not strand the harness. */
async function bounded(work: Promise<unknown>, timeoutMs = 15_000) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  try {
    await Promise.race([
      work.then(() => {
        settled = true
      }),
      new Promise<void>((resolvePromise) => {
        timer = setTimeout(resolvePromise, timeoutMs)
        timer.unref?.()
      }),
    ])
  } catch {}
  if (timer) clearTimeout(timer)
  return settled
}

async function waitForHealth(url: URL, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(new URL("/global/health", url), { signal: AbortSignal.timeout(5_000) })
      if (response.ok) return
    } catch {}
    await sleep(100)
  }
  throw new Error("isolated local server did not become healthy")
}

async function childMain(options: Options) {
  const sessions = options.sessions[0]!
  const history = options.histories[0]!
  if (!Number.isSafeInteger(sessions) || sessions < 1 || sessions > 12) throw new Error("child sessions must be 1..12")
  if (!Number.isSafeInteger(history) || history < 100 || history > 100_000) throw new Error("child history must be 100..100000")
  const ownsRoot = !options.root
  const root = options.root ? resolve(options.root) : mkdtempSync(join(tmpdir(), "openfork-runtime-bench-child-"))
  const jsonl = options.jsonl ? resolve(options.jsonl) : join(root, "telemetry.jsonl")
  const runId = newRunID()
  const scenarioId = scenarioStem(sessions, history)
  for (const [key, value] of Object.entries({
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    OPENCODE_CONFIG_DIR: join(root, "config", "openfork"),
    OPENCODE_TEST_HOME: join(root, "home"),
    TMP: join(root, "tmp"),
    TEMP: join(root, "tmp"),
  })) {
    process.env[key] = value
    mkdirSync(value, { recursive: true })
  }
  process.env.OPENCODE_DB = join(root, "openfork.db")
  process.env.OPENCODE_SEAL_ENABLED = "0"
  process.env.OPENCODE_SEAL_DEDUP = "0"
  process.env.OPENCODE_SEAL_WORKERS = "0"
  process.env.OPENCODE_OPCL = "0"
  process.env.OPENCODE_LOG_LEVEL = process.env.OPENCODE_LOG_LEVEL || "ERROR"
  process.env.OPENFORK_SQLITE_WORKER_TIMING = "1"
  delete process.env.OPENCODE_SERVER_PASSWORD
  delete process.env.OPENCODE_SERVER_USERNAME
  const workspace = join(root, "workspace")
  mkdirSync(workspace, { recursive: true })
  mkdirSync(jsonl ? join(jsonl, "..") : root, { recursive: true })

  const emit = (record: TelemetryRecord) => appendTelemetry(jsonl, record)
  let drainOwnerCounts: typeof v1DrainResidencyStats | undefined
  const probe = createProbe(() => drainOwnerCounts?.())
  let listener: { url: URL; stop: (close?: boolean) => Promise<void> } | undefined
  let llmRuntime: { runPromise: <A>(effect: unknown) => Promise<A>; dispose: () => Promise<void> } | undefined
  let appDisposed = false
  let initialResidency = {
    cachedProjects: 0,
    retainedWarmupFibers: 0,
    activeCaches: 0,
    residentDirectoryValues: 0,
  }
  const gates: BenchmarkGate[] = []
  const records: TelemetryRecord[] = []
  const startedAt = performance.now()
  let phaseIndex = 0
  let currentPhase: string = PHASE.startup
  const beginPhase = (phase: string) => {
    currentPhase = phase
    phaseIndex++
    return probe.snapshot()
  }
  const emitWindow = (
    phase: string,
    family: string,
    started: number,
    resources: ReturnType<Probe["snapshot"]>,
    extra: Record<string, unknown> = {},
  ) => {
    currentPhase = phase
    const record: TelemetryRecord = {
      kind: "window",
      runId,
      scenarioId,
      phaseId: phase,
      family,
      load: { sessions, history },
      window: { index: phaseIndex++, startedAt: Math.round(started * 1000) / 1000, endedAt: Math.round(performance.now() * 1000) / 1000 },
      ...resources,
      ...extra,
    }
    assertTelemetryRecord(record)
    records.push(record)
    emit(record)
  }
  const emitGate = (name: string, ok: boolean, observed?: number, expected?: number) => {
    const item = gate(name, ok, observed, expected)
    gates.push(item)
    const record: TelemetryRecord = {
      kind: "gate",
      runId,
      scenarioId,
      phaseId: currentPhase,
      gateName: name,
      ok,
      ...(observed === undefined ? {} : { observed }),
      ...(expected === undefined ? {} : { expected }),
    }
    assertTelemetryRecord(record)
    records.push(record)
    emit(record)
  }

  try {
    const { Flag } = await import("@opencode-ai/core/flag/flag")
    const { Global } = await import("@opencode-ai/core/global")
    const rootPrefix = resolve(root) + sep
    const insideRoot = (value: string) => resolve(value).toLowerCase().startsWith(rootPrefix.toLowerCase())
    const globalPaths = [Global.Path.data, Global.Path.cache, Global.Path.config, Global.Path.state, Global.Path.tmp]
    if (Flag.OPENCODE_DB !== process.env.OPENCODE_DB || !insideRoot(Flag.OPENCODE_DB)) {
      throw new Error("refusing unisolated runtime: database path is not the benchmark temp database")
    }
    if (!globalPaths.every(insideRoot)) {
      throw new Error("refusing unisolated runtime: a global storage root escaped the benchmark temp directory")
    }
    emitGate("isolation.tempOnly", true, 1, 1)
    emitGate("isolation.productionDatabase", true, 0, 0)

    const { Effect, ManagedRuntime } = await import("effect")
    const { ProviderV2 } = await import("@opencode-ai/core/provider")
    const { ModelV2 } = await import("@opencode-ai/core/model")
    const providerID = ProviderV2.ID.make("test")
    const modelID = ModelV2.ID.make("test-model")
    const { AppRuntime } = await import("../src/effect/app-runtime")
    const { InstanceStore } = await import("../src/project/instance-store")
    const { Session } = await import("../src/session/session")
    const { Database } = await import("@opencode-ai/core/database/database")
    const { TestLLMServer, reply } = await import("../test/lib/llm-server")
    const { testProviderConfig } = await import("../test/lib/test-provider")
    const { Server } = await import("../src/server/server")
    const { sql } = await import("drizzle-orm")
    const { sqliteWorkerTimingWindow } = await import("@opencode-ai/core/database/sqlite-worker-timing")
    const { instanceStateResidencyStats } = await import("../src/project/instance-state-residency")
    const { instanceStoreResidencyStats } = await import("../src/project/instance-store-residency")
    drainOwnerCounts = (await import("../src/session/v1-drain-residency")).v1DrainResidencyStats
    const initialDrains = drainOwnerCounts()
    initialResidency = { ...instanceStoreResidencyStats(), ...instanceStateResidencyStats() }
    const { compressText, decodeValueBytesObject } = await import("@opencode-ai/core/database/json-codec")
    const { compressTextAsync, compressPoolStats, compressPoolClose } = await import("@opencode-ai/core/database/compress-pool")
    const {
      decompressValueAsync,
      decompressPoolStats,
      decompressPoolClose,
      shouldUseDecompressPool,
    } = await import("@opencode-ai/core/database/decompress-pool")
    const { createOpencodeClient } = await import("@opencode-ai/sdk/v2/client")

    llmRuntime = ManagedRuntime.make(TestLLMServer.layer) as unknown as {
      runPromise: <A>(effect: unknown) => Promise<A>
      dispose: () => Promise<void>
    }
    const llm = await llmRuntime.runPromise<LlmService>(TestLLMServer)
    const config = testProviderConfig(llm.url)
    const provider = config.provider.test
    provider.models["test-model"] = {
      ...provider.models["test-model"]!,
      limit: { context: 10_000_000, output: 16_384 },
    }
    const workspaceConfig = {
      formatter: false,
      lsp: false,
      provider: config.provider,
    }
    const { writeFileSync } = await import("node:fs")
    writeFileSync(join(workspace, "openfork.json"), JSON.stringify(workspaceConfig), "utf8")

    emit({
      kind: "environment",
      runId,
      scenarioId,
      phaseId: PHASE.startup,
      host: "bun",
      bunVersion: Bun.version,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      heapLimitBytes: (await import("node:v8")).getHeapStatistics().heap_size_limit,
      telemetryVersion: RUNTIME_BENCH_TELEMETRY_VERSION,
      sessions,
      history,
      sealWorkers: false,
      sealEnabled: false,
      opclEnabled: false,
      sqliteWorkerTiming: true,
      gcEntriesSupported: gcEntriesSupported(),
      sqliteAsyncReadWorker: process.env.OPENFORK_SQLITE_ASYNC_READ_WORKER !== "0",
      sqliteAsyncWriteWorker: process.env.OPENFORK_SQLITE_ASYNC_WORKER === "1",
      memoryBudgetMiB: options.memoryBudgetMiB,
      requestedHoldMs: options.holdMs,
      installedElectron: false,
      loopbackProvider: true,
    })

    // Create real V1 Session rows through the production service, then bulk
    // insert valid V1 Message/Part rows in one transaction. Seeding is not the
    // measured path; it exists only so reads/prompts exercise production code.
    const seedStarted = performance.now()
    const created = await AppRuntime.runPromise(
      InstanceStore.Service.use((instances) =>
        instances.provide(
          { directory: workspace },
          Effect.gen(function* () {
            const sessionService = yield* Session.Service
            const database = yield* Database.Service
            const rows: { id: string; title: string }[] = []
            for (let index = 0; index < sessions; index++) {
              const info = yield* sessionService.create({
                title: `Runtime benchmark ${index}`,
                agent: "build",
                model: { providerID, id: modelID },
              })
              rows.push({ id: info.id, title: info.title })
            }
            const acpInfo = yield* sessionService.create({
              title: "Runtime benchmark ACP",
              agent: "build",
              model: { providerID, id: modelID },
            })
            const all = [...rows, { id: acpInfo.id, title: acpInfo.title }]
            const base = Date.now() - history * 2
            for (const session of all) {
              const messageValues: ReturnType<typeof sql>[] = []
              const partValues: ReturnType<typeof sql>[] = []
              for (let index = 0; index < history; index++) {
                const messageID = `msg_bench_${session.id.slice(-8)}_${String(index).padStart(6, "0")}`
                const assistant = index % 2 === 1
                const time = base + index * 2
                const data = assistant
                  ? {
                      role: "assistant",
                      time: { created: time, completed: time + 1 },
                      parentID: `msg_bench_${session.id.slice(-8)}_${String(index - 1).padStart(6, "0")}`,
                      modelID: "test-model",
                      providerID: "test",
                      mode: "",
                      agent: "build",
                      path: { cwd: workspace, root: workspace },
                      cost: 0.001,
                      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
                      finish: "stop",
                    }
                  : {
                      role: "user",
                      time: { created: time },
                      agent: "build",
                      model: { providerID: "test", modelID: "test-model" },
                      tools: {},
                      mode: "",
                    }
                const recovery = assistant ? "assistant_closed" : "user"
                messageValues.push(
                  sql`(${messageID},${session.id},${time},${time},${JSON.stringify(data)},0,0,${recovery})`,
                )
                const partID = `prt_bench_${session.id.slice(-8)}_${String(index).padStart(6, "0")}_0`
                const large = assistant && index >= history - 3 && index % 2 === 1
                const text = large
                  ? `bench large ${index} ${"0123456789abcdef".repeat(16_384)}`
                  : `bench message ${index} ${"~".repeat(24)}`
                partValues.push(
                  sql`(${partID},${messageID},${session.id},${time},${time},${JSON.stringify({ type: "text", text })},0,0,0,0,${`bench message ${index}`})`,
                )
              }
              for (let offset = 0; offset < messageValues.length; offset += 200) {
                yield* database.db.run(
                  sql`INSERT INTO message (id,session_id,time_created,time_updated,data,context_summary,context_opaque,recovery_state) VALUES ${sql.join(messageValues.slice(offset, offset + 200), sql`, `)}`,
                )
                yield* database.db.run(
                  sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data,context_compaction,context_opaque,context_projection_version,tool_identity_version,search_text) VALUES ${sql.join(partValues.slice(offset, offset + 200), sql`, `)}`,
                )
              }
            }
            return { working: rows, acp: { id: acpInfo.id, title: acpInfo.title } }
          }),
        ),
      ),
    )
    const seedMs = performance.now() - seedStarted
    emitWindow(PHASE.seed, "all", seedStarted, probe.snapshot(), {
      seedMs: Math.round(seedMs * 1000) / 1000,
      messageRows: (sessions + 1) * history,
      sessionRows: sessions + 1,
    })

    listener = await Server.listen({ port: 0, hostname: "127.0.0.1" })
    const serverUrl = listener.url
    await waitForHealth(serverUrl, 60_000)
    const deepest = created.working.length > 0 ? created.working[created.working.length - 1]! : created.acp
    const deepestMessages = `/session/${deepest.id}/message`
    const lastAssistantID = `msg_bench_${deepest.id.slice(-8)}_${String(history - 1).padStart(6, "0")}`
    const listURL = () => {
      const query = new URLSearchParams({ directory: workspace, roots: "true", limit: "50" })
      return new URL(`/session?${query}`, serverUrl)
    }
    const agentURL = () => new URL(`/agent?directory=${encodeURIComponent(workspace)}`, serverUrl)
    let nextTimeline = 0
    const familyURLs: Record<Family, () => URL> = {
      health: () => new URL("/global/health", serverUrl),
      "session.list": listURL,
      "session.get": () => new URL(`/session/${deepest.id}`, serverUrl),
      "session.message": () => new URL(`/session/${deepest.id}/message/${lastAssistantID}`, serverUrl),
      "session.open": () => new URL(deepestMessages, serverUrl),
      // Keep legacy whole-transcript open separate from bounded V1 navigation.
      // Rotate targets across admitted sessions rather than benchmark one tab.
      "session.timeline": () => {
        const target = created.working[nextTimeline++ % created.working.length]!
        return new URL(`/session/${target.id}/message?limit=50`, serverUrl)
      },
      "agent.list": agentURL,
    }

    const requestOnce = async (family: Family, parseJson: boolean) => {
      const started = performance.now()
      const response = await fetch(familyURLs[family](), { signal: AbortSignal.timeout(options.requestTimeoutMs) })
      const bytes = new Uint8Array(await response.arrayBuffer())
      const delivered = performance.now()
      let parseMs = 0
      if (parseJson && response.ok) {
        const parseStarted = performance.now()
        JSON.parse(new TextDecoder().decode(bytes))
        parseMs = performance.now() - parseStarted
      }
      return {
        statusCode: response.status,
        durationMs: delivered - started,
        responseBytes: bytes.byteLength,
        jsonParseMs: parseMs,
        startedAt: started,
        endedAt: performance.now(),
      }
    }

    const measureFamily = async (phase: string, family: Family, count: number, parseJson = false, variant?: string) => {
      currentPhase = phase
      const windowStarted = performance.now()
      const samples: number[] = []
      const byteSamples: number[] = []
      const parseSamples: number[] = []
      let failures = 0
      for (let index = 0; index < count; index++) {
        try {
          const result = await requestOnce(family, parseJson)
          if (result.statusCode !== 200) failures++
          else {
            samples.push(result.durationMs)
            byteSamples.push(result.responseBytes)
            if (parseJson) parseSamples.push(result.jsonParseMs)
          }
          const trace: TelemetryRecord = {
            kind: "request",
            runId,
            scenarioId,
            phaseId: phase,
            family,
            index,
            ...(variant ? { variant } : {}),
            statusCode: result.statusCode,
            durationMs: Math.round(result.durationMs * 1000) / 1000,
            responseBytes: result.responseBytes,
            ...(parseJson ? { jsonParseMs: Math.round(result.jsonParseMs * 1000) / 1000 } : {}),
            startedAt: Math.round(result.startedAt * 1000) / 1000,
            endedAt: Math.round(result.endedAt * 1000) / 1000,
          }
          assertTelemetryRecord(trace)
          records.push(trace)
          emit(trace)
        } catch {
          failures++
        }
      }
      const resources = probe.snapshot()
      const record: TelemetryRecord = {
        kind: "window",
        runId,
        scenarioId,
        phaseId: phase,
        family,
        ...(variant ? { variant } : {}),
        load: { sessions, history },
        window: { index: phaseIndex++, startedAt: Math.round(windowStarted * 1000) / 1000, endedAt: Math.round(performance.now() * 1000) / 1000 },
        latency: summarizeMillis(samples),
        responseBytes: summarizeNumbers(byteSamples),
        ...(parseJson ? { jsonParse: summarizeMillis(parseSamples) } : {}),
        negative: { requestsOk: failures === 0, failures },
        ...resources,
      }
      assertTelemetryRecord(record)
      records.push(record)
      emit(record)
      emitGate(`${phase}.${family}.requestsOk`, failures === 0, failures, 0)
      emitGate(`${phase}.${family}.samples`, samples.length === count, samples.length, count)
      return { samples, failures, resources }
    }

    const assertMemory = (phase: string, resources: ReturnType<Probe["snapshot"]>) => {
      const budget = options.memoryBudgetMiB * MiB
      emitGate(`${phase}.memory.rss`, resources.memory.rssBytes <= budget, resources.memory.rssBytes, budget)
      emitGate(`${phase}.memory.heap`, resources.memory.heapUsedBytes <= budget, resources.memory.heapUsedBytes, budget)
    }

    // Idle baseline, then cold/warm HTTP reads with no working Sessions.
    const idleStarted = performance.now()
    emitWindow(PHASE.idle, "all", idleStarted, probe.snapshot(), {})
    emitGate("idle.recorded", true, 1, 1)

    const cold = await measureFamily(PHASE.requests, "session.open", 1, true, "cold")
    emitGate("open.cold.recorded", cold.samples.length === 1, cold.samples.length, 1)
    const requestsStarted = performance.now()
    for (const family of FAMILIES) {
      if (family === "session.open" || family === "session.timeline") {
        await measureFamily(PHASE.requests, family, Math.min(12, options.requests), true)
        continue
      }
      const count = family === "health" ? Math.min(10, options.requests) : family === "agent.list" ? Math.min(10, options.requests) : options.requests
      const result = await measureFamily(PHASE.requests, family, count, false)
      assertMemory(`requests.${family}`, result.resources)
    }
    const requestResources = probe.snapshot()
    emitWindow(PHASE.requests, "all", requestsStarted, requestResources, {})
    emitGate("requests.resources.recorded", true, 1, 1)

    // Working Sessions: every prompt is admitted and held at the fake provider
    // until all N are simultaneously in flight. A request latency sample taken
    // during that hold is the cross-session working-set measurement.
    const gatePromise = Promise.withResolvers<void>()
    const workingSessions = options.skipWorking ? [] : created.working
    const markers = workingSessions.map((_, index) => `OPENFORK_BENCH_PROMPT_${runId}_${index}`)
    for (let index = 0; index < workingSessions.length; index++) {
      const marker = markers[index]!
      await llmRuntime.runPromise(
        llm.pushMatch(
          (hit) => {
            const body = JSON.stringify(hit.body)
            const title = Array.isArray(hit.body.tools) && JSON.stringify(hit.body.tools).includes("generated_title")
            return !title && body.includes(marker)
          },
          reply().wait(gatePromise.promise).text("bench done").stop().item(),
        ),
      )
    }
    const workingStarted = performance.now()
    currentPhase = PHASE.working
    const promptResults = workingSessions.map((session, index) => {
      const started = performance.now()
      const promise = fetch(new URL(`/session/${session.id}/message`, serverUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: { providerID: "test", modelID: "test-model" },
          agent: "build",
          parts: [{ type: "text", text: markers[index] }],
        }),
        signal: AbortSignal.timeout(options.promptTimeoutMs),
      }).then(async (response) => {
        const bytes = new Uint8Array(await response.arrayBuffer())
        return { statusCode: response.status, responseBytes: bytes.byteLength, durationMs: performance.now() - started, endedAt: performance.now() }
      })
      return { started, promise, index }
    })
    const admissionStarted = performance.now()
    const admissionDeadline = Date.now() + options.promptTimeoutMs
    let hits: { body: Record<string, unknown>; receivedAt: number }[] = []
    while (Date.now() < admissionDeadline) {
      hits = await llmRuntime.runPromise<LlmHit[]>(llm.hits)
      const found = new Set<number>()
      for (const hit of hits) {
        const body = JSON.stringify(hit.body)
        const title = Array.isArray(hit.body.tools) && JSON.stringify(hit.body.tools).includes("generated_title")
        if (title) continue
        for (let index = 0; index < markers.length; index++) if (body.includes(markers[index]!)) found.add(index)
      }
      if (found.size === markers.length) break
      await sleep(25)
    }
    const found = new Set<number>()
    for (const hit of hits) {
      const body = JSON.stringify(hit.body)
      const title = Array.isArray(hit.body.tools) && JSON.stringify(hit.body.tools).includes("generated_title")
      if (title) continue
      for (let index = 0; index < markers.length; index++) if (body.includes(markers[index]!)) found.add(index)
    }
    emitGate("working.providerAdmission", found.size === markers.length, found.size, markers.length)
    const arrivals = promptResults.map((item, index) => {
      const hit = hits.find((candidate) => {
        const body = JSON.stringify(candidate.body)
        const title = Array.isArray(candidate.body.tools) && JSON.stringify(candidate.body.tools).includes("generated_title")
        return !title && body.includes(markers[index]!)
      })
      return hit ? Math.max(0, hit.receivedAt - item.started) : -1
    })
    const admissionResources = probe.snapshot()
    emitWindow(PHASE.working, "provider.admission", admissionStarted, admissionResources, {
      latency: summarizeMillis(arrivals.filter((value) => value >= 0)),
    })
    emitGate("working.concurrent.overlap", found.size === markers.length, found.size, markers.length)
    const admittedDrains = admissionResources.drainOwners?.activeDrains ?? 0
    emitGate("working.drainOwners.admitted", admittedDrains >= initialDrains.activeDrains + workingSessions.length, admittedDrains, initialDrains.activeDrains + workingSessions.length)

    for (const family of ["session.list", "session.get", "session.message", "session.open", "session.timeline"] as const) {
      const page = family === "session.open" || family === "session.timeline"
      const count = page ? Math.min(10, options.requests) : options.requests
      const result = await measureFamily(PHASE.working, family, count, page)
      assertMemory(`working.${family}`, result.resources)
    }
    const workingResources = probe.snapshot()
    emitWindow(PHASE.working, "all", workingStarted, workingResources, {})
    emitGate("working.resources.recorded", true, 1, 1)

    // Optional bounded hold: keep the same admitted provider owners alive
    // and repeatedly measure navigation while observing their scalar state.
    // Do not mistake a retained provider request for continued streaming.
    if (options.holdMs > 0 && workingSessions.length > 0 && found.size === markers.length) {
      const holdStarted = performance.now()
      const deadline = holdStarted + options.holdMs
      while (performance.now() < deadline) {
        const windowStarted = performance.now()
        await measureFamily(PHASE.working, "session.timeline", Math.min(3, options.requests), true, "sustained")
        const remaining = deadline - performance.now()
        if (remaining > 0) await sleep(Math.min(remaining, Math.max(0, 5_000 - (performance.now() - windowStarted))))
        const resources = probe.snapshot()
        emitWindow(PHASE.working, "owners.hold", windowStarted, resources, {})
        assertMemory("working.owners.hold", resources)
        const active = resources.drainOwners?.activeDrains ?? 0
        emitGate("working.drainOwners.held", active >= initialDrains.activeDrains + workingSessions.length, active, initialDrains.activeDrains + workingSessions.length)
      }
      emitWindow(PHASE.working, "owners.holdComplete", holdStarted, probe.snapshot(), { elapsedMs: Math.round(performance.now() - holdStarted) })
    }

    // ACP prompt completion. The ACP service is the real production adapter and
    // talks to the same isolated HTTP server through a generated SDK client.
    if (!options.skipAcp && options.acpRequests > 0) {
      currentPhase = PHASE.acp
      if (process.env.OPENFORK_BENCH_ACP_PREFLIGHT === "1" || process.env.OPENFORK_BENCH_ACP_PREFLIGHT === "2") {
        const started = performance.now()
        try {
          if (process.env.OPENFORK_BENCH_ACP_PREFLIGHT === "2") {
            const sdkProbe = createOpencodeClient({ baseUrl: serverUrl.href, directory: workspace })
            const startedProbe = performance.now()
            const response = await sdkProbe.session.prompt({
              sessionID: created.acp.id,
              model: { providerID: "test", modelID: "test-model" },
              agent: "build",
              parts: [{ type: "text", text: `OPENFORK_BENCH_SDK_PROBE_${runId}` }],
            })
            process.stderr.write(`acp-preflight sdk status=${response.response.status} ms=${Math.round(performance.now() - startedProbe)}\n`)
          } else {
            const response = await fetch(new URL(`/session/${created.acp.id}/message`, serverUrl), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                model: { providerID: "test", modelID: "test-model" },
                agent: "build",
                parts: [{ type: "text", text: `OPENFORK_BENCH_ACP_PREFLIGHT_${runId}` }],
              }),
              signal: AbortSignal.timeout(options.promptTimeoutMs),
            })
            const bytes = new Uint8Array(await response.arrayBuffer())
            process.stderr.write(`acp-preflight status=${response.status} bytes=${bytes.byteLength} ms=${Math.round(performance.now() - started)}\n`)
          }
        } catch (error) {
          process.stderr.write(`acp-preflight failed: ${error instanceof Error ? error.message : "unknown"}\n`)
        }
      }
      const ACPService = await import("../src/acp/service")
      const sdkMetrics = {
        messagesCalls: 0,
        messagesMs: 0,
        promptCalls: 0,
        promptMs: 0,
        providersCalls: 0,
        providersMs: 0,
        usageUpdates: 0,
        lastUsageAt: 0,
        lastPromptEnd: 0,
      }
      const rawSdk = createOpencodeClient({ baseUrl: serverUrl.href, directory: workspace })
      const instrumented = instrumentSdk(rawSdk, sdkMetrics)
      let usageUpdates = 0
      const acp = ACPService.make({
        sdk: instrumented as unknown as OpencodeClient,
        connection: {
          sessionUpdate: async (notification: SessionNotification) => {
            if (notification.update?.sessionUpdate === "usage_update") {
              usageUpdates++
              sdkMetrics.usageUpdates = usageUpdates
              sdkMetrics.lastUsageAt = performance.now()
            }
          },
        },
      })
      const loadStarted = performance.now()
      await Effect.runPromise(
        acp.loadSession({
          sessionId: created.acp.id,
          cwd: workspace,
          mcpServers: [],
        }) as EffectType.Effect<unknown, unknown, never>,
      )
      const loadEnded = performance.now()
      emitWindow(PHASE.acp, "acp.load", loadStarted, probe.snapshot(), {
        latency: summarizeMillis([loadEnded - loadStarted]),
        acp: {
          messagesCalls: sdkMetrics.messagesCalls,
          messagesMs: Math.round(sdkMetrics.messagesMs * 1000) / 1000,
        },
      })
      emitGate("acp.load.completed", true, 1, 1)
      // The load transcript replay is genuinely requested content, not prompt
      // usage overhead. Reset counters before measuring prompt completion.
      sdkMetrics.messagesCalls = 0
      sdkMetrics.messagesMs = 0
      sdkMetrics.promptCalls = 0
      sdkMetrics.promptMs = 0
      sdkMetrics.providersCalls = 0
      sdkMetrics.providersMs = 0
      usageUpdates = 0
      sdkMetrics.usageUpdates = 0
      sdkMetrics.lastUsageAt = 0
      for (let index = 0; index < options.acpRequests; index++) {
        const marker = `OPENFORK_BENCH_ACP_${runId}_${index}`
        const started = performance.now()
        const beforeMessages = sdkMetrics.messagesCalls
        const beforeMessagesMs = sdkMetrics.messagesMs
        const beforeProviders = sdkMetrics.providersCalls
        const beforeProvidersMs = sdkMetrics.providersMs
        sdkMetrics.lastUsageAt = 0
        await Effect.runPromise(
          acp.prompt({
            sessionId: created.acp.id,
            messageId: `msg_acp_${runId}_${index}`,
            prompt: [{ type: "text", text: marker }],
          } satisfies PromptRequest) as EffectType.Effect<unknown, unknown, never>,
        )
        const ended = performance.now()
        const resources = probe.snapshot()
        const record: TelemetryRecord = {
          kind: "window",
          runId,
          scenarioId,
          phaseId: PHASE.acp,
          family: "acp.prompt",
          load: { sessions, history },
          window: { index, startedAt: Math.round(started * 1000) / 1000, endedAt: Math.round(ended * 1000) / 1000 },
          latency: summarizeMillis([ended - started]),
          acp: {
            httpMs: Math.round(sdkMetrics.promptMs * 1000) / 1000,
            messagesCalls: sdkMetrics.messagesCalls - beforeMessages,
            messagesMs: Math.round((sdkMetrics.messagesMs - beforeMessagesMs) * 1000) / 1000,
            providersCalls: sdkMetrics.providersCalls - beforeProviders,
            providersMs: Math.round((sdkMetrics.providersMs - beforeProvidersMs) * 1000) / 1000,
            usageUpdates,
            usageUpdateMs: sdkMetrics.lastUsageAt
              ? Math.round(Math.max(0, sdkMetrics.lastUsageAt - sdkMetrics.lastPromptEnd) * 1000) / 1000
              : 0,
          },
          ...resources,
        }
        assertTelemetryRecord(record)
        records.push(record)
        emit(record)
        assertMemory(`acp.${index}`, resources)
      }
      emitGate(
        "acp.usage.maxMessagesCallsPerPrompt",
        sdkMetrics.messagesCalls <= options.maxAcpUsageMessagesCalls * options.acpRequests,
        sdkMetrics.messagesCalls,
        options.maxAcpUsageMessagesCalls * options.acpRequests,
      )
      emitGate(
        "acp.usage.maxProvidersCallsPerPrompt",
        sdkMetrics.providersCalls <= options.acpRequests,
        sdkMetrics.providersCalls,
        options.acpRequests,
      )
      emitGate("acp.usage.updates", usageUpdates === options.acpRequests, usageUpdates, options.acpRequests)
      emitGate("acp.prompt.completed", true, options.acpRequests, options.acpRequests)
    } else {
      emitGate("acp.skipped", true, 0, 0)
    }

    // Release the held provider tails and require every working Session to
    // complete. The hold is intentional concurrency load, so total duration is
    // NOT prompt latency: report both the held interval and the completion
    // latency after release.
    const gateReleasedAt = performance.now()
    gatePromise.resolve()
    const completionStarted = performance.now()
    const completions = await Promise.allSettled(promptResults.map((item) => item.promise))
    const completionSamples: number[] = []
    const holdSamples: number[] = []
    let completed = 0
    for (let index = 0; index < completions.length; index++) {
      const item = completions[index]!
      const started = promptResults[index]!.started
      if (item.status === "fulfilled") {
        const hit = hits.find((candidate) => {
          const body = JSON.stringify(candidate.body)
          const title = Array.isArray(candidate.body.tools) && JSON.stringify(candidate.body.tools).includes("generated_title")
          return !title && body.includes(markers[index]!)
        })
        const holdMs = hit ? Math.max(0, gateReleasedAt - hit.receivedAt) : 0
        const completionAfterReleaseMs = Math.max(0, item.value.endedAt - gateReleasedAt)
        holdSamples.push(holdMs)
        completionSamples.push(completionAfterReleaseMs)
        if (item.value.statusCode === 200) completed++
        const trace: TelemetryRecord = {
          kind: "request",
          runId,
          scenarioId,
          phaseId: PHASE.working,
          family: "prompt",
          index,
          statusCode: item.value.statusCode,
          durationMs: Math.round(item.value.durationMs * 1000) / 1000,
          responseBytes: item.value.responseBytes,
          holdMs: Math.round(holdMs * 1000) / 1000,
          completionAfterReleaseMs: Math.round(completionAfterReleaseMs * 1000) / 1000,
          startedAt: Math.round(started * 1000) / 1000,
          endedAt: Math.round(item.value.endedAt * 1000) / 1000,
        }
        assertTelemetryRecord(trace)
        records.push(trace)
        emit(trace)
      }
    }
    emitGate("working.sessions.completed", completed === workingSessions.length, completed, workingSessions.length)
    emitGate(
      "working.prompt.completionRecorded",
      completionSamples.length === workingSessions.length,
      completionSamples.length,
      workingSessions.length,
    )
    const completionResources = probe.snapshot()
    const remainingDrains = completionResources.drainOwners?.activeDrains ?? -1
    emitGate("working.drainOwners.released", remainingDrains === initialDrains.activeDrains, Math.max(0, remainingDrains), initialDrains.activeDrains)
    const ownerFields = ["residentMessages", "residentParts", "residentPayloadCodeUnits", "bufferedEvents", "pendingEvents", "compactedMessages"] as const
    emitGate("working.drainOwners.payloadReleased", ownerFields.every(key => completionResources.drainOwners?.[key] === initialDrains[key]))
    emitWindow(PHASE.working, "prompt.completion", completionStarted, completionResources, {
      latency: summarizeMillis(completionSamples),
      hold: summarizeMillis(holdSamples),
    })

    // ChunkDB worker-pool component phase. This is deliberately separate from
    // session latency: it exercises real workers and reports pool health, not a
    // synthetic speedup as end-to-end prompt latency.
    if (!options.skipComponent) {
      currentPhase = PHASE.componentCompress
      const compressionStarted = performance.now()
      const compressPoolBefore = compressPoolStats()
      const decompressPoolBefore = decompressPoolStats()
      const componentWindows: TelemetryRecord[] = []
      for (const payloadBytes of options.componentPayloads) {
        const payload = makePayload(payloadBytes)
        const compressStartedAt = performance.now()
        const frame = await compressTextAsync(payload, { codec: 1, level: 3 })
        const compressMs = performance.now() - compressStartedAt
        if (typeof frame === "string") {
          emitGate(`component.${payloadBytes}.frame`, false, 0, 1)
          continue
        }
        const syncStarted = performance.now()
        const syncDecoded = decodeValueBytesObject(frame)
        const syncMs = performance.now() - syncStarted
        const syncHash = safeHash(syncDecoded.raw)
        const workerSamples: number[] = []
        for (let iteration = 0; iteration < 2; iteration++) {
          const started = performance.now()
          const decoded = await Promise.all(Array.from({ length: sessions }, () => decompressValueAsync(frame)))
          workerSamples.push(performance.now() - started)
          const rawHash = safeHash(decoded[0]!.raw)
          if (rawHash !== syncHash) emitGate(`component.${payloadBytes}.byteIdentity`, false, 0, 1)
        }
        const resources = probe.snapshot()
        const record: TelemetryRecord = {
          kind: "window",
          runId,
          scenarioId,
          phaseId: PHASE.componentCompress,
          family: `payload.${payloadBytes}`,
          load: { sessions, history },
          window: {
            index: componentWindows.length,
            startedAt: Math.round(compressionStarted * 1000) / 1000,
            endedAt: Math.round(performance.now() * 1000) / 1000,
          },
          component: {
            payloadBytes,
            frameBytes: frame.byteLength,
            loadUnits: sessions,
            compressMs: Math.round(compressMs * 1000) / 1000,
            syncDecodeMs: Math.round(syncMs * 1000) / 1000,
            workerDecode: summarizeMillis(workerSamples),
            decompressPoolUsed: shouldUseDecompressPool(frame.byteLength),
          },
          ...resources,
        }
        assertTelemetryRecord(record)
        componentWindows.push(record)
        records.push(record)
        emit(record)
        assertMemory(`component.${payloadBytes}`, resources)
      }
      emitGate(
        "component.compression.poolHealthy",
        compressPoolStats().workerPoolDisabled === 0,
        compressPoolStats().workerPoolDisabled,
        0,
      )
      emitGate(
        "component.compression.inlineFallbacks",
        compressPoolStats().inlineFallbacks === 0,
        compressPoolStats().inlineFallbacks,
        0,
      )
      const afterDecompress = decompressPoolStats()
      emitGate("component.decompression.poolHealthy", afterDecompress.poolDisabled === 0, afterDecompress.poolDisabled, 0)
      emitGate("component.decompression.parsedJobs", afterDecompress.parsedJobs > 0, afterDecompress.parsedJobs, 1)
      emitGate(
        "component.decompression.inlineFallbacks",
        afterDecompress.inlineFallbacks === 0,
        afterDecompress.inlineFallbacks,
        0,
      )
      emitGate(
        "component.decompression.retainedBudget",
        afterDecompress.peakRetainedEstimatedBytes <= afterDecompress.maxRetainedEstimatedBytes,
        afterDecompress.peakRetainedEstimatedBytes,
        afterDecompress.maxRetainedEstimatedBytes,
      )
      const finalResources = probe.snapshot()
      emitWindow(PHASE.componentCompress, "all", compressionStarted, finalResources, {
        compression: poolCounters(compressPoolStats()),
        decompression: poolCounters(decompressPoolStats()),
        poolBefore: {
          compression: poolCounters(compressPoolBefore),
          decompression: poolCounters(decompressPoolBefore),
        },
      })
      await compressPoolClose()
      await decompressPoolClose()
    } else {
      emitGate("component.skipped", true, 0, 0)
    }

    // SQLite worker native/ack window. Clearing at the end means this is the
    // only owner of the lane histograms for this child process.
    const lanes = sqliteWorkerTimingWindow().map((lane) =>
      Object.fromEntries(
        Object.entries(lane).map(([key, value]) => [
          key,
          key === "lane" ? value : typeof value === "string" ? 10_001 : value,
        ]),
      ),
    )
    currentPhase = PHASE.requests
    const sqliteWindow: TelemetryRecord = {
      kind: "window",
      runId,
      scenarioId,
      phaseId: PHASE.requests,
      family: "sqlite.workerTiming",
      load: { sessions, history },
      window: { index: 0, startedAt: 0, endedAt: Math.round(performance.now() * 1000) / 1000 },
      sqlite: { lanes },
    }
    assertTelemetryRecord(sqliteWindow)
    records.push(sqliteWindow)
    emit(sqliteWindow)
    emitGate("sqlite.workerTiming.recorded", lanes.length > 0, lanes.length, 1)

    const residentsBeforeDispose = { ...instanceStoreResidencyStats(), ...instanceStateResidencyStats() }
    currentPhase = PHASE.teardown
    const residentsWindow: TelemetryRecord = {
      kind: "window",
      runId,
      scenarioId,
      phaseId: PHASE.teardown,
      family: "instances.beforeDispose",
      load: { sessions, history },
      window: { index: 0, startedAt: 0, endedAt: Math.round(performance.now() * 1000) / 1000 },
      instances: {
        cachedProjects: residentsBeforeDispose.cachedProjects,
        retainedWarmupFibers: residentsBeforeDispose.retainedWarmupFibers,
        activeCaches: residentsBeforeDispose.activeCaches,
        residentScopeValues: residentsBeforeDispose.residentDirectoryValues,
      },
    }
    assertTelemetryRecord(residentsWindow)
    records.push(residentsWindow)
    emit(residentsWindow)
    await AppRuntime.runPromise(InstanceStore.Service.use((store) => store.disposeAll()))
    const residentsAfterDispose = { ...instanceStoreResidencyStats(), ...instanceStateResidencyStats() }
    emitGate(
      "instances.disposed.projects",
      residentsAfterDispose.cachedProjects <= initialResidency.cachedProjects,
      residentsAfterDispose.cachedProjects,
      initialResidency.cachedProjects,
    )
    emitGate(
      "instances.disposed.scopedValues",
      residentsAfterDispose.residentDirectoryValues <= initialResidency.residentDirectoryValues,
      residentsAfterDispose.residentDirectoryValues,
      initialResidency.residentDirectoryValues,
    )

    const teardownStarted = performance.now()
    const listenerStopped = await bounded(listener.stop(true))
    listener = undefined
    const llmStopped = await bounded(llmRuntime.dispose())
    llmRuntime = undefined
    const appStopped = await bounded(AppRuntime.dispose())
    appDisposed = appStopped
    emitGate("teardown.listenerStopped", listenerStopped, listenerStopped ? 1 : 0, 1)
    emitGate("teardown.llmStopped", llmStopped, llmStopped ? 1 : 0, 1)
    emitGate("teardown.appStopped", appStopped, appStopped ? 1 : 0, 1)
    const residentsAfterRuntime = { ...instanceStoreResidencyStats(), ...instanceStateResidencyStats() }
    emitGate(
      "instances.teardown.activeCaches",
      residentsAfterRuntime.activeCaches <= initialResidency.activeCaches,
      residentsAfterRuntime.activeCaches,
      initialResidency.activeCaches,
    )
    emitGate(
      "instances.teardown.residentScopeValues",
      residentsAfterRuntime.residentDirectoryValues <= initialResidency.residentDirectoryValues,
      residentsAfterRuntime.residentDirectoryValues,
      initialResidency.residentDirectoryValues,
    )
    emitWindow(PHASE.teardown, "all", teardownStarted, probe.snapshot(), {
      elapsedMs: Math.round((performance.now() - teardownStarted) * 1000) / 1000,
    })
    // Every observed window counts, including startup/seed and idle. The
    // prior per-family gates could pass despite a larger sampled run peak.
    for (const field of ["rssBytes", "heapUsedBytes"] as const) {
      const sampledPeak = records.reduce((max, record) => {
        const memory = record.memory
        if (!memory || typeof memory !== "object" || Array.isArray(memory)) return max
        const value = memory[field]
        return typeof value === "number" ? Math.max(max, value) : max
      }, 0)
      emitGate(`scenario.sampledPeak.${field}`, sampledPeak <= options.memoryBudgetMiB * MiB, sampledPeak, options.memoryBudgetMiB * MiB)
    }
    emitGate("teardown.completed", listenerStopped && llmStopped && appStopped, listenerStopped && llmStopped && appStopped ? 1 : 0, 1)
    emitGate("scenario.completed", listenerStopped && llmStopped && appStopped, listenerStopped && llmStopped && appStopped ? 1 : 0, 1)
  } catch (error) {
    emitGate("scenario.completed", false, 0, 1)
    const failureRecord: TelemetryRecord = {
      kind: "phase",
      runId,
      scenarioId,
      phaseId: currentPhase,
      status: "failed",
      failureCode: "benchmark-exception",
    }
    assertTelemetryRecord(failureRecord)
    records.push(failureRecord)
    emit(failureRecord)
    process.stderr.write(`runtime benchmark child failed in ${currentPhase}\n`)
    process.stderr.write(`runtime benchmark child error: ${error instanceof Error ? error.message : "unknown"}\n`)
    if (error instanceof Error && error.stack) process.stderr.write(`${error.stack}\n`)
  } finally {
    try {
      if (listener) await bounded(listener.stop(true))
    } catch {}
    try {
      if (llmRuntime) await bounded(llmRuntime.dispose())
    } catch {}
    if (!appDisposed) {
      try {
        const { AppRuntime } = await import("../src/effect/app-runtime")
        await bounded(AppRuntime.dispose())
      } catch {}
    }
    probe.close()
    if (ownsRoot && !options.keepTemp) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      } catch {}
    }
    const passed = allGatesPassed(gates)
    if (!passed) process.exitCode = 1
    process.stderr.write(
      `runtime benchmark child ${scenarioId}: ${passed ? "pass" : `fail (${failedGates(gates).join(",")})`} in ${Math.round(performance.now() - startedAt)}ms\n`,
    )
    // A disposable benchmark must not hang on background fibers, native handles,
    // or a partially failed teardown. JSONL writes above are synchronous.
    process.exit(process.exitCode ?? 0)
  }
}

function instrumentSdk(
  sdk: OpencodeClient,
  metrics: {
    messagesCalls: number
    messagesMs: number
    promptCalls: number
    promptMs: number
    providersCalls: number
    providersMs: number
    usageUpdates: number
    lastUsageAt: number
    lastPromptEnd: number
  },
) {
  const timed = async (call: () => Promise<unknown>, bucket: "messages" | "prompt" | "providers") => {
    const started = performance.now()
    try {
      return await call()
    } finally {
      const elapsed = performance.now() - started
      if (bucket === "messages") {
        metrics.messagesCalls++
        metrics.messagesMs += elapsed
      } else if (bucket === "prompt") {
        metrics.promptCalls++
        metrics.promptMs = elapsed
        metrics.lastPromptEnd = performance.now()
      } else {
        metrics.providersCalls++
        metrics.providersMs += elapsed
      }
    }
  }
  const wrapGroup = (
    group: Record<string, unknown>,
    wrappers: Record<string, (call: () => Promise<unknown>) => Promise<unknown>>,
  ) =>
    new Proxy(group, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)
        if (typeof value !== "function") return value
        const wrapper = typeof property === "string" ? wrappers[property] : undefined
        if (!wrapper) return value.bind(target)
        return (...args: unknown[]) => wrapper(() => Promise.resolve(value.apply(target, args)))
      },
    })
  return new Proxy(sdk, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (property === "session" && value && typeof value === "object") {
        return wrapGroup(value as Record<string, unknown>, {
          messages: (call) => timed(call, "messages"),
          prompt: (call) => timed(call, "prompt"),
        })
      }
      if (property === "config" && value && typeof value === "object") {
        return wrapGroup(value as Record<string, unknown>, {
          providers: (call) => timed(call, "providers"),
        })
      }
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.mode === "child") {
    if (options.sessionsOverride) options.sessions = [options.sessionsOverride]
    if (options.historyOverride) options.histories = [options.historyOverride]
    await childMain(options)
    return
  }
  runSupervisor(options)
}

await main()
