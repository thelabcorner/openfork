import { describe, expect, test } from "bun:test"
import {
  CompressPool,
  CompressionAttemptsExhaustedError,
  CompressionPoolClosedError,
  CompressionPoolOverloadedError,
  CompressionWorkerUnavailableError,
} from "./compress-pool"
import { compressText, decodeStored } from "./json-codec"

type Request = { id: number; json: string; codec?: 1 | 2 | 3; level?: number }
type Response =
  | { id: number; kind: "string"; value: string }
  | { id: number; kind: "bytes"; value: Uint8Array }
type Listener = (value: never) => void

class FakeWorker {
  readonly handlers = new Map<string, Listener[]>()
  terminated = false
  onPost: (request: Request) => void = () => {}

  on(event: string, listener: Listener) {
    const listeners = this.handlers.get(event) ?? []
    listeners.push(listener)
    this.handlers.set(event, listeners)
    return this
  }

  postMessage(request: Request) {
    this.onPost(request)
  }

  terminate() {
    if (this.terminated) return Promise.resolve(0)
    this.terminated = true
    queueMicrotask(() => this.emit("exit", 0 as never))
    return Promise.resolve(0)
  }

  emit(event: string, value: never) {
    for (const listener of [...(this.handlers.get(event) ?? [])]) listener(value)
  }

  respond(request: Request) {
    const value = compressText(
      request.json,
      request.codec !== undefined ? { codec: request.codec, level: request.level } : undefined,
    )
    const response: Response =
      typeof value === "string"
        ? { id: request.id, kind: "string", value }
        : { id: request.id, kind: "bytes", value }
    queueMicrotask(() => this.emit("message", response as never))
  }

  crash(message: string) {
    queueMicrotask(() => this.emit("error", new Error(message) as never))
  }
}

function fakeWorker(mode: "respond" | "crash" | "silent", label: string): FakeWorker {
  const worker = new FakeWorker()
  worker.onPost = (request) => {
    if (mode === "silent") return
    if (mode === "crash") return worker.crash(`fake crash ${label}`)
    worker.respond(request)
  }
  return worker
}

const asWorker = (worker: FakeWorker) => worker as unknown as import("node:worker_threads").Worker

const payload = (repeat: number) =>
  JSON.stringify({
    kind: "compress-pool-recovery",
    items: Array.from({ length: repeat }, (_, index) => ({
      index,
      path: "packages/core/src/database/compress-pool.ts",
      note: "worker recovery payload",
    })),
  })

describe("compression pool worker generation recovery", () => {
  test("a permanently throwing Worker constructor terminalizes admitted jobs", async () => {
    const pool = new CompressPool({
      size: 1,
      maxRestartsPerWindow: 2,
      restartWindowMs: 20,
      createWorker: () => {
        throw new Error("missing worker asset")
      },
    })
    const started = Date.now()
    const error = await pool.submit(payload(600)).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(CompressionWorkerUnavailableError)
    expect(Date.now() - started).toBeLessThan(500)
    const stats = pool.stats()
    expect(stats.workerPoolUnavailable).toBe(1)
    expect(stats.workerPoolSuspended).toBe(0)
    expect(stats.queuedJobs + stats.waitingJobs + stats.inFlightJobs).toBe(0)
    expect(stats.failed).toBe(1)
    await expect(pool.submit(payload(600))).rejects.toBeInstanceOf(CompressionWorkerUnavailableError)
    await pool.close()
  })

  test("a transient construction failure recovers without terminalizing the pool", async () => {
    let created = 0
    const pool = new CompressPool({
      size: 1,
      restartWindowMs: 10,
      createWorker: () => {
        if (created++ === 0) throw new Error("transient constructor failure")
        return asWorker(fakeWorker("respond", "recovered"))
      },
    })
    const json = payload(600)
    const frame = await pool.submit(json)
    expect(decodeStored(frame)).toBe(json)
    const stats = pool.stats()
    expect(stats.workerPoolUnavailable).toBe(0)
    expect(stats.syncConstructionFailures).toBe(0)
    expect(stats.completed).toBe(1)
    expect(stats.failed).toBe(0)
    await pool.close()
  })

  test("one worker crash retries the same job on a replacement generation", async () => {
    let created = 0
    const pool = new CompressPool({
      size: 1,
      createWorker: () => {
        const index = created++
        return asWorker(fakeWorker(index === 0 ? "crash" : "respond", String(index)))
      },
    })
    const json = payload(600)
    const frame = await pool.submit(json)
    expect(decodeStored(frame)).toBe(json)
    expect(Buffer.from(frame as Uint8Array).equals(Buffer.from(compressText(json) as Uint8Array))).toBe(true)
    const stats = pool.stats()
    expect(stats.completed).toBe(1)
    expect(stats.failed).toBe(0)
    expect(stats.workerCrashes).toBe(1)
    expect(stats.workerRetries).toBe(1)
    expect(stats.workerRestarts).toBe(1)
    expect(created).toBe(2)
    expect(stats.workerPoolSuspended).toBe(0)
    await pool.close()
  })

  test("two worker crashes for the same payload surface attempts-exhausted, not a spawn loop", async () => {
    let created = 0
    const pool = new CompressPool({
      size: 1,
      maxJobAttempts: 2,
      createWorker: () => asWorker(fakeWorker("crash", String(created++))),
    })
    const error = await pool.submit(payload(600)).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(CompressionAttemptsExhaustedError)
    expect((error as CompressionAttemptsExhaustedError).cause).toBeDefined()
    const stats = pool.stats()
    expect(stats.failed).toBe(1)
    expect(stats.completed).toBe(0)
    expect(stats.workerCrashes).toBe(2)
    expect(stats.workerRetries).toBe(1)
    expect(stats.workerPoolSuspended).toBe(0)
    await pool.close()
  })

  test("restart budget suspends spawn attempts then recovers on the next window", async () => {
    let created = 0
    const pool = new CompressPool({
      size: 1,
      maxJobAttempts: 2,
      maxRestartsPerWindow: 1,
      restartWindowMs: 25,
      createWorker: () => asWorker(fakeWorker("crash", String(created++))),
    })
    const error = await pool.submit(payload(600)).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(CompressionAttemptsExhaustedError)
    const suspended = pool.stats()
    expect(suspended.workerCrashes).toBe(2)
    expect(suspended.workerPoolSuspended).toBe(1)
    const createdWhileSuspended = created
    await new Promise((resolve) => setTimeout(resolve, 200))
    const recovered = pool.stats()
    expect(recovered.workerPoolSuspended).toBe(0)
    expect(created).toBeGreaterThan(createdWhileSuspended)
    expect(recovered.workerRestarts).toBeGreaterThanOrEqual(2)
    await pool.close()
  })

  test("close withdraws queued, in-flight and waiting jobs and terminates every worker", async () => {
    const workers: FakeWorker[] = []
    const pool = new CompressPool({
      size: 2,
      maxQueuedJobs: 2,
      createWorker: () => {
        const worker = fakeWorker("silent", String(workers.length))
        workers.push(worker)
        return asWorker(worker)
      },
    })
    const outcomes = Array.from({ length: 6 }, () =>
      pool.submit(payload(600)).then(
        () => ({ ok: true as const }),
        (reason: unknown) => ({ ok: false as const, reason }),
      ),
    )
    const pending = pool.stats()
    expect(pending.inFlightJobs).toBe(2)
    expect(pending.queuedJobs).toBeGreaterThan(0)
    expect(pending.waitingJobs).toBeGreaterThan(0)
    await pool.close()
    const settled = await Promise.all(outcomes)
    expect(settled.every((entry) => !entry.ok)).toBe(true)
    for (const entry of settled) {
      if (!entry.ok) expect(entry.reason).toBeInstanceOf(CompressionPoolClosedError)
    }
    expect(workers.every((worker) => worker.terminated)).toBe(true)
    expect(pool.stats()).toMatchObject({
      queuedJobs: 0,
      inFlightJobs: 0,
      waitingJobs: 0,
      queuedInputEstimatedBytes: 0,
      inFlightInputEstimatedBytes: 0,
      workerPoolSuspended: 0,
    })
    await expect(pool.submit(payload(600))).rejects.toBeInstanceOf(CompressionPoolClosedError)
  })

  test("waiter capacity is bounded in count and in caller-retained input bytes", async () => {
    const pool = new CompressPool({
      size: 1,
      maxQueuedJobs: 1,
      maxWaitingJobs: 64,
      maxWaitingInputEstimatedBytes: 150_000,
      createWorker: () => asWorker(fakeWorker("silent", "silent-bytes")),
    })
    const outcomes = Array.from({ length: 4 }, () =>
      pool.submit(payload(600)).then(
        () => ({ ok: true as const }),
        (reason: unknown) => ({ ok: false as const, reason }),
      ),
    )
    const stats = pool.stats()
    expect(stats.inFlightJobs).toBe(1)
    expect(stats.queuedJobs).toBe(1)
    expect(stats.waitingJobs).toBe(1)
    expect(stats.admissionRejections).toBe(1)
    expect(stats.waitingInputEstimatedBytes).toBeLessThanOrEqual(stats.maxWaitingInputEstimatedBytes)
    const result = await outcomes[3]!
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBeInstanceOf(CompressionPoolOverloadedError)
    await pool.close()
    await Promise.all(outcomes)
  })

  test("waiter capacity is bounded and reports overload instead of foreground work", async () => {
    const pool = new CompressPool({
      size: 1,
      maxQueuedJobs: 1,
      maxWaitingJobs: 2,
      createWorker: () => asWorker(fakeWorker("silent", "silent")),
    })
    const outcomes = Array.from({ length: 5 }, () =>
      pool.submit(payload(600)).then(
        () => ({ ok: true as const }),
        (reason: unknown) => ({ ok: false as const, reason }),
      ),
    )
    const stats = pool.stats()
    expect(stats.inFlightJobs).toBe(1)
    expect(stats.queuedJobs).toBe(1)
    expect(stats.waitingJobs).toBe(2)
    expect(stats.admissionRejections).toBe(1)
    const result = await outcomes[4]!
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBeInstanceOf(CompressionPoolOverloadedError)
    await pool.close()
    await Promise.all(outcomes)
  })

  test("an otherwise-idle oversized job uses the worker lane and never skips a queued waiter", async () => {
    const pool = new CompressPool({
      size: 1,
      maxOutstandingInputEstimatedBytes: 1024 * 1024,
      maxSingleInputEstimatedBytes: 4 * 1024 * 1024,
      createWorker: () => asWorker(fakeWorker("respond", "respond")),
    })
    const oversized = payload(6_000) // conservative UTF-16 estimate above the 1 MiB ordinary budget
    expect(oversized.length * 2).toBeGreaterThan(1024 * 1024)
    expect(oversized.length * 2).toBeLessThanOrEqual(4 * 1024 * 1024)
    const first = pool.submit(oversized)
    const middle = pool.stats()
    expect(middle.oversizeAdmissions).toBe(1)
    const second = pool.submit(payload(600))
    expect(pool.stats().waitingJobs).toBe(1)
    const [firstFrame, secondFrame] = await Promise.all([first, second])
    expect(decodeStored(firstFrame)).toBe(oversized)
    expect(decodeStored(secondFrame)).toBe(payload(600))
    const stats = pool.stats()
    expect(stats.oversizeAdmissions).toBe(1)
    expect(stats.failed).toBe(0)
    expect(stats.completed).toBe(2)
    expect(stats.queuedJobs + stats.inFlightJobs + stats.waitingJobs).toBe(0)
    await pool.close()
  })
})
