/**
 * Component benchmark: worker raw transfer vs worker-side JSON.parse, plus the
 * synchronous capacity/error fallback that the production decompression pool
 * uses when it cannot admit or run a worker job.
 *
 * This is a component measurement. It does not start the sidecar, Electron, a
 * live SQLite database, or a Session runtime, and it does not claim installed
 * app p95 latency. It exercises the REAL production worker and the REAL
 * production `DecompressPool` for the raw-transfer mode; the worker-parse mode
 * uses a benchmark-only worker that imports the same `decodeValueBytesRaw`.
 *
 * Modes:
 * - worker-raw-parse: production pool. Worker decompresses and transfers raw;
 *   one main-thread JSON.parse per scheduler turn.
 * - worker-parsed: candidate design. Worker decompresses and parses; main
 *   thread receives the raw bytes (for sha256/raw ownership) plus a
 *   structured-cloned parsed value.
 * - sync-fallback: the main-thread decompress+parse used for small frames,
 *   capacity overflows, a disabled pool, and retry-free worker failure.
 * - capacity-fallback: a real worker pool whose byte budget admits only one
 *   jumbo job; the remaining jobs take the synchronous fallback.
 * - decompress-only / parse-only / clone-only: cost isolation at load 1.
 *
 * Output contract (runtime-harness compatible): one JSON object per line,
 * written to BENCH_OUT (default: repo node_modules/.cache/openfork-performance/
 * decompression). No payload text, session ids, or user identity are emitted.
 *
 * Run:
 *   bun run packages/core/test/bench-decompress-clone-parse.ts
 *   BENCH_SIZES=64,1024 BENCH_LOADS=1,3 BENCH_ITERS=2 bun run ...
 *   BENCH_OUT=/tmp/decompress.jsonl bun run ...
 */
import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { monitorEventLoopDelay, PerformanceObserver, performance } from "node:perf_hooks"
import { Worker } from "node:worker_threads"
import { compressText, decodeValueBytesObject, decodeValueBytesRaw } from "../src/database/json-codec"
import {
  DECOMPRESS_POOL_MIN_BYTES,
  DecompressPool,
  DecompressPoolCapacityError,
  decompressPoolClose,
  decompressPoolStats,
  decompressValueAsync,
} from "../src/database/decompress-pool"

const KiB = 1024
const MiB = 1024 * KiB
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const benchWorkerUrl = new URL(
  process.env.BENCH_WORKER_PATH ?? "./fixtures/decompress-parse-worker.ts",
  import.meta.url,
)
const productionWorkerUrl = new URL(
  process.env.BENCH_PRODUCTION_WORKER_PATH ?? "../src/database/decompress-worker.ts",
  import.meta.url,
)
const runId = randomUUID()
const phaseId = "component.decompress"
const shape = process.env.BENCH_SHAPE ?? "realistic"
const scratchDir = fileURLToPath(
  new URL("../../../node_modules/.cache/openfork-performance/decompression", import.meta.url),
)
const outPath = process.env.BENCH_OUT ?? join(scratchDir, `decompress-${process.pid}.jsonl`)
const sizes = (process.env.BENCH_SIZES ?? "64,256,1024,4096,16384,32768")
  .split(",")
  .map((value) => Number(value.trim()) * KiB)
  .filter((value) => Number.isFinite(value) && value > 0)
const loads = (process.env.BENCH_LOADS ?? "1,3,6")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0)
const iterationOverride = process.env.BENCH_ITERS === undefined ? undefined : Number(process.env.BENCH_ITERS)

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, "")

type Distribution = {
  p50Ms?: number
  p95Ms?: number
  p99Ms?: number
  maxMs?: number
  count: number
}

type MemorySample = {
  rssBytes: number
  heapUsedBytes: number
  heapTotalBytes: number
  externalBytes: number
  arrayBufferBytes: number
}

type LockDelay = {
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
}

type Negative = {
  rawByteIdentical: boolean
  canonicalShape: boolean
  boundedRetention: boolean
  noDuplicateBuffers: boolean
  workerCloseSettled: boolean
}

type CaseData = {
  targetBytes: number
  raw: string
  rawBytes: number
  frame: Uint8Array
  storedBytes: number
  compressedFrame: boolean
  rawHash: string
  expectedIndex: number
}

type WorkResult = {
  latencies: number[]
  negative: Negative
  extra?: Record<string, unknown>
  finalize?: () => Promise<void>
}

type SampleRecord = {
  kind: "sample"
  component: "decompress"
  runId: string
  phaseId: string
  window: { index: number; startedAt: number; endedAt: number }
  mode: string
  payloadBytes: number
  rawBytes: number
  storedBytes: number
  compressedFrame: boolean
  loadUnits: number
  iterations: number
  totalMs: number
  latency: Distribution
  timerGap: Distribution
  eventLoopDelay: LockDelay
  gc?: { count: number; maxPauseMs: number; totalPauseMs: number }
  memory: MemorySample
  decompressPool?: Record<string, number>
  workerTiming?: Record<string, number>
  negative: Negative
}

const records: SampleRecord[] = []
let phaseIndex = 0
const negativeFailures: string[] = []

const ms = (value: number) => Math.round(value * 1000) / 1000

function distribution(values: number[]): Distribution {
  if (values.length === 0) return { count: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (fraction: number) =>
    ms(sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * fraction)))]!)
  return {
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    p99Ms: at(0.99),
    maxMs: ms(sorted[sorted.length - 1]!),
    count: sorted.length,
  }
}

function memory(): MemorySample {
  const usage = process.memoryUsage()
  return {
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
    arrayBufferBytes: usage.arrayBuffers ?? 0,
  }
}

function startTimerGap() {
  const gaps: number[] = []
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    gaps.push(now - last)
    last = now
  }, 1)
  return {
    stop() {
      clearInterval(timer)
      const now = performance.now()
      if (now - last > 0.05) gaps.push(now - last)
      return distribution(gaps)
    },
  }
}

function startLoopDelay() {
  const histogram = monitorEventLoopDelay({ resolution: 5 })
  histogram.enable()
  histogram.reset()
  return {
    stop(): LockDelay {
      const result = {
        p50Ms: ms(histogram.percentile(50) / 1e6),
        p95Ms: ms(histogram.percentile(95) / 1e6),
        p99Ms: ms(histogram.percentile(99) / 1e6),
        maxMs: ms(histogram.max / 1e6),
      }
      histogram.disable()
      return result
    },
  }
}

const gcSamples: Array<{ start: number; duration: number }> = []
// Bun accepts the observer but does not emit GC entries. Do not report a
// measured zero; omit the field and let the Node 24 component run provide GC.
const gcSupported = typeof Bun === "undefined"
const gcObserver = gcSupported
  ? new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) gcSamples.push({ start: entry.startTime, duration: entry.duration })
    })
  : undefined
try {
  gcObserver?.observe({ entryTypes: ["gc"] })
} catch {
  // Node without GC observation support: omit the field rather than claim 0.
}

function gcDuring(startedAt: number, endedAt: number) {
  const entries = gcSamples.filter((entry) => entry.start >= startedAt && entry.start <= endedAt)
  return {
    count: entries.length,
    maxPauseMs: ms(entries.reduce((max, entry) => Math.max(max, entry.duration), 0)),
    totalPauseMs: ms(entries.reduce((sum, entry) => sum + entry.duration, 0)),
  }
}

function emit(record: Record<string, unknown>) {
  appendFileSync(outPath, `${JSON.stringify(record)}\n`)
}

function gate(name: string, pass: boolean, detail: string) {
  emit({ kind: "gate", component: "decompress", runId, phaseId, gate: name, pass, detail })
  if (!pass) negativeFailures.push(`${name}: ${detail}`)
}

function iterationsFor(bytes: number): number {
  if (iterationOverride !== undefined && Number.isFinite(iterationOverride) && iterationOverride > 0) {
    return Math.max(1, Math.floor(iterationOverride))
  }
  if (bytes >= 16 * MiB) return 2
  if (bytes >= 4 * MiB) return 3
  if (bytes >= 1 * MiB) return 5
  return 8
}

function mulberry32(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const WORDS = [
  "session",
  "message",
  "part",
  "tool",
  "result",
  "context",
  "provider",
  "stream",
  "project",
  "workspace",
  "read",
  "write",
  "worker",
  "database",
  "snapshot",
  "payload",
  "request",
  "response",
  "model",
  "token",
  "compaction",
  "recovery",
  "timeline",
  "telemetry",
]
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function randomText(length: number, random: () => number, alphabet: string) {
  const chars = new Array<string>(length)
  for (let i = 0; i < length; i++) chars[i] = alphabet[Math.floor(random() * alphabet.length)]!
  return chars.join("")
}

function makePayload(targetBytes: number, seed: number) {
  if (shape === "compressible") {
    // Adversarial but realistic ChunkDB shape: a very high compression ratio
    // makes the STORED frame tiny while the DECODED JSON is jumbo. This is the
    // case a stored-byte admission threshold can silently send to the caller.
    const sentence = "The quick brown fox jumps over the lazy dog. "
    return JSON.stringify({
      kind: "benchmark.part",
      sessionID: "bench",
      index: seed,
      text: sentence.repeat(Math.ceil(targetBytes / sentence.length)),
    })
  }
  const random = mulberry32(seed)
  const textTarget = Math.floor(targetBytes * 0.4)
  const blobTarget = Math.floor(targetBytes * 0.35)
  const itemTarget = targetBytes - textTarget - blobTarget
  const text: string[] = []
  let textLength = 0
  while (textLength < textTarget) {
    const word = WORDS[Math.floor(random() * WORDS.length)]!
    text.push(word)
    textLength += word.length + 1
  }
  const items: Array<{ id: string; value: number; label: string; nested: { at: number; text: string } }> = []
  let itemLength = 0
  let itemIndex = 0
  while (itemLength < itemTarget) {
    const item = {
      id: `item_${itemIndex}`,
      value: Math.floor(random() * 1_000_000),
      label: WORDS[Math.floor(random() * WORDS.length)]!,
      nested: { at: itemIndex, text: WORDS[Math.floor(random() * WORDS.length)]! },
    }
    items.push(item)
    itemLength += JSON.stringify(item).length + 1
    itemIndex++
  }
  return JSON.stringify({
    kind: "benchmark.part",
    sessionID: "bench",
    index: seed,
    text: text.join(" "),
    blob: randomText(blobTarget, random, B64),
    items,
  })
}

function makeCase(targetBytes: number): CaseData {
  const raw = makePayload(targetBytes, targetBytes)
  const stored = compressText(raw)
  const frame = typeof stored === "string" ? encoder.encode(stored) : stored
  const rawBytes = encoder.encode(raw).byteLength
  return {
    targetBytes,
    raw,
    rawBytes,
    frame,
    storedBytes: frame.byteLength,
    compressedFrame: typeof stored !== "string",
    rawHash: createHash("sha256").update(raw).digest("hex"),
    expectedIndex: targetBytes,
  }
}

function hashBytes(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

function sameJson(value: unknown, raw: string) {
  try {
    return JSON.stringify(value) === raw
  } catch {
    return false
  }
}

function failed(negative: Negative) {
  return Object.entries(negative)
    .filter(([, value]) => !value)
    .map(([key]) => key)
}

type BenchMode = "raw" | "parsed" | "hold" | "echo-held"

type BenchResult = {
  raw?: Uint8Array
  value?: unknown
  decompressMs?: number
  parseMs?: number
}

type BenchJob = {
  id: number
  mode: BenchMode
  bytes?: Uint8Array
  value?: unknown
  resolve: (result: BenchResult) => void
  reject: (error: unknown) => void
}

/**
 * Minimal worker pool for the benchmark-only parsed/echo worker. It mirrors
 * the production pool's least-busy dispatch, one-job-per-worker accounting,
 * ID matching, replacement on error and close settlement. It deliberately does
 * NOT reproduce the main-thread parse scheduler: in worker-parsed mode the
 * structured clone is paid by the main thread when the worker message is
 * delivered, before this callback runs.
 */
class BenchPool {
  private readonly workers: Worker[] = []
  private readonly idle: Worker[] = []
  private readonly busy = new Map<Worker, BenchJob>()
  private readonly queue: BenchJob[] = []
  private nextId = 1
  private closed = false

  constructor(
    private readonly size: number,
    private readonly createWorker: () => Worker = () => new Worker(benchWorkerUrl),
  ) {
    for (let i = 0; i < this.size; i++) this.spawn()
  }

  private spawn() {
    if (this.closed) return
    const worker = this.createWorker()
    worker.on("message", (response: { id: number } & BenchResult) => this.onMessage(worker, response))
    worker.on("error", (error) => this.onError(worker, error))
    worker.on("exit", (code) => this.onError(worker, new Error(`bench worker exited with code ${code}`)))
    this.workers.push(worker)
    this.idle.push(worker)
  }

  private onMessage(worker: Worker, response: { id: number } & BenchResult) {
    const job = this.busy.get(worker)
    if (!job) return
    if (job.id !== response.id) {
      this.onError(worker, new Error("bench worker response ID mismatch"))
      return
    }
    this.busy.delete(worker)
    this.idle.push(worker)
    job.resolve(response)
    this.drain()
  }

  private onError(worker: Worker, error: unknown) {
    if (!this.workers.includes(worker)) return
    const job = this.busy.get(worker)
    this.busy.delete(worker)
    const index = this.workers.indexOf(worker)
    if (index >= 0) this.workers.splice(index, 1)
    const idleIndex = this.idle.indexOf(worker)
    if (idleIndex >= 0) this.idle.splice(idleIndex, 1)
    worker.terminate().catch(() => {})
    if (!this.closed && this.workers.length < this.size) this.spawn()
    if (job) job.reject(error)
    this.drain()
  }

  private drain() {
    while (this.idle.length > 0 && this.queue.length > 0) {
      const worker = this.idle.pop()!
      const job = this.queue.shift()!
      this.busy.set(worker, job)
      const request =
        job.mode === "hold"
          ? { id: job.id, mode: job.mode, value: job.value }
          : job.mode === "echo-held"
            ? { id: job.id, mode: job.mode }
            : { id: job.id, mode: job.mode, bytes: job.bytes }
      try {
        worker.postMessage(request)
      } catch (error) {
        this.onError(worker, error)
      }
    }
  }

  submit(mode: BenchMode, payload?: { bytes?: Uint8Array; value?: unknown }) {
    if (this.closed) return Promise.reject(new Error("bench pool is closed"))
    return new Promise<BenchResult>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, mode, bytes: payload?.bytes, value: payload?.value, resolve, reject })
      this.drain()
    })
  }

  stats() {
    return {
      queuedJobs: this.queue.length,
      inFlightJobs: this.busy.size,
      workerCount: this.workers.length,
    }
  }

  async close() {
    this.closed = true
    const error = new Error("bench pool is closed")
    for (const job of this.busy.values()) job.reject(error)
    for (const job of this.queue) job.reject(error)
    const workers = this.workers.splice(0, this.workers.length)
    this.idle.splice(0, this.idle.length)
    this.busy.clear()
    this.queue.splice(0, this.queue.length)
    await Promise.all(workers.map((worker) => worker.terminate().catch(() => {})))
  }
}

async function observe(
  meta: {
    mode: string
    data: CaseData
    loadUnits: number
    iterations: number
    jobs: number
  },
  work: () => Promise<WorkResult>,
): Promise<SampleRecord> {
  const index = phaseIndex++
  const startedAt = Date.now()
  const phaseStart = performance.now()
  const timerGap = startTimerGap()
  const loopDelay = startLoopDelay()
  const result = await work()
  const phaseEnd = performance.now()
  const gaps = timerGap.stop()
  const delay = loopDelay.stop()
  // Pool teardown is infrastructure, not the measured decode path. Close after
  // the timer/loop windows so worker startup and shutdown cannot be mistaken
  // for caller-visible decode stalls.
  if (result.finalize) {
    try {
      await result.finalize()
    } catch {
      result.negative.workerCloseSettled = false
    }
  }
  // GC performance entries can be delivered after the work callback returns.
  await new Promise((resolve) => setTimeout(resolve, 15))
  const gc = gcDuring(phaseStart, phaseEnd)
  const record: SampleRecord = {
    kind: "sample",
    component: "decompress",
    runId,
    phaseId,
    window: { index, startedAt, endedAt: Date.now() },
    mode: meta.mode,
    payloadBytes: meta.data.rawBytes,
    rawBytes: meta.data.rawBytes,
    storedBytes: meta.data.storedBytes,
    compressedFrame: meta.data.compressedFrame,
    loadUnits: meta.loadUnits,
    iterations: meta.iterations,
    totalMs: ms(phaseEnd - phaseStart),
    latency: distribution(result.latencies),
    timerGap: gaps,
    eventLoopDelay: delay,
    ...(gcSupported ? { gc } : {}),
    memory: memory(),
    ...(result.extra ?? {}),
    negative: result.negative,
  }
  records.push(record)
  emit(record)
  const failedKeys = failed(result.negative)
  if (failedKeys.length > 0) negativeFailures.push(`${meta.mode} ${meta.data.rawBytes}B load=${meta.loadUnits}: ${failedKeys.join(",")}`)
  return record
}

function defaultNegative(): Negative {
  return {
    rawByteIdentical: true,
    canonicalShape: true,
    boundedRetention: true,
    noDuplicateBuffers: true,
    workerCloseSettled: true,
  }
}

function checkValueIndex(data: CaseData, value: unknown, negative: Negative) {
  if (!value || typeof value !== "object" || (value as { index?: unknown }).index !== data.expectedIndex) {
    negative.canonicalShape = false
  }
}

function isCanonicalShape(data: CaseData, value: unknown) {
  return value !== undefined && sameJson(value, data.raw)
}

function checkResult(
  data: CaseData,
  result: BenchResult,
  negative: Negative,
  checkRaw: boolean,
  fullCanonical: boolean,
) {
  if (checkRaw) {
    if (!result.raw || result.raw.byteLength !== data.rawBytes || hashBytes(result.raw) !== data.rawHash) {
      negative.rawByteIdentical = false
    }
  }
  // A raw-only result intentionally has no parsed value. That is not a shape
  // failure; rawByteIdentical already covers the decompressed bytes.
  if (result.value !== undefined) {
    checkValueIndex(data, result.value, negative)
  } else if (!checkRaw || result.raw === undefined) {
    negative.canonicalShape = false
  }
  // Full JSON.stringify comparison is O(payload) and would distort a 32MiB
  // latency sample. Warmup verifies byte-exact canonical output once per mode;
  // measured jobs use the cheap root-index identity check.
  if (fullCanonical && result.value !== undefined && !isCanonicalShape(data, result.value)) {
    negative.canonicalShape = false
  }
}

function checkFrameIntact(data: CaseData, negative: Negative) {
  if (data.frame.byteLength !== data.storedBytes) {
    negative.noDuplicateBuffers = false
    negative.rawByteIdentical = false
  }
}

async function warmProduction(data: CaseData): Promise<BenchResult> {
  const decoded = await decompressValueAsync(data.frame)
  return decoded
}

async function runWorkerRawParse(data: CaseData, loadUnits: number, iterations: number) {
  const jobs = loadUnits * iterations
  const warm = await warmProduction(data)
  const warmNegative = defaultNegative()
  checkResult(data, warm, warmNegative, true, true)
  checkFrameIntact(data, warmNegative)
  const before = decompressPoolStats()
  const expectedWorkerAdmission = data.rawBytes >= DECOMPRESS_POOL_MIN_BYTES

  const record = await observe({ mode: "worker-raw-parse", data, loadUnits, iterations, jobs }, async () => {
    const latencies: number[] = []
    const negative = { ...warmNegative }
    await Promise.all(
      Array.from({ length: jobs }, async () => {
        const started = performance.now()
        const decoded = await decompressValueAsync(data.frame)
        latencies.push(performance.now() - started)
        checkResult(data, decoded, negative, false, false)
      }),
    )
    const after = decompressPoolStats()
    negative.boundedRetention =
      after.retainedEstimatedBytes === 0 &&
      after.waitingJobs === 0 &&
      after.peakRetainedEstimatedBytes <= after.maxRetainedEstimatedBytes
    checkFrameIntact(data, negative)
    return {
      latencies,
      negative,
      extra: {
        decompressPool: {
          queuedJobs: after.queuedJobs,
          inFlightJobs: after.inFlightJobs,
          parseQueuedJobs: after.parseQueuedJobs,
          waitingJobs: after.waitingJobs,
          maxWaitingJobs: after.maxWaitingJobs,
          capacityWaits: after.capacityWaits - before.capacityWaits,
          capacityWaitTimeouts: after.capacityWaitTimeouts - before.capacityWaitTimeouts,
          retainedEstimatedBytes: after.retainedEstimatedBytes,
          peakRetainedEstimatedBytes: after.peakRetainedEstimatedBytes,
          maxRetainedEstimatedBytes: after.maxRetainedEstimatedBytes,
          parsedJobs: after.parsedJobs - before.parsedJobs,
          parseTotalMs: ms(after.parseTotalMs - before.parseTotalMs),
          parseMaxMs: after.parseMaxMs,
          poolDisabled: after.poolDisabled,
          inlineFallbacks: after.inlineFallbacks - before.inlineFallbacks,
          inlineFallbackTotalMs: ms(after.inlineFallbackTotalMs - before.inlineFallbackTotalMs),
          inlineFallbackMaxMs: after.inlineFallbackMaxMs,
          workerDataErrors: after.workerDataErrors - before.workerDataErrors,
          workerInfrastructureErrors: after.workerInfrastructureErrors - before.workerInfrastructureErrors,
        },
        workerAdmission: {
          expectedDecodedLength: Number(expectedWorkerAdmission),
          expectedStoredLength: Number(data.storedBytes >= DECOMPRESS_POOL_MIN_BYTES),
          thresholdBytes: DECOMPRESS_POOL_MIN_BYTES,
          actualWorkerJobs: after.parsedJobs - before.parsedJobs,
          rawBytes: data.rawBytes,
          storedBytes: data.storedBytes,
        },
      },
    }
  })
  const workerJobs = record.decompressPool?.parsedJobs ?? 0
  gate(
    `admission.decodedLength.${data.rawBytes}.load${loadUnits}`,
    !expectedWorkerAdmission || workerJobs > 0,
    `raw=${data.rawBytes} stored=${data.storedBytes} threshold=${DECOMPRESS_POOL_MIN_BYTES} workerJobs=${workerJobs}`,
  )
  return record
}

async function runWorkerParsed(data: CaseData, loadUnits: number, iterations: number) {
  const jobs = loadUnits * iterations
  const pool = new BenchPool(4)
  const warm = await pool.submit("parsed", { bytes: data.frame })
  const warmNegative = defaultNegative()
  checkResult(data, warm, warmNegative, true, true)
  const warmDecompress = warm.decompressMs ?? 0
  const warmParse = warm.parseMs ?? 0

  const record = await observe({ mode: "worker-parsed", data, loadUnits, iterations, jobs }, async () => {
    const latencies: number[] = []
    const negative = { ...warmNegative }
    const workerTiming: { decompressMs: number[]; parseMs: number[] } = { decompressMs: [], parseMs: [] }
    await Promise.all(
      Array.from({ length: jobs }, async () => {
        const started = performance.now()
        const decoded = await pool.submit("parsed", { bytes: data.frame })
        latencies.push(performance.now() - started)
        if (decoded.decompressMs !== undefined) workerTiming.decompressMs.push(decoded.decompressMs)
        if (decoded.parseMs !== undefined) workerTiming.parseMs.push(decoded.parseMs)
        checkResult(data, decoded, negative, false, false)
      }),
    )
    const stats = pool.stats()
    negative.boundedRetention = stats.queuedJobs === 0 && stats.inFlightJobs === 0
    checkFrameIntact(data, negative)
    return {
      latencies,
      negative,
      extra: {
        workerTiming: {
          decompressP50Ms: distribution(workerTiming.decompressMs).p50Ms ?? ms(warmDecompress),
          decompressP95Ms: distribution(workerTiming.decompressMs).p95Ms ?? ms(warmDecompress),
          parseP50Ms: distribution(workerTiming.parseMs).p50Ms ?? ms(warmParse),
          parseP95Ms: distribution(workerTiming.parseMs).p95Ms ?? ms(warmParse),
        },
      },
      finalize: async () => {
        await pool.close()
        negative.workerCloseSettled = await pool.submit("parsed", { bytes: data.frame }).then(
          () => false,
          () => true,
        )
      },
    }
  })
  return record
}

async function runSyncFallback(data: CaseData, loadUnits: number, iterations: number) {
  const jobs = loadUnits * iterations
  const warm = decodeValueBytesObject(data.frame)
  const warmNegative = defaultNegative()
  checkResult(data, warm, warmNegative, true, true)

  return observe({ mode: "sync-fallback", data, loadUnits, iterations, jobs }, async () => {
    const latencies: number[] = []
    const negative = { ...warmNegative }
    for (let i = 0; i < jobs; i++) {
      const started = performance.now()
      const decoded = decodeValueBytesObject(data.frame)
      latencies.push(performance.now() - started)
      checkResult(data, decoded, negative, false, false)
    }
    checkFrameIntact(data, negative)
    return { latencies, negative }
  })
}

async function runCapacityFallback(data: CaseData, loadUnits: number, iterations: number) {
  const jobs = loadUnits * iterations
  const decodedBytes = data.rawBytes
  const admissionBudget = data.frame.byteLength + decodedBytes
  // Preserve the legacy immediate-fallback behavior in this worst-case mode:
  // no capacity waiters, so the fallback stall is measurable rather than hidden
  // behind a production admission queue.
  const pool = new DecompressPool(
    1,
    () => new Worker(productionWorkerUrl),
    admissionBudget,
    undefined,
    0,
    0,
  )
  const warm = await pool.submit(data.frame)
  const warmNegative = defaultNegative()
  checkResult(data, warm, warmNegative, true, true)

  return observe({ mode: "capacity-fallback", data, loadUnits, iterations, jobs }, async () => {
    const latencies: number[] = []
    const negative = { ...warmNegative }
    let capacityFallbacks = 0
    await Promise.all(
      Array.from({ length: jobs }, async () => {
        const started = performance.now()
        try {
          const decoded = await pool.submit(data.frame)
          latencies.push(performance.now() - started)
          checkResult(data, decoded, negative, false, false)
        } catch (error) {
          if (!(error instanceof DecompressPoolCapacityError)) {
            negative.boundedRetention = false
            return
          }
          capacityFallbacks++
          // This is the production exceptional fallback: decode on the caller.
          const decoded = decodeValueBytesObject(data.frame)
          latencies.push(performance.now() - started)
          checkResult(data, decoded, negative, false, false)
        }
      }),
    )
    const stats = pool.stats()
    negative.boundedRetention =
      negative.boundedRetention &&
      stats.retainedEstimatedBytes === 0 &&
      stats.peakRetainedEstimatedBytes <= stats.maxRetainedEstimatedBytes &&
      capacityFallbacks === Math.max(0, jobs - 1)
    checkFrameIntact(data, negative)
    return {
      latencies,
      negative,
      extra: { capacityFallbacks },
      finalize: async () => {
        await pool.close()
        negative.workerCloseSettled = await pool.submit(data.frame).then(
          () => false,
          () => true,
        )
      },
    }
  })
}

async function runDecompressOnly(data: CaseData) {
  const pool = new BenchPool(1)
  const warm = await pool.submit("raw", { bytes: data.frame })
  const negative = defaultNegative()
  // Raw-only mode intentionally has no parsed value. Verify the decompressed
  // bytes here; canonical parsed shape is covered by parse-only/worker modes.
  negative.rawByteIdentical = warm.raw !== undefined && hashBytes(warm.raw) === data.rawHash
  const workerTiming: number[] = []
  const iterations = iterationsFor(data.rawBytes)

  return observe({ mode: "decompress-only", data, loadUnits: 1, iterations, jobs: iterations }, async () => {
    const latencies: number[] = []
    for (let i = 0; i < iterations; i++) {
      const started = performance.now()
      const decoded = await pool.submit("raw", { bytes: data.frame })
      latencies.push(performance.now() - started)
      if (decoded.decompressMs !== undefined) workerTiming.push(decoded.decompressMs)
      if (decoded.raw?.byteLength !== data.rawBytes) negative.rawByteIdentical = false
    }
    checkFrameIntact(data, negative)
    return {
      latencies,
      negative,
      extra: {
        workerTiming: {
          decompressP50Ms: distribution(workerTiming).p50Ms,
          decompressP95Ms: distribution(workerTiming).p95Ms,
        },
      },
      finalize: async () => {
        await pool.close()
        negative.workerCloseSettled = await pool.submit("raw", { bytes: data.frame }).then(
          () => false,
          () => true,
        )
      },
    }
  })
}

async function runParseOnly(data: CaseData) {
  const raw = decodeValueBytesRaw(data.frame)
  const negative = defaultNegative()
  negative.rawByteIdentical = hashBytes(raw) === data.rawHash
  const text = decoder.decode(raw)
  negative.canonicalShape = sameJson(JSON.parse(text), data.raw)
  const iterations = iterationsFor(data.rawBytes)
  const decodeTimes: number[] = []
  const parseTimes: number[] = []

  return observe({ mode: "parse-only", data, loadUnits: 1, iterations, jobs: iterations }, async () => {
    const latencies: number[] = []
    for (let i = 0; i < iterations; i++) {
      const started = performance.now()
      const decodeStarted = performance.now()
      const decodedText = decoder.decode(raw)
      decodeTimes.push(performance.now() - decodeStarted)
      const parseStarted = performance.now()
      const value = JSON.parse(decodedText)
      parseTimes.push(performance.now() - parseStarted)
      latencies.push(performance.now() - started)
      checkValueIndex(data, value, negative)
    }
    return {
      latencies,
      negative,
      extra: {
        workerTiming: {
          textDecodeP50Ms: distribution(decodeTimes).p50Ms,
          textDecodeP95Ms: distribution(decodeTimes).p95Ms,
          parseP50Ms: distribution(parseTimes).p50Ms,
          parseP95Ms: distribution(parseTimes).p95Ms,
        },
      },
    }
  })
}

async function runCloneOnly(data: CaseData) {
  const raw = decodeValueBytesRaw(data.frame)
  const value = JSON.parse(decoder.decode(raw))
  const pool = new BenchPool(1)
  await pool.submit("hold", { value })
  const negative = defaultNegative()
  negative.rawByteIdentical = hashBytes(raw) === data.rawHash
  negative.canonicalShape = sameJson(value, data.raw)
  const iterations = iterationsFor(data.rawBytes)

  return observe({ mode: "clone-only", data, loadUnits: 1, iterations, jobs: iterations }, async () => {
    const latencies: number[] = []
    for (let i = 0; i < iterations; i++) {
      const started = performance.now()
      const decoded = await pool.submit("echo-held")
      latencies.push(performance.now() - started)
      checkResult(data, decoded, negative, false, false)
    }
    return {
      latencies,
      negative,
      finalize: async () => {
        await pool.close()
        negative.workerCloseSettled = await pool.submit("echo-held").then(
          () => false,
          () => true,
        )
      },
    }
  })
}

function printSummary(data: CaseData, loadUnits: number, iterations: number) {
  const rows = records.filter(
    (record) =>
      record.payloadBytes === data.rawBytes &&
      record.loadUnits === loadUnits &&
      record.iterations === iterations,
  )
  console.log(
    `\n${(data.rawBytes / MiB).toFixed(2)} MiB raw (${(data.storedBytes / KiB).toFixed(0)} KiB stored, compressed=${data.compressedFrame}) load=${loadUnits}`,
  )
  for (const record of rows) {
    const latency = record.latency
    const timer = record.timerGap
    const gc = record.gc
    const pool = record.decompressPool
    console.log(
      [
        record.mode.padEnd(18),
        `total=${record.totalMs.toString().padStart(8)}ms`,
        `p50=${(latency.p50Ms ?? 0).toString().padStart(7)}`,
        `p95=${(latency.p95Ms ?? 0).toString().padStart(7)}`,
        `max=${(latency.maxMs ?? 0).toString().padStart(7)}`,
        `loop95=${(record.eventLoopDelay.p95Ms ?? 0).toString().padStart(7)}`,
        `gap95=${(timer.p95Ms ?? 0).toString().padStart(7)}`,
        `gc=${gc ? `${gc.count}/${gc.maxPauseMs}` : "n/a"}`,
        `poolDisabled=${pool?.poolDisabled ?? 0}`,
        `inline=${pool?.inlineFallbacks ?? 0}`,
        `waits=${pool?.capacityWaits ?? 0}/${pool?.capacityWaitTimeouts ?? 0}`,
      ].join(" "),
    )
  }
}

async function main() {
  await decompressPoolClose()
  console.log(`decompress clone-vs-parse component benchmark`)
  console.log(`sizes=${sizes.map((value) => value / KiB).join(",")}KiB loads=${loads.join(",")}`)
  console.log(`jsonl=${outPath}`)

  for (const size of sizes) {
    const data = makeCase(size)
    const iterations = iterationsFor(data.rawBytes)
    await runDecompressOnly(data)
    await runParseOnly(data)
    await runCloneOnly(data)
    for (const loadUnits of loads) {
      await runWorkerRawParse(data, loadUnits, iterations)
      await runWorkerParsed(data, loadUnits, iterations)
      await runSyncFallback(data, loadUnits, iterations)
      await runCapacityFallback(data, loadUnits, iterations)
    }
    for (const loadUnits of loads) printSummary(data, loadUnits, iterations)
  }

  await decompressPoolClose()
  const finalStats = decompressPoolStats()
  gate(
    "pool.retainedReleased",
    finalStats.retainedEstimatedBytes === 0,
    `retained=${finalStats.retainedEstimatedBytes} peak=${finalStats.peakRetainedEstimatedBytes} max=${finalStats.maxRetainedEstimatedBytes}`,
  )
  gate(
    "pool.budgetFence",
    finalStats.peakRetainedEstimatedBytes <= finalStats.maxRetainedEstimatedBytes,
    `peak=${finalStats.peakRetainedEstimatedBytes} max=${finalStats.maxRetainedEstimatedBytes}`,
  )
  gate("negative.invariants", negativeFailures.length === 0, negativeFailures.join(" | ") || "all sample invariants held")
  gcObserver?.disconnect()
  console.log(`\nJSONL: ${outPath}`)
  console.log(`records=${records.length} gates=${negativeFailures.length === 0 ? "pass" : "fail"}`)
  if (negativeFailures.length > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error("BENCH FAIL", error)
  process.exitCode = 1
})
