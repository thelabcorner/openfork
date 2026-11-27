import { Worker } from "node:worker_threads"
import * as Effect from "effect/Effect"
import type { SqliteWorkerOptions } from "./sqlite-worker-client"
import type { SqlitePlanDiagnostic } from "./sqlite-query-forensics"
import { sqliteStatementClass } from "./sqlite-diagnostics"
import { recordSqliteWorkerTiming, sqliteWorkerTimingEnabled, type SqliteWorkerTiming } from "./sqlite-worker-timing"


type Request =
  | { kind: "query"; query: string; params: ReadonlyArray<unknown>; arrays: boolean; safeIntegers: boolean; diagnosePlan?: string; sentAtMs?: number }
  | { kind: "extension"; path: string }
  | { kind: "serialize" }
  | { kind: "close" }

const restoreError = (value: Record<string, unknown>): Error =>
  Object.assign(new Error(typeof value.message === "string" ? value.message : "SQLite worker failure"), value)

type TimingResponse = { workerQueueMs: number; nativePrepareMs: number; nativeExecuteMs: number }

export class SqliteBunWorkerClient {
  private readonly worker: Worker
  private readonly pending = new Map<number, {
    resolve: (value: any) => void
    reject: (error: unknown) => void
    sentAtMs?: number
    kind: string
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
    // Keep the source-relative URL expression inline at the Worker call.
    // Bun's standalone bundler recognizes this form alongside its explicit
    // secondary worker entrypoint; a URL first stored in an intermediate
    // variable can resolve to B:\~BUN\root\*.ts at runtime instead of to
    // the executable's embedded module.
    this.worker = new Worker(new URL("./sqlite-bun-worker.ts", import.meta.url), {
      workerData: { ...options, workerTiming: this.timingEnabled },
    })
    this.ready = new Promise((resolve, reject) => {
      this.worker.on("message", (message) => {
        if ("ready" in message) {
          if (message.ready) resolve()
          else {
            const error = restoreError(message.error)
            reject(error)
            this.fail(error)
          }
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
            const timing = message.timing as TimingResponse
            const roundTripMs = Math.max(0, Number(process.hrtime.bigint()) / 1e6 - job.sentAtMs)
            const workerQueueMs = Math.max(0, timing.workerQueueMs)
            const nativePrepareMs = Math.max(0, timing.nativePrepareMs)
            const nativeExecuteMs = Math.max(0, timing.nativeExecuteMs)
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
      this.worker.on("error", (error) => {
        reject(error)
        this.fail(error)
      })
      this.worker.on("exit", (code) => {
        if (this.closing && code === 0 && this.pending.size === 0) return
        const error = new Error(`SQLite Bun worker exited (${code})`)
        reject(error)
        this.fail(error)
      })
    })
  }

  private fail(error: Error) {
    this.failed ??= error
    for (const job of this.pending.values()) job.reject(error)
    this.pending.clear()
  }

  async request<T = unknown>(request: Request): Promise<T> {
    await this.ready
    if (this.failed) throw this.failed
    if (this.closing && request.kind !== "close") throw new Error("SQLite connection is closing")
    if (request.kind !== "close" && this.pending.size >= 64) throw new Error("SQLite worker admission capacity exceeded")
    const id = ++this.nextID
    const sentAtMs = this.timingEnabled ? Number(process.hrtime.bigint()) / 1e6 : undefined
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject,
        ...(sentAtMs === undefined ? {} : { sentAtMs }),
        kind: request.kind === "query" ? sqliteStatementClass(request.query) : request.kind,
      })
      try { this.worker.postMessage({ ...request, id, ...(sentAtMs === undefined ? {} : { sentAtMs }) }) }
      catch (cause) { this.pending.delete(id); reject(cause) }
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