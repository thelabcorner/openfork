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

export class DecompressPool {
  private readonly size: number
  private workers: Worker[] = []
  private idle: Worker[] = []
  private busy = new Map<Worker, Job>()
  private queue: Job[] = []
  private parseQueue: ParseJob[] = []
  private parseScheduled = false
  private nextId = 1
  private started = false
  private closed = false
  private retainedBytes = 0
  private peakRetainedBytes = 0
  private parsedJobs = 0
  private parseTotalMs = 0
  private parseMaxMs = 0
  private waiters: Waiter[] = []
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
    if (this.started) return
    this.started = true
    for (let i = 0; i < this.size; i++) this.spawn()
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
    this.busy.delete(worker)
    if (res.error) {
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
      this.onError(worker, new Error("decompress-worker response omitted raw bytes"))
      return
    }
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
    if (!this.closed && this.workers.length < this.size) this.spawn()
    if (job) this.settle(job, () => job.reject(err))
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
      job.retainedBytes > this.maxRetainedBytes ||
      this.maxWaitingJobs <= 0 ||
      this.capacityWaitMs <= 0 ||
      this.waiters.length >= this.maxWaitingJobs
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
        this.capacityWaitTimeouts++
        job.reject(new DecompressPoolCapacityError())
      }, this.capacityWaitMs)
      waiter.timer.unref?.()
    }
    this.waiters.push(waiter)
    this.drainWaiters()
  }

  private drainWaiters() {
    if (this.closed) return
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0]!
      // Defensive: an oversized waiter can never be admitted and must not
      // head-of-line block admissible jobs behind it.
      if (waiter.job.retainedBytes > this.maxRetainedBytes) {
        this.waiters.shift()
        if (waiter.timer !== undefined) clearTimeout(waiter.timer)
        waiter.job.reject(new DecompressPoolCapacityError())
        continue
      }
      if (!this.hasCapacity(waiter.job.retainedBytes)) break
      this.waiters.shift()
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      this.admit(waiter.job)
    }
  }

  submit(bytes: Uint8Array): Promise<{ value: unknown; raw: Uint8Array }> {
    if (this.closed) return Promise.reject(new Error("Decompression pool is closed"))
    // postMessage clones the stored input into a worker and the worker transfers
    // one raw output back. Reserve both before dispatch. The caller's original
    // SQLite buffer exists regardless of worker use; this budget tracks the
    // incremental worker/parse retention.
    const retainedBytes = bytes.byteLength + decodedValueByteLength(bytes)
    // A job larger than the whole budget can never be admitted. Reject it
    // immediately instead of arming a capacity timer that must expire.
    if (retainedBytes > this.maxRetainedBytes) return Promise.reject(new DecompressPoolCapacityError())
    this.start()
    return new Promise<{ value: unknown; raw: Uint8Array }>((resolve, reject) => {
      const job: Job = { req: { id: this.nextId++, bytes }, retainedBytes, resolve, reject }
      if (this.hasCapacity(retainedBytes)) this.admit(job)
      else this.waitForCapacity(job)
    })
  }

  /** Tear down all workers (call on shutdown / test teardown). */
  async close(): Promise<void> {
    this.closed = true
    const workers = this.workers
    const error = new Error("Decompression pool is closed")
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
    this.parseScheduled = false
    this.retainedBytes = 0
    this.started = false
    await Promise.all(workers.map((w) => w.terminate().catch(() => {})))
  }
}

let pool: DecompressPool | undefined
let poolDisabled = false
let poolClosing: Promise<void> | undefined
let inlineFallbacks = 0
let inlineFallbackTotalMs = 0
let inlineFallbackMaxMs = 0
let workerDataErrors = 0
let workerInfrastructureErrors = 0

/** Query without creating the pool, workers or any database/runtime owner. */
export function decompressPoolStats() {
  const stats = pool?.stats() ?? {
    queuedJobs: 0,
    inFlightJobs: 0,
    parseQueuedJobs: 0,
    waitingJobs: 0,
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
  return {
    ...stats,
    poolDisabled: Number(poolDisabled),
    inlineFallbacks,
    inlineFallbackTotalMs: Math.round(inlineFallbackTotalMs),
    inlineFallbackMaxMs: Math.round(inlineFallbackMaxMs),
    workerDataErrors,
    workerInfrastructureErrors,
  }
}

function getPool(): DecompressPool {
  if (!pool) pool = new DecompressPool()
  return pool
}

function decodeSynchronously(bytes: Uint8Array) {
  const raw = decodeValueBytesRaw(bytes)
  return { value: JSON.parse(decoder.decode(raw)), raw }
}

function decodeInlineFallback(bytes: Uint8Array) {
  // Count only exceptional worker fallbacks; small frames deliberately use a
  // synchronous fast path and should not pay timing overhead on every read.
  const start = performance.now()
  try {
    return decodeSynchronously(bytes)
  } finally {
    const elapsed = Math.max(0, performance.now() - start)
    inlineFallbacks++
    inlineFallbackTotalMs += elapsed
    inlineFallbackMaxMs = Math.max(inlineFallbackMaxMs, elapsed)
  }
}

function disablePool() {
  if (poolDisabled) return
  poolDisabled = true
  const closing = pool
  pool = undefined
  if (closing) poolClosing = closing.close().catch(() => {})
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
 * rows. Only infrastructure failure retires the pool for the process.
 */
function isDataError(error: unknown): boolean {
  return (
    error instanceof OCDBFrameError ||
    error instanceof SyntaxError ||
    (error instanceof Error && (error.name === "OCDBFrameError" || error.name === "SyntaxError"))
  )
}

/**
 * Async, worker-pooled `decodeValueBytesObject`. Returns the same
 * `{ value, raw }` as the sync path. Used by the read path when
 * `OPENCODE_SEAL_WORKERS` is on and the payload is large enough that the
 * worker round-trip beats a main-thread decompress.
 */
export async function decompressValueAsync(bytes: Uint8Array): Promise<{ value: unknown; raw: Uint8Array }> {
  // Centralize the worker admission policy here. Callers such as semantic
  // backfill used to send every tiny frame through a worker while the event read
  // path independently kept a 64 KiB threshold. One owner prevents those paths
  // from drifting and makes small-frame decode a sync fast path. The threshold
  // is on the DECODED length so a tiny compressed frame that expands to a jumbo
  // JSON value cannot bypass the pool.
  if (!shouldUseDecompressPool(bytes)) return decodeSynchronously(bytes)
  if (poolDisabled) return decodeInlineFallback(bytes)
  try {
    return await getPool().submit(bytes)
  } catch (error) {
    // Capacity is ordinary backpressure, not evidence that worker packaging or
    // execution is broken. Decode this one value synchronously and keep the pool
    // available for later jumbo values.
    if (error instanceof DecompressPoolCapacityError) return decodeInlineFallback(bytes)
    // Corrupt frame or malformed JSON is a data defect. Re-throw it without
    // retiring the pool: one bad row must not force every later jumbo read onto
    // the main thread for the lifetime of the process.
    if (isDataError(error)) {
      workerDataErrors++
      throw error
    }
    // Retrieval correctness cannot depend on worker packaging. If a production
    // worker infrastructure fails, permanently retire the pool for this process
    // and decode on the caller rather than surfacing a false data-corruption
    // error. There is no unbounded retry loop.
    workerInfrastructureErrors++
    disablePool()
    return decodeInlineFallback(bytes)
  }
}

/** Close the worker pool (idempotent). Exposed for shutdown / test teardown. */
export async function decompressPoolClose(): Promise<void> {
  const closing = pool
  pool = undefined
  if (closing) await closing.close()
  if (poolClosing) await poolClosing
  poolClosing = undefined
  poolDisabled = false
}
