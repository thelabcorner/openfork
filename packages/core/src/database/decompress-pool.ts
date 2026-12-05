/**
 * Epoch-3 worker-thread pool for ChunkDB read-path decompression.
 *
 * The read path's hot cost for promoted (externalized) payloads is
 * `decodeValueBytesObject` (decompress + JSON.parse + sha256 source bytes). For
 * jumbo payloads (up to ~32MiB) a single synchronous decompress blocks the read
 * fiber for ~120ms; a wide batch of references serializes that cost. This pool
 * moves the work onto 2–4 worker threads so decompresses run IN PARALLEL and
 * the main thread stays free for other reads — preventing the clog that a single
 * large replay would otherwise cause.
 *
 * Design mirrors compress-pool.ts:
 * - Lazily spawned singleton pool (sized once on first `decompressValueAsync`).
 * - Least-busy dispatch; jobs queue and drain as workers report back.
 * - Results matched by monotonic `id`; the raw `Uint8Array` buffer is
 *   transferred (zero-copy) back to the main thread.
 * - Worker death rejects the in-flight job and respawns a replacement.
 *
 * `decompressValueAsync` returns the same `{ value, raw }` as the sync
 * `decodeValueBytesObject` so the read path can swap it in behind a flag.
 */
import { Worker } from "node:worker_threads"
import os from "node:os"
import { performance } from "node:perf_hooks"
import { OCDBFrameError, decodeValueBytesRaw, decodedValueByteLength } from "./json-codec"

declare const OPENCODE_CHUNKDB_DECOMPRESS_WORKER_PATH: string | undefined
const workerUrl = new URL(
  typeof OPENCODE_CHUNKDB_DECOMPRESS_WORKER_PATH === "string"
    ? OPENCODE_CHUNKDB_DECOMPRESS_WORKER_PATH
    : "./decompress-worker.ts",
  import.meta.url,
)
const decoder = new TextDecoder()
export const DECOMPRESS_POOL_MIN_BYTES = 64 * 1024

/**
 * Worker admission is decided by the DECODED payload length, not the stored
 * frame length. A highly compressible jumbo JSON value can have a tiny frame
 * (a few KiB) while still requiring a multi-MiB main-thread decode; gating on
 * stored bytes silently sends that work to the caller. `number` is treated as
 * an already-known decoded length for tests and legacy callers.
 */
export function shouldUseDecompressPool(bytes: number | Uint8Array): boolean {
  if (typeof bytes === "number") return bytes >= DECOMPRESS_POOL_MIN_BYTES
  try {
    return decodedValueByteLength(bytes) >= DECOMPRESS_POOL_MIN_BYTES
  } catch {
    // A corrupt frame has no trustworthy length. Let the worker/decode path
    // fail it closed instead of classifying it as a small sync payload.
    return true
  }
}

type Request = { id: number; bytes: Uint8Array }
type Response = { id: number; raw?: Uint8Array; error?: { name: string; message: string } }

interface Job {
  req: Request
  retainedBytes: number
  settled?: boolean
  resolve: (value: { value: unknown; raw: Uint8Array }) => void
  reject: (error: unknown) => void
}

interface ParseJob {
  readonly job: Job
  readonly raw: Uint8Array
}

interface Waiter {
  readonly job: Job
  timer?: ReturnType<typeof setTimeout>
}

const DEFAULT_MAX_RETAINED_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_WAITING_INPUT_BYTES = 128 * 1024 * 1024
// The frame decoder's raw-length pre-cap is 128 MiB. Reserve both stored and
// decoded bytes, but admit such a value exclusively rather than overcommit.
const DEFAULT_MAX_SINGLE_RETAINED_BYTES = 256 * 1024 * 1024
export const DECOMPRESS_POOL_MAX_WAITING_JOBS = 64
// Safety valve, not a throughput policy: a bounded waiter should normally be
// admitted as in-flight jobs settle. The deadline only prevents a permanently
// stuck worker from holding a read forever. Measured worst case (Node 24,
// 12 x 32 MiB, six loads) settles in ~2.2 s; 10 s leaves headroom without
// hiding an unbounded queue.
export const DECOMPRESS_POOL_CAPACITY_WAIT_MS = 10_000

export class DecompressPoolCapacityError extends Error {
  constructor() {
    super("Decompression pool byte budget is full")
    this.name = "DecompressPoolCapacityError"
  }
}

export class DecompressWorkerUnavailableError extends Error {
  constructor(message = "Decompression workers are temporarily unavailable", cause?: unknown) {
    super(message, { cause })
    this.name = "DecompressWorkerUnavailableError"
  }
}

export class DecompressPool {
  private readonly size: number
  private workers: Worker[] = []
  private idle: Worker[] = []
  private busy = new Map<Worker, Job>()
  private queue: Job[] = []
  private parseQueue: ParseJob[] = []
  private parseScheduled = false
  private nextId = 1
  private closed = false
  private closePromise?: Promise<void>
  private closeReason = new Error("Decompression pool is closed")
  private restartWindowStartedAt = performance.now()
  private restartFailures = 0
  private static readonly RESTART_WINDOW_MS = 30_000
  private static readonly MAX_RESTART_FAILURES = 8
  private retainedBytes = 0
  private peakRetainedBytes = 0
  private parsedJobs = 0
  private parseTotalMs = 0
  private parseMaxMs = 0
  private waiters: Waiter[] = []
  private waitingInputBytes = 0
  private capacityWaits = 0
  private capacityWaitTimeouts = 0

  constructor(
    size?: number,
    private readonly createWorker: () => Worker = () => new Worker(workerUrl),
    private readonly maxRetainedBytes = DEFAULT_MAX_RETAINED_BYTES,
    // Bun can drain recursively-scheduled setImmediate callbacks in one check
    // phase before timers get a chance to run. A zero-delay timer gives each
    // jumbo parse a real event-loop boundary in both Bun and Node.
    private readonly scheduleParse: (task: () => void) => void = (task) => setTimeout(task, 0),
    // Capacity backpressure is bounded: waiters retain only the caller-owned
    // input reference, never a copy. Zero disables waiting (legacy immediate
    // capacity fallback, used by tests and the worst-case benchmark).
    private readonly maxWaitingJobs = DECOMPRESS_POOL_MAX_WAITING_JOBS,
    private readonly capacityWaitMs = DECOMPRESS_POOL_CAPACITY_WAIT_MS,
    private readonly maxWaitingInputBytes = DEFAULT_MAX_WAITING_INPUT_BYTES,
    private readonly maxSingleRetainedBytes = maxRetainedBytes,
  ) {
    const cpus = Math.max(1, os.cpus().length)
    this.size = size ?? Math.min(4, Math.max(2, cpus - 1))
  }

  private settle(job: Job, callback: () => void) {
    if (job.settled) return
    job.settled = true
    this.retainedBytes = Math.max(0, this.retainedBytes - job.retainedBytes)
    callback()
    this.drainWaiters()
  }

  /** Scalar-only; never touches queued request bytes or parsed values. */
  stats() {
    return {
      queuedJobs: this.queue.length,
      inFlightJobs: this.busy.size,
      parseQueuedJobs: this.parseQueue.length,
      waitingJobs: this.waiters.length,
      waitingInputBytes: this.waitingInputBytes,
      maxWaitingInputBytes: this.maxWaitingInputBytes,
      maxSingleRetainedBytes: this.maxSingleRetainedBytes,
      maxWaitingJobs: this.maxWaitingJobs,
      capacityWaits: this.capacityWaits,
      capacityWaitTimeouts: this.capacityWaitTimeouts,
      retainedEstimatedBytes: this.retainedBytes,
      peakRetainedEstimatedBytes: this.peakRetainedBytes,
      maxRetainedEstimatedBytes: this.maxRetainedBytes,
      parsedJobs: this.parsedJobs,
      parseTotalMs: Math.round(this.parseTotalMs),
      parseMaxMs: Math.round(this.parseMaxMs),
    }
  }

  private start() {
    if (this.closed) return
    const now = performance.now()
    if (now - this.restartWindowStartedAt >= DecompressPool.RESTART_WINDOW_MS) {
      this.restartWindowStartedAt = now
      this.restartFailures = 0
    }
    while (this.workers.length < this.size) {
      if (this.restartFailures >= DecompressPool.MAX_RESTART_FAILURES) {
        if (this.workers.length === 0) void this.close(new DecompressWorkerUnavailableError("Decompression worker restart budget exhausted"))
        return
      }
      try {
        this.spawn()
      } catch (error) {
        this.restartFailures++
        // A partial pool remains useful. If no worker exists, however, every
        // admitted owner must settle rather than wait on an impossible queue.
        if (this.workers.length === 0) void this.close(new DecompressWorkerUnavailableError(error instanceof Error ? error.message : String(error), error))
        return
      }
    }
  }

  private spawn() {
    if (this.closed) return
    const worker = this.createWorker()
    worker.on("message", (res: Response) => this.onMessage(worker, res))
    worker.on("error", (err) => this.onError(worker, err))
    worker.on("exit", (code) => {
      this.onError(worker, new Error(`decompress-worker exited with code ${code}`))
    })
    this.workers.push(worker)
    this.idle.push(worker)
  }

  private onMessage(worker: Worker, res: Response) {
    const job = this.busy.get(worker)
    if (!job) return
    if (job.req.id !== res.id) {
      this.onError(worker, new Error("decompress-worker response ID mismatch"))
      return
    }
    if (res.error) {
      this.busy.delete(worker)
      // A data error is not a broken worker. Reject only this job, keep the
      // worker idle, and let the caller fail the corrupt row closed. Retiring
      // the whole pool here would turn one bad frame into a process-lifetime
      // synchronous decode path.
      this.idle.push(worker)
      this.settle(job, () => job.reject(reconstructWorkerError(res.error!)))
      this.drain()
      return
    }
    if (res.raw === undefined) {
      // Keep the active owner in busy until onError retires it. Removing it
      // first strands the Promise and its retained-byte reservation forever.
      this.onError(worker, new Error("decompress-worker response omitted raw bytes"))
      return
    }
    this.busy.delete(worker)
    // Output bytes were reserved at admission from the frame's authoritative
    // raw-length header. Do not discover/account them only after several workers
    // have already completed: that would allow the nominal budget to overshoot
    // by N concurrent jumbo results.
    this.parseQueue.push({ job, raw: res.raw })
    this.scheduleNextParse()
    this.idle.push(worker)
    this.drain()
  }

  private scheduleNextParse() {
    if (this.closed || this.parseScheduled || this.parseQueue.length === 0) return
    this.parseScheduled = true
    this.scheduleParse(() => {
      this.parseScheduled = false
      if (this.closed) return
      const next = this.parseQueue.shift()
      if (!next) return
      this.settle(next.job, () => {
        const started = performance.now()
        try {
          // Keep parsing on the main thread to avoid structured-clone cost, but
          // parse at most ONE worker completion per event-loop turn. Previously
          // four workers completing together could run four large JSON.parse
          // calls back-to-back in message callbacks and stall every Session for
          // the sum of their costs. The scheduler provides an explicit fairness
          // boundary without changing the canonical parsed object shape.
          next.job.resolve({ value: JSON.parse(decoder.decode(next.raw)), raw: next.raw })
        } catch (error) {
          next.job.reject(error)
        } finally {
          const elapsed = Math.max(0, performance.now() - started)
          this.parsedJobs++
          this.parseTotalMs += elapsed
          this.parseMaxMs = Math.max(this.parseMaxMs, elapsed)
        }
      })
      this.scheduleNextParse()
    })
  }

  private onError(worker: Worker, err: unknown) {
    // error and exit can both fire for one worker. Retire it exactly once.
    if (!this.workers.includes(worker)) return
    const job = this.busy.get(worker)
    this.busy.delete(worker)
    const idx = this.workers.indexOf(worker)
    if (idx >= 0) this.workers.splice(idx, 1)
    const idleIdx = this.idle.indexOf(worker)
    if (idleIdx >= 0) this.idle.splice(idleIdx, 1)
    worker.terminate().catch(() => {})
    const now = performance.now()
    if (now - this.restartWindowStartedAt >= DecompressPool.RESTART_WINDOW_MS) {
      this.restartWindowStartedAt = now
      this.restartFailures = 0
    }
    this.restartFailures++
    if (job) this.settle(job, () => job.reject(new DecompressWorkerUnavailableError(err instanceof Error ? err.message : String(err), err)))
    // Never respawn idle failed workers in a self-sustaining error/exit loop.
    // Only actual queued work or a new submission warrants replacement.
    if (this.queue.length > 0) this.start()
    this.drain()
  }

  private drain() {
    while (this.idle.length > 0 && this.queue.length > 0) {
      const worker = this.idle.pop()!
      const job = this.queue.shift()!
      this.busy.set(worker, job)
      // NOTE: no transfer list here — the input bytes are CLONED, never
      // transferred. Transferring would detach the caller's buffer (the same
      // frame can be decoded again after a cache eviction), and a Node Buffer
      // view into a shared pool cannot be transferred at all (DataCloneError).
      try {
        worker.postMessage(job.req)
      } catch (error) {
        this.onError(worker, error)
      }
    }
  }

  private hasCapacity(retainedBytes: number) {
    if (retainedBytes > this.maxRetainedBytes) {
      return retainedBytes <= this.maxSingleRetainedBytes && this.retainedBytes === 0 && this.busy.size === 0 && this.queue.length === 0 && this.parseQueue.length === 0
    }
    return retainedBytes <= this.maxRetainedBytes && this.retainedBytes + retainedBytes <= this.maxRetainedBytes
  }

  private admit(job: Job) {
    this.retainedBytes += job.retainedBytes
    this.peakRetainedBytes = Math.max(this.peakRetainedBytes, this.retainedBytes)
    this.queue.push(job)
    this.drain()
  }

  private waitForCapacity(job: Job) {
    if (
      job.retainedBytes > this.maxSingleRetainedBytes ||
      this.maxWaitingJobs <= 0 ||
      this.capacityWaitMs <= 0 ||
      this.waiters.length >= this.maxWaitingJobs ||
      this.waitingInputBytes + job.req.bytes.byteLength > this.maxWaitingInputBytes
    ) {
      job.reject(new DecompressPoolCapacityError())
      return
    }
    this.capacityWaits++
    const waiter: Waiter = { job }
    if (this.capacityWaitMs > 0) {
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index < 0) return
        this.waiters.splice(index, 1)
        this.waitingInputBytes -= job.req.bytes.byteLength
        this.capacityWaitTimeouts++
        job.reject(new DecompressPoolCapacityError())
        // Expiring the FIFO head can make smaller followers admissible even
        // without any new completion. Do not leave free capacity stranded.
        this.drainWaiters()
      }, this.capacityWaitMs)
      waiter.timer.unref?.()
    }
    this.waiters.push(waiter)
    this.waitingInputBytes += job.req.bytes.byteLength
    this.drainWaiters()
  }

  private drainWaiters() {
    if (this.closed) return
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0]!
      // Defensive: an oversized waiter can never be admitted and must not
      // head-of-line block admissible jobs behind it.
      if (waiter.job.retainedBytes > this.maxSingleRetainedBytes) {
        this.waiters.shift()
        this.waitingInputBytes -= waiter.job.req.bytes.byteLength
        if (waiter.timer !== undefined) clearTimeout(waiter.timer)
        waiter.job.reject(new DecompressPoolCapacityError())
        continue
      }
      if (!this.hasCapacity(waiter.job.retainedBytes)) break
      this.waiters.shift()
      this.waitingInputBytes -= waiter.job.req.bytes.byteLength
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      this.admit(waiter.job)
    }
  }

  submit(bytes: Uint8Array): Promise<{ value: unknown; raw: Uint8Array }> {
    if (this.closed) return Promise.reject(this.closeReason)
    // postMessage clones the stored input into a worker and the worker transfers
    // one raw output back. Reserve both before dispatch. The caller's original
    // SQLite buffer exists regardless of worker use; this budget tracks the
    // incremental worker/parse retention.
    let retainedBytes: number
    try {
      retainedBytes = bytes.byteLength + decodedValueByteLength(bytes)
    } catch (error) {
      return Promise.reject(error)
    }
    // A job larger than the whole budget can never be admitted. Reject it
    // immediately instead of arming a capacity timer that must expire.
    if (retainedBytes > this.maxSingleRetainedBytes) return Promise.reject(new DecompressPoolCapacityError())
    this.start()
    if (this.closed) return Promise.reject(this.closeReason)
    return new Promise<{ value: unknown; raw: Uint8Array }>((resolve, reject) => {
      const job: Job = { req: { id: this.nextId++, bytes }, retainedBytes, resolve, reject }
      // Every arrival participates in the same FIFO admission order. Small
      // jobs cannot starve an older large job by repeatedly bypassing it.
      if (this.waiters.length === 0 && this.hasCapacity(retainedBytes)) this.admit(job)
      else this.waitForCapacity(job)
    })
  }

  /** Tear down all workers (call on shutdown / test teardown). */
  isClosed(): boolean { return this.closed }

  close(error = new Error("Decompression pool is closed")): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.closeReason = error
    const workers = this.workers
    for (const job of this.busy.values()) this.settle(job, () => job.reject(error))
    for (const job of this.queue) this.settle(job, () => job.reject(error))
    for (const item of this.parseQueue) this.settle(item.job, () => item.job.reject(error))
    for (const waiter of this.waiters) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      waiter.job.reject(error)
    }
    this.workers = []
    this.idle = []
    this.busy.clear()
    this.queue = []
    this.parseQueue = []
    this.waiters = []
    this.waitingInputBytes = 0
    this.parseScheduled = false
    this.retainedBytes = 0
    this.closePromise = Promise.all(workers.map((w) => w.terminate().catch(() => {}))).then(() => {})
    return this.closePromise
  }
}

function emptyPoolStats() {
  return {
    queuedJobs: 0,
    inFlightJobs: 0,
    parseQueuedJobs: 0,
    waitingJobs: 0,
    waitingInputBytes: 0,
    maxWaitingInputBytes: DEFAULT_MAX_WAITING_INPUT_BYTES,
    maxSingleRetainedBytes: DEFAULT_MAX_SINGLE_RETAINED_BYTES,
    maxWaitingJobs: DECOMPRESS_POOL_MAX_WAITING_JOBS,
    capacityWaits: 0,
    capacityWaitTimeouts: 0,
    retainedEstimatedBytes: 0,
    peakRetainedEstimatedBytes: 0,
    maxRetainedEstimatedBytes: DEFAULT_MAX_RETAINED_BYTES,
    parsedJobs: 0,
    parseTotalMs: 0,
    parseMaxMs: 0,
  }
}

function decodeSynchronously(bytes: Uint8Array) {
  const raw = decodeValueBytesRaw(bytes)
  return { value: JSON.parse(decoder.decode(raw)), raw }
}

function reconstructWorkerError(error: { name: string; message: string }) {
  // Preserve the codec error's class identity so callers/tests that use
  // `instanceof OCDBFrameError` keep the same fail-closed contract as the sync
  // path. The worker message already includes the class prefix.
  if (error.name === "OCDBFrameError") {
    const prefix = "OpenFork ChunkDB frame error: "
    return new OCDBFrameError(error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message)
  }
  if (error.name === "SyntaxError") return new SyntaxError(error.message)
  const reconstructed = new Error(error.message)
  reconstructed.name = error.name
  return reconstructed
}

/**
 * Corrupt frame / malformed JSON is data failure, not evidence that worker
 * execution is broken. Fail this value closed and keep the pool for healthy
 * rows. Worker transport faults have a separate typed infrastructure error.
 */
function isDataError(error: unknown): boolean {
  return (
    error instanceof OCDBFrameError ||
    error instanceof SyntaxError ||
    (error instanceof Error && (error.name === "OCDBFrameError" || error.name === "SyntaxError"))
  )
}

/** One process-local lifecycle and admission authority. Ordinary pressure must
 * never escape the byte budget by doing jumbo decompression on the host thread.
 * Reads are pure, so one infrastructure retry is safe; a dead generation is
 * retired once and recreated on demand after cooldown, not on an idle timer. */
export class DecompressPoolOwner {
  private pool?: DecompressPool
  private closing?: Promise<void>
  private retryAt = 0
  private workerDataErrors = 0
  private workerInfrastructureErrors = 0
  private workerCapacityErrors = 0
  private workerRetries = 0

  constructor(
    private readonly createPool = () => new DecompressPool(undefined, undefined, undefined, undefined, undefined, undefined, DEFAULT_MAX_WAITING_INPUT_BYTES, DEFAULT_MAX_SINGLE_RETAINED_BYTES),
    private readonly now = () => performance.now(),
    private readonly cooldownMs = 30_000,
  ) {}

  stats() {
    return {
      ...(this.pool?.stats() ?? emptyPoolStats()),
      poolDisabled: Number(Boolean(this.closing) || this.now() < this.retryAt),
      // Compatibility scalars: jumbo inline fallback has been removed.
      inlineFallbacks: 0,
      inlineFallbackTotalMs: 0,
      inlineFallbackMaxMs: 0,
      workerDataErrors: this.workerDataErrors,
      workerInfrastructureErrors: this.workerInfrastructureErrors,
      workerCapacityErrors: this.workerCapacityErrors,
      workerRetries: this.workerRetries,
    }
  }

  private acquire(): DecompressPool {
    if (this.closing || this.now() < this.retryAt) throw new DecompressWorkerUnavailableError()
    if (!this.pool) {
      try { this.pool = this.createPool() }
      catch (error) {
        this.retryAt = this.now() + this.cooldownMs
        throw new DecompressWorkerUnavailableError(undefined, error)
      }
    }
    return this.pool
  }

  private retire(pool: DecompressPool, cooldown: boolean): Promise<void> {
    // A late failure from an old generation must not retire its successor.
    if (this.pool !== pool) return this.closing ?? Promise.resolve()
    this.pool = undefined
    if (cooldown) this.retryAt = this.now() + this.cooldownMs
    const closing = pool.close().catch(() => {})
    this.closing = closing
    void closing.then(() => { if (this.closing === closing) this.closing = undefined })
    return closing
  }

  async decode(bytes: Uint8Array): Promise<{ value: unknown; raw: Uint8Array }> {
    if (!shouldUseDecompressPool(bytes)) return decodeSynchronously(bytes)
    const pool = this.acquire()
    for (let attempt = 0; ; attempt++) {
      try { return await pool.submit(bytes) }
      catch (error) {
        if (error instanceof DecompressPoolCapacityError) {
          this.workerCapacityErrors++
          throw error
        }
        if (isDataError(error)) {
          this.workerDataErrors++
          throw error
        }
        this.workerInfrastructureErrors++
        if (pool.isClosed()) {
          await this.retire(pool, true)
          throw error
        }
        if (attempt >= 1 || this.pool !== pool) throw error
        this.workerRetries++
      }
    }
  }

  async close(): Promise<void> {
    this.retryAt = 0
    const pool = this.pool
    if (pool) await this.retire(pool, false)
    else if (this.closing) await this.closing
  }
}

const owner = new DecompressPoolOwner()

/** Query without constructing workers or any database/runtime owner. */
export function decompressPoolStats() { return owner.stats() }
export function decompressValueAsync(bytes: Uint8Array) { return owner.decode(bytes) }
export function decompressPoolClose(): Promise<void> { return owner.close() }
