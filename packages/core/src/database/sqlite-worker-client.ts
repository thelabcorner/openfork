import { Worker } from "node:worker_threads"
import * as Effect from "effect/Effect"
import { sqliteStatementClass } from "./sqlite-diagnostics"
import type { SqlitePlanDiagnostic } from "./sqlite-query-forensics"
import { recordSqliteWorkerTiming, sqliteWorkerTimingEnabled, type SqliteWorkerTiming } from "./sqlite-worker-timing"

export interface SqliteWorkerOptions {
  readonly filename: string
  readonly permitLane?: string
  /** Hard deadline for disposable read-only scan subprocesses. */
  readonly queryTimeoutMs?: number
  /** Maximum in-process semaphore wait; independent of native SQLite busy_timeout. */
  readonly acquireTimeoutMs?: number
  readonly readonly?: boolean
  readonly create?: boolean
  readonly readwrite?: boolean
  readonly timeout?: number
  readonly allowExtension?: boolean
  readonly disableWAL?: boolean
  readonly checkpointOnClose?: boolean
  readonly createTimePragmas?: { readonly page_size: number; readonly auto_vacuum: number }
  readonly workerTiming?: boolean
  readonly workerTimingThresholdMs?: number
}

// A self-contained Node worker avoids depending on source-tree paths in the
// single-file sidecar/Electron bundles. Only native SQL runs here; domain state,
// leases, migration policy and transaction admission remain with their owners.
const source = String.raw`
const { parentPort, workerData: config } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const activity = new Int32Array(config.activity);
let db;
const statements = new Map();
const diagnosed = new Set();
function capturePlan(request) {
  const hash = request.diagnosePlan;
  if (!hash || diagnosed.has(hash)) return;
  diagnosed.add(hash);
  const plan = {
    hash, steps: 0, scans: 0, searches: 0, tempSorts: 0,
    covering: 0, automaticIndexes: 0, status: 'unavailable',
  };
  try {
    // EXPLAIN QUERY PLAN prepares a statement but never executes its SELECT.
    // Bound parameters stay inside the worker; details (identifiers and
    // literals) are discarded before anything crosses the IPC boundary.
    const rows = db.prepare('EXPLAIN QUERY PLAN ' + request.query).all(...request.params);
    plan.steps = rows.length;
    for (const row of rows) {
      const detail = typeof row.detail === 'string' ? row.detail.toUpperCase() : '';
      if (/^SCAN\b/.test(detail)) plan.scans++;
      if (/^SEARCH\b/.test(detail)) plan.searches++;
      if (detail.includes('USE TEMP B-TREE')) plan.tempSorts++;
      if (detail.includes('COVERING INDEX')) plan.covering++;
      if (detail.includes('AUTOMATIC INDEX')) plan.automaticIndexes++;
    }
    plan.status = 'ok';
  } catch {}
  parentPort.postMessage({ planDiagnostic: plan });
}
const error = (cause) => ({
  name: cause?.name, message: cause?.message,
  code: cause?.code, errno: cause?.errno, errcode: cause?.errcode,
});
try {
  db = new DatabaseSync(config.filename, {
    readOnly: config.readonly, timeout: config.timeout,
    allowExtension: config.allowExtension,
    enableForeignKeyConstraints: true, open: true,
  });
  if (config.createTimePragmas) {
    for (const [key, value] of Object.entries(config.createTimePragmas)) {
      try { db.exec('PRAGMA ' + key + ' = ' + value); }
      catch (cause) {
        if (cause?.code !== 'SQLITE_BUSY' && cause?.errcode !== 5 && cause?.errno !== 5) throw cause;
      }
    }
  }
  if (config.disableWAL !== true && config.readonly !== true) db.exec('PRAGMA journal_mode = WAL;');
  parentPort.postMessage({ ready: true });
} catch (cause) {
  parentPort.postMessage({ ready: false, error: error(cause) });
  try { db?.close(); } catch {}
  parentPort.close();
}
parentPort.on('message', (request) => {
  // Shared activity is observable while the native SQLite worker is blocked.
  // No per-query stage messages cross the structured-clone boundary.
  Atomics.store(activity, 0, request.id);
  Atomics.store(activity, 1, 1);
  try {
    let value;
    let timing;
    const workerQueueMs = config.workerTiming && Number.isFinite(request.sentAtMs)
      ? Math.max(0, Number(process.hrtime.bigint()) / 1e6 - request.sentAtMs) : 0;
    if (request.kind === 'close') {
      statements.clear();
      if (config.checkpointOnClose !== false) {
        try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      }
      db.close();
    } else if (request.kind === 'extension') {
      db.loadExtension(request.path);
    } else {
      if (request.diagnosePlan) capturePlan(request);
      const prepareStartedMs = config.workerTiming ? Number(process.hrtime.bigint()) / 1e6 : 0;
      const key = (request.arrays ? 'a:' : 'o:') + request.query;
      let statement = statements.get(key);
      if (statement) { statements.delete(key); statements.set(key, statement); }
      else {
        statement = db.prepare(request.query);
        if (request.arrays) statement.setReturnArrays(true);
        if (request.query.length <= 16 * 1024) {
          statements.set(key, statement);
          if (statements.size > 128) statements.delete(statements.keys().next().value);
        }
      }
      const nativePrepareMs = config.workerTiming
        ? Math.max(0, Number(process.hrtime.bigint()) / 1e6 - prepareStartedMs) : 0;
      statement.setReadBigInts(request.safeIntegers);
      const executeStartedMs = config.workerTiming ? Number(process.hrtime.bigint()) / 1e6 : 0;
      value = statement.all(...request.params);
      const nativeExecuteMs = config.workerTiming
        ? Math.max(0, Number(process.hrtime.bigint()) / 1e6 - executeStartedMs) : 0;
      if (config.workerTiming) timing = { workerQueueMs, nativePrepareMs, nativeExecuteMs };
    }
    Atomics.store(activity, 1, 2);
    parentPort.postMessage({ id: request.id, value, ...(timing ? { timing } : {}) });
    if (request.kind === 'close') parentPort.close();
  } catch (cause) {
    Atomics.store(activity, 1, 2);
    parentPort.postMessage({ id: request.id, error: error(cause) });
  } finally {
    Atomics.store(activity, 1, 0);
    Atomics.store(activity, 0, 0);
  }
});
`

type Request =
  | { kind: "query"; query: string; params: ReadonlyArray<unknown>; arrays: boolean; safeIntegers: boolean; diagnosePlan?: string; sentAtMs?: number }
  | { kind: "extension"; path: string }
  | { kind: "close" }

function restoreError(value: Record<string, unknown>) {
  return Object.assign(new Error(typeof value.message === "string" ? value.message : "SQLite worker failed"), value)
}

export class SqliteWorkerClient {
  private readonly worker: Worker
  private readonly activity = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2))
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: unknown) => void
    kind: string
    sentAtMs?: number
  }>()
  private nextID = 0
  private failed: Error | undefined
  private closing = false
  private closePromise: Promise<void> | undefined
  private readonly timingEnabled: boolean
  private readonly timingThresholdMs: number
  private readonly workerLane: string
  readonly ready: Promise<void>

  constructor(
    options: SqliteWorkerOptions,
    private readonly onPlanDiagnostic?: (entry: SqlitePlanDiagnostic) => void,
    private readonly onTiming?: (entry: SqliteWorkerTiming) => void,
  ) {
    this.timingEnabled = options.workerTiming ?? sqliteWorkerTimingEnabled()
    this.timingThresholdMs = Math.max(1, options.workerTimingThresholdMs ?? 500)
    this.workerLane = options.permitLane ?? "unspecified"
    this.worker = new Worker(source, {
      eval: true,
      workerData: { ...options, workerTiming: this.timingEnabled, activity: this.activity.buffer },
    })
    this.ready = new Promise((resolve, reject) => {
      this.worker.on("message", (message) => {
        if ("ready" in message) {
          if (message.ready) resolve()
          else { const error = restoreError(message.error); reject(error); this.fail(error) }
          return
        }
        if ("planDiagnostic" in message) {
          const entry = message.planDiagnostic as SqlitePlanDiagnostic
          if (this.onPlanDiagnostic) this.onPlanDiagnostic(entry)
          else void Effect.runFork(Effect.logWarning("SQLite runaway query plan", entry))
          return
        }
        const job = this.pending.get(message.id)
        if (!job) return
        this.pending.delete(message.id)
        if (message.error) job.reject(restoreError(message.error))
        else {
          if (job.sentAtMs !== undefined && message.timing) {
            const roundTripMs = Math.max(0, Number(process.hrtime.bigint()) / 1e6 - job.sentAtMs)
            const workerQueueMs = Math.max(0, message.timing.workerQueueMs)
            const nativePrepareMs = Math.max(0, message.timing.nativePrepareMs)
            const nativeExecuteMs = Math.max(0, message.timing.nativeExecuteMs)
            const sample: SqliteWorkerTiming = {
              lane: this.workerLane,
              operation: job.kind,
              roundTripMs,
              workerQueueMs,
              nativePrepareMs,
              nativeExecuteMs,
              deliveryMs: Math.max(0, roundTripMs - workerQueueMs - nativePrepareMs - nativeExecuteMs),
              workerPending: this.pending.size,
            }
            recordSqliteWorkerTiming(sample, this.timingThresholdMs)
            this.onTiming?.(sample)
          }
          job.resolve(message.value)
        }
      })
      this.worker.on("error", (error) => { reject(error); this.fail(error) })
      this.worker.on("exit", (code) => {
        if (this.closing && code === 0 && this.pending.size === 0) return
        const error = new Error(`SQLite worker exited (${code})`)
        reject(error)
        this.fail(error)
      })
    })
  }

  /** O(1), privacy-safe native activity snapshot while the worker is blocked. */
  activitySnapshot() {
    const phase = Atomics.load(this.activity, 1)
    const id = Atomics.load(this.activity, 0)
    const kind = this.pending.get(id)?.kind ?? "unknown"
    return `workerStage=${phase === 1 ? "executing" : phase === 2 ? "replying" : "idle"} workerSql=${phase ? kind : "none"} workerPending=${this.pending.size}`
  }

  private fail(error: Error) {
    this.failed ??= error
    for (const job of this.pending.values()) job.reject(error)
    this.pending.clear()
  }

  async request(request: Request): Promise<unknown> {
    await this.ready
    if (this.failed) throw this.failed
    if (this.closing && request.kind !== "close") throw new Error("SQLite connection is closing")
    // Normal SQL admission holds one scoped connection permit. This final cap
    // also bounds parallel queries issued inside a transaction or raw callers.
    if (request.kind !== "close" && this.pending.size >= 64) throw new Error("SQLite worker admission capacity exceeded")
    const id = ++this.nextID
    const sentAtMs = this.timingEnabled ? Number(process.hrtime.bigint()) / 1e6 : undefined
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve, reject,
        kind: request.kind === "query" ? sqliteStatementClass(request.query) : request.kind,
        ...(sentAtMs === undefined ? {} : { sentAtMs }),
      })
      try { this.worker.postMessage({ ...request, id, ...(sentAtMs === undefined ? {} : { sentAtMs }) }) }
      catch (error) { this.pending.delete(id); reject(error) }
    })
  }

  close(): Promise<void> {
    return this.closePromise ??= this.closeOnce()
  }

  private async closeOnce() {
    this.closing = true
    try { await this.request({ kind: "close" }) }
    finally { await this.worker.terminate() }
  }
}
