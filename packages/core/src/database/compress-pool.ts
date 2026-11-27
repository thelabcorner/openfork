/**
 * Epoch-3 worker-thread pool for ChunkDB sealer compression.
 *
 * The sealer's hot cost is `compressText` (CPU-bound zstd/brotli). This pool
 * moves that work onto a small worker pool so the main thread stays free for
 * sha256 + SQL while workers compress in parallel. Compression is intentionally
 * allowed to be slow; foreground CPU headroom is more important than drain rate.
 * sync `compressText` path is preserved unchanged for tests and the
 * non-worker sealer path.
 *
 * Design:
 * - Lazily spawned singleton pool (sized once on first `compressTextAsync`).
 * - Least-busy dispatch: a job is posted to whichever worker is idle; if none
 *   are idle the job waits in a bounded queue and is drained when a worker
 *   reports back.
 * - Results are matched by monotonic `id`; frame `Uint8Array` buffers are
 *   transferred (zero-copy) back to the main thread.
 * - Worker death (error/exit) retires exactly that worker generation and
 *   respawns a replacement under a bounded restart budget. The affected job is
 *   retried once on the replacement; one crash no longer disables the pool for
 *   the lifetime of the process.
 * - Saturation waits asynchronously for capacity instead of compressing on the
 *   foreground thread. Waiters are bounded and never retain another copy of the
 *   payload (the caller already owns its string).
 * - A synchronous Worker-constructor failure with zero live workers is terminal
 *   by design, not self-healing: after two consecutive failures admitted work is
 *   rejected with CompressionWorkerUnavailableError and the singleton stays
 *   unavailable until compressPoolClose(). Constructor failure is a deployment/
 *   configuration fault (invalid or unresolvable worker URL/options), not a
 *   transient task crash; retrying it forever would silently park the sealer.
 *
 * `compressTextAsync` mirrors `compressText`'s signature and return type
 * (`string | Uint8Array`) so the sealer can swap it in behind a flag.
 */
import { Worker } from "node:worker_threads"
import os from "node:os"
import { performance } from "node:perf_hooks"
import { compressText, THRESHOLD } from "./json-codec"

// Source/tests can execute the TypeScript worker directly. The Node sidecar is
// a single-file bundle, however, so build-node.ts emits a sibling JS worker and
// substitutes this compile-time path. Keeping the fallback here means the core
// package remains independently runnable without coupling it to opencode's build.
declare const OPENCODE_CHUNKDB_COMPRESS_WORKER_PATH: string | undefined
const workerUrl = new URL(
  typeof OPENCODE_CHUNKDB_COMPRESS_WORKER_PATH === "string"
    ? OPENCODE_CHUNKDB_COMPRESS_WORKER_PATH
    : "./compress-worker.ts",
  import.meta.url,
)

type Request = { id: number; json: string; codec?: 1 | 2 | 3; level?: number }
type Response =
  | { id: number; kind: "string"; value: string }
  | { id: number; kind: "bytes"; value: Uint8Array }

// These are conservative UTF-16 input charges, not total worker/native RSS.
// Admission is deliberately bounded even for callers outside ChunkDB's sealer.
// 128 MiB admits one documented-maximum ~32.8 MB event with 2x conservative
// charge plus ordinary small jobs. Anything larger uses the single oversized
// lane below; nothing here may silently fall back to foreground compression.
export const COMPRESS_POOL_MAX_OUTSTANDING_INPUT_BYTES = 128 * 1024 * 1024
export const COMPRESS_POOL_MAX_QUEUED_JOBS = 16
export const COMPRESS_POOL_MAX_WAITING_JOBS = 64
// A count bound alone is not a memory bound: 64 waiters each holding a 32 MiB
// caller string is gigabytes of retained input. Waiters retain no additional
// copy, but their caller-owned payloads are still real memory, so gate the
// waiting lane by conservative input bytes too.
export const COMPRESS_POOL_MAX_WAITING_INPUT_BYTES = 128 * 1024 * 1024
// The last-resort exact synchronous attempt after two worker generations died
// on the same payload is itself bounded. Above this conservative input charge
// the pool fails closed with the typed attempts-exhausted error instead of
// blocking the Node event loop for a multi-second zstd/brotli call.
export const COMPRESS_POOL_INLINE_FALLBACK_MAX_INPUT_BYTES = 256 * 1024
// One job may use the whole pool while idle even when its conservative charge
// exceeds the ordinary budget. Two oversized jobs can then never be retained at
// once: the second waits for the first to settle. The ceiling is the codec's
// 128 MiB decode pre-cap times the conservative 2x UTF-16 charge; above that the
// exact compression path is already outside the supported frame domain, so fail
// closed instead of risking a multi-gigabyte allocation storm.
export const COMPRESS_POOL_MAX_SINGLE_INPUT_BYTES = 256 * 1024 * 1024
// A job is posted at most twice, on two different worker threads. A second
// worker death for the same payload is treated as a poison/worker-runtime
// failure; the module wrapper makes one exact synchronous attempt (below its
// ceiling) so callers observe the real codec result or the real codec error.
export const COMPRESS_POOL_MAX_JOB_ATTEMPTS = 2
// Bounded replacement rate: after this many respawns inside the window, only
// one recovery attempt per window is made. This prevents a missing/corrupt
// worker asset from spinning a spawn loop while keeping recovery automatic.
export const COMPRESS_POOL_MAX_RESTARTS_PER_WINDOW = 8
export const COMPRESS_POOL_RESTART_WINDOW_MS = 30_000
// A synchronous Worker constructor throw is not a recoverable crash: no worker
// thread exists to report an error or accept a retry. Two consecutive failures
// with zero live workers terminalize the bounded queue instead of parking jobs.
// This terminal state is permanent for the singleton (until compressPoolClose);
// it is deliberately fail-closed for a configuration/deployment fault.
export const COMPRESS_POOL_MAX_SYNC_CONSTRUCTION_FAILURES = 2

export function compressionPoolMayAdmit(
  queuedJobs: number,
  outstandingInputEstimatedBytes: number,
  nextInputEstimatedBytes: number,
  maxOutstandingInputEstimatedBytes = COMPRESS_POOL_MAX_OUTSTANDING_INPUT_BYTES,
  maxQueuedJobs = COMPRESS_POOL_MAX_QUEUED_JOBS,
): boolean {
  return queuedJobs < maxQueuedJobs &&
    nextInputEstimatedBytes <= maxOutstandingInputEstimatedBytes &&
    outstandingInputEstimatedBytes + nextInputEstimatedBytes <= maxOutstandingInputEstimatedBytes
}

/** The pool has no admitted worker capacity for this job right now. Retrying
 * the operation later is the caller's bounded-backpressure decision; the pool
 * never substitutes foreground compression for it. */
export class CompressionPoolOverloadedError extends Error {
  constructor() {
    super("Compression pool waiter budget exceeded")
    this.name = "CompressionPoolOverloadedError"
  }
}

/** One payload is too large for the bounded worker-observation window. Never
 * silently inline multi-hundred-megabyte work on the foreground thread. */
export class CompressionInputTooLargeError extends Error {
  constructor(maximumEstimatedBytes: number) {
    super(`Compression pool input exceeds single-job limit (${maximumEstimatedBytes} estimated bytes)`)
    this.name = "CompressionInputTooLargeError"
  }
}

export class CompressionPoolClosedError extends Error {
  constructor() {
    super("Compression pool is closed")
    this.name = "CompressionPoolClosedError"
  }
}

/** Terminal state: Worker construction itself keeps failing, so no admitted job
 * can ever execute. Rejecting the bounded queue is the only liveness-preserving
 * outcome; parking admitted work forever is not a guarantee. */
export class CompressionWorkerUnavailableError extends Error {
  constructor() {
    super("Compression worker is unavailable (worker construction failed)")
    this.name = "CompressionWorkerUnavailableError"
  }
}

/** Internal: the same job killed two worker generations. The module wrapper
 * turns this into one exact synchronous codec attempt. */
export class CompressionAttemptsExhaustedError extends Error {
  constructor(override readonly cause: unknown) {
    super("Compression job exhausted worker retry budget")
    this.name = "CompressionAttemptsExhaustedError"
  }
}

interface Job {
  req: Request
  /** Conservative UTF-16 input charge; not a V8 retained-heap measurement. */
  estimatedInputBytes: number
  resolve: (value: string | Uint8Array) => void
  reject: (error: unknown) => void
  attempts: number
  state: "waiting" | "queued" | "running" | "settled"
  waited: boolean
}

export interface CompressPoolOptions {
  size?: number
  createWorker?: () => Worker
  maxQueuedJobs?: number
  maxOutstandingInputEstimatedBytes?: number
  maxSingleInputEstimatedBytes?: number
  maxWaitingJobs?: number
  maxWaitingInputEstimatedBytes?: number
  maxJobAttempts?: number
  maxRestartsPerWindow?: number
  restartWindowMs?: number
}

export class CompressPool {
  private readonly size: number
  private readonly createWorker: () => Worker
  private readonly maxQueuedJobs: number
  private readonly maxOutstandingInputEstimatedBytes: number
  private readonly maxSingleInputEstimatedBytes: number
  private readonly maxWaitingJobs: number
  private readonly maxWaitingInputEstimatedBytes: number
  private readonly maxJobAttempts: number
  private readonly maxRestartsPerWindow: number
  private readonly restartWindowMs: number
  private workers: Worker[] = []
  private idle: Worker[] = []
  private busy = new Map<Worker, Job>()
  private queue: Job[] = []
  private waiting: Job[] = []
  private nextId = 1
  private started = false
  private closed = false
  private queuedInputEstimatedBytes = 0
  private inFlightInputEstimatedBytes = 0
  private peakOutstandingInputEstimatedBytes = 0
  private peakWaitingJobs = 0
  private waitingInputEstimatedBytes = 0
  private peakWaitingInputEstimatedBytes = 0
  private completed = 0
  private failed = 0
  private admissionWaits = 0
  private admissionRejections = 0
  private oversizeAdmissions = 0
  private workerCrashes = 0
  private workerRestarts = 0
  private workerRetries = 0
  private restartTimestamps: number[] = []
  private syncConstructionFailures = 0
  private unavailable = false
  private recoveryTimer: (ReturnType<typeof setTimeout> & { unref?: () => void }) | undefined

  stats() {
    return {
      queuedJobs: this.queue.length,
      inFlightJobs: this.busy.size,
      waitingJobs: this.waiting.length,
      waitingInputEstimatedBytes: this.waitingInputEstimatedBytes,
      queuedInputEstimatedBytes: this.queuedInputEstimatedBytes,
      inFlightInputEstimatedBytes: this.inFlightInputEstimatedBytes,
      peakOutstandingInputEstimatedBytes: this.peakOutstandingInputEstimatedBytes,
      peakWaitingJobs: this.peakWaitingJobs,
      peakWaitingInputEstimatedBytes: this.peakWaitingInputEstimatedBytes,
      completed: this.completed,
      failed: this.failed,
      admissionWaits: this.admissionWaits,
      admissionRejections: this.admissionRejections,
      // Retained for existing diagnostics consumers. Saturation no longer
      // bypasses the pool into foreground compression, so this legacy counter
      // is always zero; use admissionWaits/admissionRejections instead.
      admissionBypasses: 0,
      oversizeAdmissions: this.oversizeAdmissions,
      workerCrashes: this.workerCrashes,
      workerRestarts: this.workerRestarts,
      workerRetries: this.workerRetries,
      workerPoolSuspended: Number(this.recoveryTimer !== undefined),
      workerPoolUnavailable: Number(this.unavailable),
      syncConstructionFailures: this.syncConstructionFailures,
      maxOutstandingInputEstimatedBytes: this.maxOutstandingInputEstimatedBytes,
      maxSingleInputEstimatedBytes: this.maxSingleInputEstimatedBytes,
      maxQueuedJobs: this.maxQueuedJobs,
      maxWaitingJobs: this.maxWaitingJobs,
      maxWaitingInputEstimatedBytes: this.maxWaitingInputEstimatedBytes,
      maxJobAttempts: this.maxJobAttempts,
    }
  }

  constructor(options?: CompressPoolOptions) {
    const cpus = Math.max(1, os.cpus().length)
    // Ratio-first sealing burns substantially more CPU than the old level-1
    // policy. Keep at least two logical CPUs free where possible and cap at two
    // compression workers; decompression has its own wider latency-oriented pool.
    this.size = options?.size ?? Math.min(2, Math.max(1, cpus - 2))
    this.createWorker = options?.createWorker ?? (() => new Worker(workerUrl))
    this.maxQueuedJobs = options?.maxQueuedJobs ?? COMPRESS_POOL_MAX_QUEUED_JOBS
    this.maxOutstandingInputEstimatedBytes =
      options?.maxOutstandingInputEstimatedBytes ?? COMPRESS_POOL_MAX_OUTSTANDING_INPUT_BYTES
    this.maxSingleInputEstimatedBytes = options?.maxSingleInputEstimatedBytes ?? COMPRESS_POOL_MAX_SINGLE_INPUT_BYTES
    this.maxWaitingJobs = options?.maxWaitingJobs ?? COMPRESS_POOL_MAX_WAITING_JOBS
    this.maxWaitingInputEstimatedBytes =
      options?.maxWaitingInputEstimatedBytes ?? COMPRESS_POOL_MAX_WAITING_INPUT_BYTES
    this.maxJobAttempts = options?.maxJobAttempts ?? COMPRESS_POOL_MAX_JOB_ATTEMPTS
    this.maxRestartsPerWindow = options?.maxRestartsPerWindow ?? COMPRESS_POOL_MAX_RESTARTS_PER_WINDOW
    this.restartWindowMs = options?.restartWindowMs ?? COMPRESS_POOL_RESTART_WINDOW_MS
  }

  private start() {
    if (this.started || this.unavailable) return
    this.started = true
    for (let i = 0; i < this.size; i++) this.spawnWorker()
  }

  private spawnWorker() {
    if (this.closed || this.unavailable) return
    let worker: Worker
    try {
      worker = this.createWorker()
    } catch {
      // Synchronous constructor failure (invalid/unresolvable worker URL form,
      // unsupported option/path). No worker can run this job. Bound retries
      // with the recovery timer, then terminalize the bounded queue instead of
      // parking admitted promises forever.
      this.syncConstructionFailures++
      if (this.workers.length === 0 && this.syncConstructionFailures >= COMPRESS_POOL_MAX_SYNC_CONSTRUCTION_FAILURES) {
        this.failUnavailable()
        return
      }
      this.scheduleRecovery()
      return
    }
    this.syncConstructionFailures = 0
    worker.on("message", (res: Response) => this.onMessage(worker, res))
    worker.on("error", (err) => this.onError(worker, err))
    worker.on("exit", (code) => {
      // A clean unexpected exit can still strand an in-flight job or remove an
      // idle worker permanently. close() clears workers before termination.
      this.onError(worker, new Error(`compress-worker exited with code ${code}`))
    })
    this.workers.push(worker)
    this.idle.push(worker)
    this.pump()
  }

  private reserveRestartSlot(): boolean {
    const now = Date.now()
    this.restartTimestamps = this.restartTimestamps.filter((time) => now - time < this.restartWindowMs)
    if (this.restartTimestamps.length >= this.maxRestartsPerWindow) return false
    this.restartTimestamps.push(now)
    this.workerRestarts++
    return true
  }

  private replaceWorker() {
    if (this.closed || this.unavailable || this.workers.length >= this.size) return
    if (!this.reserveRestartSlot()) {
      this.scheduleRecovery()
      return
    }
    this.spawnWorker()
  }

  private scheduleRecovery() {
    if (this.closed || this.unavailable || this.recoveryTimer !== undefined) return
    const timer = setTimeout(() => {
      this.recoveryTimer = undefined
      if (this.closed || this.unavailable) return
      while (this.workers.length < this.size) {
        if (!this.reserveRestartSlot()) {
          this.scheduleRecovery()
          return
        }
        this.spawnWorker()
      }
      this.pump()
    }, this.restartWindowMs) as ReturnType<typeof setTimeout> & { unref?: () => void }
    // A suspended pool must not keep a test process or a shutting-down sidecar
    // alive. Pending jobs remain parked (bounded) until close or recovery.
    timer.unref?.()
    this.recoveryTimer = timer
  }

  private onMessage(worker: Worker, res: Response) {
    const job = this.busy.get(worker)
    if (!job) return
    if (job.req.id !== res.id) {
      this.onError(worker, new Error("compress-worker response ID mismatch"))
      return
    }
    this.busy.delete(worker)
    this.inFlightInputEstimatedBytes -= job.estimatedInputBytes
    this.completed++
    this.settle(job)
    job.resolve(res.value)
    this.idle.push(worker)
    this.pump()
  }

  private onError(worker: Worker, err: unknown) {
    // `error` and non-zero `exit` may both fire for one worker. Retire once.
    if (!this.workers.includes(worker)) return
    const job = this.busy.get(worker)
    this.busy.delete(worker)
    const idx = this.workers.indexOf(worker)
    if (idx >= 0) this.workers.splice(idx, 1)
    const idleIdx = this.idle.indexOf(worker)
    if (idleIdx >= 0) this.idle.splice(idleIdx, 1)
    worker.terminate().catch(() => {})
    this.workerCrashes++
    if (job) {
      this.inFlightInputEstimatedBytes -= job.estimatedInputBytes
      this.handleCrashedJob(job, err)
    }
    if (!this.closed && this.workers.length < this.size) this.replaceWorker()
    this.pump()
  }

  private handleCrashedJob(job: Job, err: unknown) {
    if (job.state === "settled") return
    if (job.attempts < this.maxJobAttempts) {
      // Retry on the replacement generation. The request is pure, so replaying
      // it cannot duplicate an effect; the same `id` makes stale responses
      // detectable.
      job.state = "queued"
      this.queue.unshift(job)
      this.queuedInputEstimatedBytes += job.estimatedInputBytes
      this.workerRetries++
      return
    }
    this.settle(job)
    this.failed++
    job.reject(new CompressionAttemptsExhaustedError(err))
  }

  private settle(job: Job) {
    job.state = "settled"
  }

  private failUnavailable() {
    if (this.unavailable || this.closed) return
    this.unavailable = true
    if (this.recoveryTimer !== undefined) {
      clearTimeout(this.recoveryTimer)
      this.recoveryTimer = undefined
    }
    const error = new CompressionWorkerUnavailableError()
    let rejected = 0
    for (const job of [...this.busy.values(), ...this.queue, ...this.waiting]) {
      this.settle(job)
      job.reject(error)
      rejected++
    }
    this.failed += rejected
    this.queuedInputEstimatedBytes = 0
    this.inFlightInputEstimatedBytes = 0
    this.waitingInputEstimatedBytes = 0
    this.busy.clear()
    this.queue = []
    this.waiting = []
    this.idle = []
    this.workers = []
  }

  private pump() {
    if (this.closed || this.unavailable) return
    this.promoteWaiters()
    while (this.idle.length > 0 && this.queue.length > 0) {
      const worker = this.idle.pop()!
      const job = this.queue.shift()!
      this.queuedInputEstimatedBytes -= job.estimatedInputBytes
      this.inFlightInputEstimatedBytes += job.estimatedInputBytes
      job.state = "running"
      job.attempts++
      this.busy.set(worker, job)
      try {
        worker.postMessage(job.req)
      } catch (error) {
        // Structured-clone/worker transport failures must not strand the busy
        // entry or its charged input bytes. onError retries or exhausts it.
        this.onError(worker, error)
        return
      }
    }
  }

  private capacityFor(estimate: number): "standard" | "oversize" | undefined {
    const outstanding = this.queuedInputEstimatedBytes + this.inFlightInputEstimatedBytes
    if (this.queue.length >= this.maxQueuedJobs) return undefined
    if (estimate > this.maxOutstandingInputEstimatedBytes) {
      if (estimate > this.maxSingleInputEstimatedBytes) return undefined
      // O(1) oversized lane: only when nothing else is queued/running, so the
      // pool can never retain two huge inputs or an unbounded backlog behind
      // one. New ordinary submissions wait behind the FIFO waiter.
      if (outstanding !== 0 || this.busy.size !== 0 || this.queue.length !== 0) return undefined
      return "oversize"
    }
    return compressionPoolMayAdmit(
      this.queue.length,
      outstanding,
      estimate,
      this.maxOutstandingInputEstimatedBytes,
      this.maxQueuedJobs,
    )
      ? "standard"
      : undefined
  }

  private promoteWaiters() {
    while (this.waiting.length > 0) {
      const next = this.waiting[0]!
      const lane = this.capacityFor(next.estimatedInputBytes)
      if (lane === undefined) return
      this.waiting.shift()
      this.waitingInputEstimatedBytes -= next.estimatedInputBytes
      next.state = "queued"
      this.queue.push(next)
      this.queuedInputEstimatedBytes += next.estimatedInputBytes
      if (lane === "oversize") this.oversizeAdmissions++
      this.peakOutstandingInputEstimatedBytes = Math.max(
        this.peakOutstandingInputEstimatedBytes,
        this.queuedInputEstimatedBytes + this.inFlightInputEstimatedBytes,
      )
    }
  }

  submit(json: string, options?: { codec?: 1 | 2 | 3; level?: number }): Promise<string | Uint8Array> {
    if (this.closed) return Promise.reject(new CompressionPoolClosedError())
    if (this.unavailable) return Promise.reject(new CompressionWorkerUnavailableError())
    const estimatedInputBytes = json.length * 2
    if (estimatedInputBytes > this.maxSingleInputEstimatedBytes) {
      return Promise.reject(new CompressionInputTooLargeError(this.maxSingleInputEstimatedBytes))
    }
    return new Promise<string | Uint8Array>((resolve, reject) => {
      const job: Job = {
        req: { id: this.nextId++, json, codec: options?.codec, level: options?.level },
        estimatedInputBytes,
        resolve,
        reject,
        attempts: 0,
        state: "waiting",
        waited: false,
      }
      this.start()
      if (this.unavailable) {
        this.settle(job)
        reject(new CompressionWorkerUnavailableError())
        return
      }
      this.waiting.push(job)
      this.waitingInputEstimatedBytes += estimatedInputBytes
      this.peakWaitingJobs = Math.max(this.peakWaitingJobs, this.waiting.length)
      this.peakWaitingInputEstimatedBytes = Math.max(
        this.peakWaitingInputEstimatedBytes,
        this.waitingInputEstimatedBytes,
      )
      this.pump()
      if (job.state === "waiting") {
        if (
          this.waiting.length > this.maxWaitingJobs ||
          this.waitingInputEstimatedBytes > this.maxWaitingInputEstimatedBytes
        ) {
          // Job is the most recent waiter, so it is the safe one to shed: earlier
          // FIFO positions and capacity remain intact.
          const index = this.waiting.lastIndexOf(job)
          if (index >= 0) this.waiting.splice(index, 1)
          this.waitingInputEstimatedBytes -= estimatedInputBytes
          this.admissionRejections++
          this.settle(job)
          reject(new CompressionPoolOverloadedError())
          return
        }
        if (!job.waited) {
          job.waited = true
          this.admissionWaits++
        }
      }
    })
  }

  /** Tear down all workers (call on shutdown / test teardown). */
  async close(): Promise<void> {
    this.closed = true
    if (this.recoveryTimer !== undefined) {
      clearTimeout(this.recoveryTimer)
      this.recoveryTimer = undefined
    }
    const workers = this.workers
    const error = new CompressionPoolClosedError()
    let rejected = 0
    for (const job of this.busy.values()) {
      this.settle(job)
      job.reject(error)
      rejected++
    }
    for (const job of this.queue) {
      this.settle(job)
      job.reject(error)
      rejected++
    }
    for (const job of this.waiting) {
      this.settle(job)
      job.reject(error)
      rejected++
    }
    this.failed += rejected
    this.queuedInputEstimatedBytes = 0
    this.inFlightInputEstimatedBytes = 0
    this.waitingInputEstimatedBytes = 0
    this.workers = []
    this.idle = []
    this.busy.clear()
    this.queue = []
    this.waiting = []
    this.started = false
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})))
  }
}

let pool: CompressPool | undefined
let poolClosing: Promise<void> | undefined
// Diagnostic-only scalars. These count only the last-resort exact synchronous
// attempt after a job has killed two worker generations. Ordinary saturation
// and recoverable worker crashes no longer run compression on the foreground.
// Never retain JSON or result buffers here.
let inlineFallbacks = 0
let inlineFallbackTotalMs = 0
let inlineFallbackMaxMs = 0

function compressInline(json: string, options?: { codec?: 1 | 2 | 3; level?: number }) {
  const start = performance.now()
  try {
    return compressText(json, options)
  } finally {
    const elapsed = Math.max(0, performance.now() - start)
    inlineFallbacks++
    inlineFallbackTotalMs += elapsed
    inlineFallbackMaxMs = Math.max(inlineFallbackMaxMs, elapsed)
  }
}

function getPool(): CompressPool {
  if (!pool) pool = new CompressPool()
  return pool
}

/** Payload-free owner counters; does not create workers or start Core services. */
export function compressPoolStats() {
  const stats = pool?.stats() ?? {
    queuedJobs: 0,
    inFlightJobs: 0,
    waitingJobs: 0,
    waitingInputEstimatedBytes: 0,
    queuedInputEstimatedBytes: 0,
    inFlightInputEstimatedBytes: 0,
    peakOutstandingInputEstimatedBytes: 0,
    peakWaitingJobs: 0,
    peakWaitingInputEstimatedBytes: 0,
    completed: 0,
    failed: 0,
    admissionWaits: 0,
    admissionRejections: 0,
    admissionBypasses: 0,
    oversizeAdmissions: 0,
    workerCrashes: 0,
    workerRestarts: 0,
    workerRetries: 0,
    workerPoolSuspended: 0,
    workerPoolUnavailable: 0,
    syncConstructionFailures: 0,
    maxOutstandingInputEstimatedBytes: COMPRESS_POOL_MAX_OUTSTANDING_INPUT_BYTES,
    maxSingleInputEstimatedBytes: COMPRESS_POOL_MAX_SINGLE_INPUT_BYTES,
    maxQueuedJobs: COMPRESS_POOL_MAX_QUEUED_JOBS,
    maxWaitingJobs: COMPRESS_POOL_MAX_WAITING_JOBS,
    maxWaitingInputEstimatedBytes: COMPRESS_POOL_MAX_WAITING_INPUT_BYTES,
    maxJobAttempts: COMPRESS_POOL_MAX_JOB_ATTEMPTS,
  }
  return {
    ...stats,
    // Retained for sidecar/telemetry compatibility. Recoverable worker crashes
    // no longer disable the pool; only a terminal construction failure does.
    workerPoolDisabled: stats.workerPoolUnavailable,
    inlineFallbacks,
    inlineFallbackTotalMs: Math.round(inlineFallbackTotalMs),
    inlineFallbackMaxMs: Math.round(inlineFallbackMaxMs),
    maxInlineFallbackInputEstimatedBytes: COMPRESS_POOL_INLINE_FALLBACK_MAX_INPUT_BYTES,
  }
}

/**
 * Async, worker-pooled `compressText`. Returns the same `string | Uint8Array`
 * as the sync path: a `string` means the value was kept as TEXT (under
 * threshold or compression gained nothing); a `Uint8Array` is an OCDB frame.
 *
 * Below `THRESHOLD` the codec is a length check and stays on the caller thread
 * exactly as the sync path. Above it, worker execution is the only compression
 * path: saturation waits asynchronously, and one-off worker crashes recover.
 * Only a payload that killed two distinct worker generations gets one final
 * exact synchronous attempt, so a poison payload still yields the real codec
 * result or error instead of a retry loop.
 */
export async function compressTextAsync(
  json: string,
  options?: { codec?: 1 | 2 | 3; level?: number },
): Promise<string | Uint8Array> {
  if (json.length < THRESHOLD) return compressText(json, options)
  try {
    return await getPool().submit(json, options)
  } catch (error) {
    if (error instanceof CompressionAttemptsExhaustedError) {
      if (json.length * 2 <= COMPRESS_POOL_INLINE_FALLBACK_MAX_INPUT_BYTES) return compressInline(json, options)
      // A large payload that killed two distinct worker generations is a hard
      // failure. Surfacing the typed error is bounded and observable; silently
      // blocking the event loop for seconds is not an acceptable fallback.
      throw error
    }
    throw error
  }
}

/** Close the worker pool (idempotent). Exposed for shutdown / test teardown. */
export async function compressPoolClose(): Promise<void> {
  const closing = pool
  pool = undefined
  if (closing) await closing.close()
  if (poolClosing) await poolClosing
  poolClosing = undefined
}
