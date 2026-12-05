import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { Worker } from "node:worker_threads"
import { OCDBFrameError, compressText, decodeValueBytesRaw } from "../../src/database/json-codec"
import {
  DECOMPRESS_POOL_MIN_BYTES,
  DecompressPool,
  DecompressPoolCapacityError,
  DecompressPoolOwner,
  DecompressWorkerUnavailableError,
  decompressPoolClose,
  decompressPoolStats,
  decompressValueAsync,
  shouldUseDecompressPool,
} from "../../src/database/decompress-pool"

const realWorkerUrl = new URL("../../src/database/decompress-worker.ts", import.meta.url)
const encoder = new TextEncoder()
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

function frameFor(raw: string) {
  const stored = compressText(raw)
  return typeof stored === "string" ? encoder.encode(stored) : stored
}

/** Magic + v3 + deflate + 1 MiB rawLen + deliberately wrong compressed CRC. */
const CORRUPT_JUMBO_FRAME = new Uint8Array([
  0x4f, 0x43, 0x44, 0x42, 3, 3, 0x00, 0x00, 0x10, 0x00, 0xde, 0xad, 0xbe, 0xef, 1, 2, 3,
])

/** Legacy v2: CRC covers raw bytes, so garbage reaches inflate before integrity checks. */
const CORRUPT_V2_FRAME = new Uint8Array([
  0x4f, 0x43, 0x44, 0x42, 2, 3, 0x00, 0x90, 0x01, 0x00, 0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4,
])

/** v5 is pre-routed by event.ts; direct pool admission must still be a data error. */
const V5_FRAME = new Uint8Array([
  0x4f, 0x43, 0x44, 0x42, 5, 3, 0x00, 0x00, 0x10, 0x00, 0x01, 0x00, 0x00, 0x00, 0x61, 0xde, 0xad, 0xbe, 0xef, 1,
])

class FakeWorker extends EventEmitter {
  request?: { id: number; bytes: Uint8Array }
  postMessage(request: { id: number; bytes: Uint8Array }) { this.request = request }
  async terminate() { this.emit("exit", 0); return 0 }
  reply(raw = '{"ok":true}', id = this.request!.id) {
    this.emit("message", { id, raw: new TextEncoder().encode(raw) })
  }
}

function fixture() {
  const workers: FakeWorker[] = []
  const pool = new DecompressPool(1, () => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker as unknown as Worker
  })
  return { pool, workers }
}

describe("decompression pool settlement", () => {
  test("owner never escapes an exhausted capacity budget via inline decoding", async () => {
    const owner = new DecompressPoolOwner(() => new DecompressPool(1, () => new FakeWorker() as unknown as Worker, 8))
    try {
      await expect(owner.decode(frameFor(JSON.stringify({ text: "x".repeat(100_000) })))).rejects.toBeInstanceOf(DecompressPoolCapacityError)
      expect(owner.stats()).toMatchObject({ workerCapacityErrors: 1, inlineFallbacks: 0, poolDisabled: 0 })
    } finally { await owner.close() }
  })

  test("owner retries pure reads once on a replacement and preserves exact bytes", async () => {
    const raw = JSON.stringify({ text: "x".repeat(100_000) })
    let generation = 0
    const owner = new DecompressPoolOwner(() => new DecompressPool(1, () => {
      const worker = new FakeWorker()
      const fails = ++generation === 1
      worker.postMessage = (request) => {
        worker.request = request
        queueMicrotask(() => fails ? worker.emit("error", new SyntaxError("worker startup fault")) : worker.reply(raw))
      }
      return worker as unknown as Worker
    }))
    try {
      const result = await owner.decode(frameFor(raw))
      expect(result.value).toEqual(JSON.parse(raw))
      expect(sha256(result.raw)).toBe(sha256(encoder.encode(raw)))
      expect(owner.stats()).toMatchObject({ workerRetries: 1, workerInfrastructureErrors: 1, workerDataErrors: 0, inlineFallbacks: 0, poolDisabled: 0 })
      expect(generation).toBe(2)
    } finally { await owner.close() }
  })

  test("terminal construction failure is fenced until cooldown, then recovers on demand", async () => {
    const raw = JSON.stringify({ text: "x".repeat(100_000) })
    const frame = frameFor(raw)
    let now = 0
    let generations = 0
    const owner = new DecompressPoolOwner(() => {
      const fails = ++generations === 1
      return new DecompressPool(1, () => {
        if (fails) throw new Error("worker asset unavailable")
        const worker = new FakeWorker()
        worker.postMessage = (request) => { worker.request = request; queueMicrotask(() => worker.reply(raw)) }
        return worker as unknown as Worker
      })
    }, () => now, 100)
    try {
      await expect(owner.decode(frame)).rejects.toBeInstanceOf(DecompressWorkerUnavailableError)
      await expect(owner.decode(frame)).rejects.toBeInstanceOf(DecompressWorkerUnavailableError)
      expect(generations).toBe(1)
      expect(owner.stats()).toMatchObject({ poolDisabled: 1, inlineFallbacks: 0 })
      now = 101
      expect((await owner.decode(frame)).value).toEqual(JSON.parse(raw))
      expect(generations).toBe(2)
      expect(owner.stats().poolDisabled).toBe(0)
    } finally { await owner.close() }
  })

  test("owns one 64 KiB worker admission boundary for every caller", () => {
    expect(DECOMPRESS_POOL_MIN_BYTES).toBe(64 * 1024)
    expect(shouldUseDecompressPool(DECOMPRESS_POOL_MIN_BYTES - 1)).toBe(false)
    expect(shouldUseDecompressPool(DECOMPRESS_POOL_MIN_BYTES)).toBe(true)
  })

  test("admits by decoded length so a tiny compressed frame cannot bypass the pool", () => {
    const raw = JSON.stringify({ text: "x".repeat(100 * 1024), index: 1 })
    const frame = frameFor(raw)
    expect(frame.byteLength).toBeLessThan(DECOMPRESS_POOL_MIN_BYTES)
    expect(shouldUseDecompressPool(frame)).toBe(true)
    expect(shouldUseDecompressPool(frameFor(JSON.stringify({ text: "x".repeat(1000) })))).toBe(false)
    // Corrupt frames have no trustworthy length; route them to the fail-closed
    // decode path rather than the small-frame sync shortcut.
    expect(shouldUseDecompressPool(CORRUPT_JUMBO_FRAME)).toBe(true)
  })

  test("parses at most one completed worker result per scheduler turn", async () => {
    const workers: FakeWorker[] = []
    const scheduled: Array<() => void> = []
    const pool = new DecompressPool(
      2,
      () => {
        const worker = new FakeWorker()
        workers.push(worker)
        return worker as unknown as Worker
      },
      1024,
      (task) => scheduled.push(task),
    )
    let firstSettled = false
    let secondSettled = false
    const first = pool.submit(new Uint8Array([1])).finally(() => (firstSettled = true))
    const second = pool.submit(new Uint8Array([2])).finally(() => (secondSettled = true))

    workers[0]!.reply('{"job":1}')
    workers[1]!.reply('{"job":2}')
    expect(scheduled).toHaveLength(1)
    expect(firstSettled).toBe(false)
    expect(secondSettled).toBe(false)

    scheduled.shift()!()
    await Promise.resolve()
    expect(Number(firstSettled) + Number(secondSettled)).toBe(1)
    expect(scheduled).toHaveLength(1)

    scheduled.shift()!()
    const results = await Promise.all([first, second])
    expect(results.map((result) => (result.value as { job: number }).job).sort()).toEqual([1, 2])
    expect(results.every((result) => result.raw instanceof Uint8Array)).toBe(true)
    expect(pool.stats().parsedJobs).toBe(2)
    expect(pool.stats().parseMaxMs).toBeGreaterThanOrEqual(0)
    expect(pool.stats().parseTotalMs).toBeGreaterThanOrEqual(pool.stats().parseMaxMs)
    await pool.close()
  })

  test("reports queued/in-flight/parse ownership without retaining request payloads in metrics", async () => {
    const worker = new FakeWorker()
    const scheduled: Array<() => void> = []
    const pool = new DecompressPool(1, () => worker as unknown as Worker, 64, (task) => scheduled.push(task))
    const first = pool.submit(new Uint8Array([1]))
    const second = pool.submit(new Uint8Array([2]))
    expect(pool.stats()).toMatchObject({
      queuedJobs: 1,
      inFlightJobs: 1,
      parseQueuedJobs: 0,
      retainedEstimatedBytes: 4,
      peakRetainedEstimatedBytes: 4,
      maxRetainedEstimatedBytes: 64,
    })
    worker.reply('{"job":1}')
    expect(pool.stats()).toMatchObject({
      queuedJobs: 0,
      inFlightJobs: 1,
      parseQueuedJobs: 1,
      retainedEstimatedBytes: 4,
    })
    scheduled.shift()!()
    await first
    expect(pool.stats()).toMatchObject({ retainedEstimatedBytes: 2, parseQueuedJobs: 0 })
    worker.reply('{"job":2}')
    scheduled.shift()!()
    await second
    expect(pool.stats()).toMatchObject({ retainedEstimatedBytes: 0, inFlightJobs: 0, queuedJobs: 0 })
    await pool.close()
  })

  test("rejects an ID mismatch and continues queued work on a replacement", async () => {
    const { pool, workers } = fixture()
    const first = pool.submit(new Uint8Array([1])).catch((error: Error) => error.message)
    const second = pool.submit(new Uint8Array([2]))
    workers[0]!.reply("{}", 99)
    expect(await first).toContain("ID mismatch")
    expect(workers).toHaveLength(2)
    workers[1]!.reply()
    expect((await second).value).toEqual({ ok: true })
    await pool.close()
    expect(workers).toHaveLength(2)
  })

  test("a malformed success response settles its owner and releases its byte reservation", async () => {
    const { pool, workers } = fixture()
    const first = pool.submit(new Uint8Array([1])).catch((error: Error) => error.message)
    const second = pool.submit(new Uint8Array([2]))
    workers[0]!.emit("message", { id: workers[0]!.request!.id })
    try {
      const outcome = await Promise.race([first, new Promise<string>((resolve) => setTimeout(() => resolve("unsettled"), 100))])
      expect(outcome).toContain("omitted raw bytes")
      expect(pool.stats().retainedEstimatedBytes).toBe(2)
      workers[1]!.reply()
      await second
      expect(pool.stats().retainedEstimatedBytes).toBe(0)
    } finally {
      // Attach a handler even if the assertion above fails before the reply.
      void second.catch(() => {})
      await pool.close()
    }
  })

  test("a newly submitted small job cannot overtake an older capacity waiter", async () => {
    const workers: FakeWorker[] = []
    const pool = new DecompressPool(1, () => {
      const worker = new FakeWorker()
      workers.push(worker)
      return worker as unknown as Worker
    }, 8)
    const active = pool.submit(new Uint8Array(3))
    const older = pool.submit(new Uint8Array(3))
    const newer = pool.submit(new Uint8Array(1))
    try {
      expect(pool.stats()).toMatchObject({ waitingJobs: 2, queuedJobs: 0, retainedEstimatedBytes: 6 })
      workers[0]!.reply()
      await active
      expect(workers[0]!.request!.bytes.byteLength).toBe(3)
      workers[0]!.reply()
      await older
      expect(workers[0]!.request!.bytes.byteLength).toBe(1)
      workers[0]!.reply()
      await newer
      expect(pool.stats().retainedEstimatedBytes).toBe(0)
    } finally {
      for (const job of [active, older, newer]) void job.catch(() => {})
      await pool.close()
    }
  })

  test("waiting payload bytes are bounded separately from admitted work", async () => {
    const worker = new FakeWorker()
    const pool = new DecompressPool(1, () => worker as unknown as Worker, 8, undefined, 64, 1000, 3)
    const active = pool.submit(new Uint8Array(4))
    const waiter = pool.submit(new Uint8Array(3))
    try {
      await expect(pool.submit(new Uint8Array(1))).rejects.toBeInstanceOf(DecompressPoolCapacityError)
      expect(pool.stats()).toMatchObject({ waitingJobs: 1, waitingInputBytes: 3, retainedEstimatedBytes: 8 })
      worker.reply()
      await active
      expect(pool.stats()).toMatchObject({ waitingJobs: 0, waitingInputBytes: 0, retainedEstimatedBytes: 6 })
      worker.reply()
      await waiter
      expect(pool.stats()).toMatchObject({ retainedEstimatedBytes: 0, waitingInputBytes: 0 })
    } finally {
      void active.catch(() => {})
      void waiter.catch(() => {})
      await pool.close()
    }
  })

  test("oversized work is admitted exclusively without sacrificing FIFO followers", async () => {
    const worker = new FakeWorker()
    const pool = new DecompressPool(1, () => worker as unknown as Worker, 8, undefined, 64, 1000, 32, 16)
    const active = pool.submit(new Uint8Array(2))
    const oversized = pool.submit(new Uint8Array(6))
    const follower = pool.submit(new Uint8Array(1))
    try {
      expect(pool.stats()).toMatchObject({ waitingJobs: 2, retainedEstimatedBytes: 4 })
      worker.reply()
      await active
      expect(pool.stats()).toMatchObject({ waitingJobs: 1, retainedEstimatedBytes: 12 })
      worker.reply()
      await oversized
      expect(pool.stats()).toMatchObject({ waitingJobs: 0, retainedEstimatedBytes: 2 })
      worker.reply()
      await follower
      expect(pool.stats()).toMatchObject({ retainedEstimatedBytes: 0 })
    } finally {
      for (const job of [active, oversized, follower]) void job.catch(() => {})
      await pool.close()
    }
  })

  test("constructor failure rejects admission through the asynchronous contract", async () => {
    const pool = new DecompressPool(1, () => { throw new Error("worker asset missing") })
    try {
      await expect(pool.submit(new Uint8Array([1]))).rejects.toThrow("worker asset missing")
      expect(pool.stats()).toMatchObject({ retainedEstimatedBytes: 0, queuedJobs: 0, inFlightJobs: 0 })
      await expect(pool.submit(new Uint8Array([2]))).rejects.toThrow("worker asset missing")
    } finally {
      await pool.close()
    }
  })

  test("failed replacement settles active and queued owners without leaking reservations", async () => {
    const worker = new FakeWorker()
    let constructions = 0
    const pool = new DecompressPool(1, () => {
      if (++constructions > 1) throw new Error("replacement unavailable")
      return worker as unknown as Worker
    })
    const active = pool.submit(new Uint8Array([1])).catch((error: Error) => error.message)
    const queued = pool.submit(new Uint8Array([2])).catch((error: Error) => error.message)
    try {
      expect(() => worker.emit("error", new Error("worker crashed"))).not.toThrow()
      expect(await active).toContain("worker crashed")
      expect(await queued).toContain("replacement unavailable")
      expect(pool.stats()).toMatchObject({ retainedEstimatedBytes: 0, queuedJobs: 0, inFlightJobs: 0 })
    } finally {
      await pool.close()
    }
  })

  test("rejects malformed JSON without stranding the next job", async () => {
    const { pool, workers } = fixture()
    const first = pool.submit(new Uint8Array()).catch((error) => error)
    const second = pool.submit(new Uint8Array())
    workers[0]!.reply("invalid")
    expect(await first).toBeInstanceOf(SyntaxError)
    workers[0]!.reply()
    expect((await second).value).toEqual({ ok: true })
    await pool.close()
  })

  test("close settles active and queued callers and never respawns", async () => {
    const { pool, workers } = fixture()
    const jobs = Array.from({ length: 8 }, () => pool.submit(new Uint8Array()).catch((error: Error) => error.message))
    await pool.close()
    expect(await Promise.all(jobs)).toEqual(Array(8).fill("Decompression pool is closed"))
    expect(workers).toHaveLength(1)
    await expect(pool.submit(new Uint8Array())).rejects.toThrow("closed")
    await pool.close()
  })

  test("close settles completed results that are waiting for a cooperative parse turn", async () => {
    const worker = new FakeWorker()
    const scheduled: Array<() => void> = []
    const pool = new DecompressPool(1, () => worker as unknown as Worker, 1024, (task) => scheduled.push(task))
    const job = pool.submit(new Uint8Array([1])).catch((error: Error) => error.message)
    worker.reply('{"ok":true}')
    expect(scheduled).toHaveLength(1)
    await pool.close()
    expect(await job).toBe("Decompression pool is closed")
    // A stale scheduled callback must be harmless after close.
    scheduled.shift()!()
  })

  test("settles synchronous postMessage failures", async () => {
    const worker = new FakeWorker()
    worker.postMessage = () => { throw new Error("clone failed") }
    const replacement = new FakeWorker()
    let count = 0
    const pool = new DecompressPool(1, () => (++count === 1 ? worker : replacement) as unknown as Worker)
    await expect(pool.submit(new Uint8Array())).rejects.toThrow("clone failed")
    const next = pool.submit(new Uint8Array())
    replacement.reply()
    expect((await next).value).toEqual({ ok: true })
    await pool.close()
  })

  test("reserves decoded output before dispatch so concurrent completions cannot overshoot the pool budget", async () => {
    const { pool, workers } = (() => {
      const workers: FakeWorker[] = []
      const pool = new DecompressPool(1, () => {
        const worker = new FakeWorker()
        workers.push(worker)
        return worker as unknown as Worker
      }, 8, undefined, 0, 0)
      return { pool, workers }
    })()
    const first = pool.submit(new Uint8Array(3))
    // Raw BLOBs decode to themselves, so a 3-byte input reserves 3 input + 3
    // output bytes. A second 2-byte job would require 4 more bytes and must be
    // rejected before either worker completes.
    const second = pool.submit(new Uint8Array(2))
    await expect(second).rejects.toBeInstanceOf(DecompressPoolCapacityError)
    workers[0]!.reply()
    await first
    await pool.close()
  })

  test("waits for capacity in FIFO order without retaining a second copy", async () => {
    const workers: FakeWorker[] = []
    const pool = new DecompressPool(
      1,
      () => {
        const worker = new FakeWorker()
        workers.push(worker)
        return worker as unknown as Worker
      },
      2,
      undefined,
      4,
      1000,
    )
    const first = pool.submit(new Uint8Array(1))
    const second = pool.submit(new Uint8Array(1))
    const third = pool.submit(new Uint8Array(1))
    expect(pool.stats()).toMatchObject({
      queuedJobs: 0,
      inFlightJobs: 1,
      waitingJobs: 2,
      retainedEstimatedBytes: 2,
    })

    workers[0]!.reply('{"job":1}')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pool.stats()).toMatchObject({ inFlightJobs: 1, waitingJobs: 1, retainedEstimatedBytes: 2 })
    workers[0]!.reply('{"job":2}')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pool.stats()).toMatchObject({ inFlightJobs: 1, waitingJobs: 0, retainedEstimatedBytes: 2 })
    workers[0]!.reply('{"job":3}')

    const results = await Promise.all([first, second, third])
    expect(results.map((result) => (result.value as { job: number }).job)).toEqual([1, 2, 3])
    expect(pool.stats().capacityWaits).toBe(2)
    expect(pool.stats().capacityWaitTimeouts).toBe(0)
    await pool.close()
  })

  test("times out a capacity waiter with a typed capacity error", async () => {
    const { pool, workers } = (() => {
      const workers: FakeWorker[] = []
      const pool = new DecompressPool(
        1,
        () => {
          const worker = new FakeWorker()
          workers.push(worker)
          return worker as unknown as Worker
        },
        2,
        undefined,
        4,
        10,
      )
      return { pool, workers }
    })()
    const first = pool.submit(new Uint8Array(1))
    const second = pool.submit(new Uint8Array(1))
    await expect(second).rejects.toBeInstanceOf(DecompressPoolCapacityError)
    expect(pool.stats()).toMatchObject({ waitingJobs: 0, capacityWaitTimeouts: 1 })
    workers[0]!.reply()
    await first
    await pool.close()
  })

  test("close rejects capacity waiters and clears their timers", async () => {
    const pool = new DecompressPool(
      1,
      () => new FakeWorker() as unknown as Worker,
      2,
      undefined,
      4,
      1000,
    )
    const first = pool.submit(new Uint8Array(1))
    const second = pool.submit(new Uint8Array(1)).catch((error: Error) => error.message)
    await pool.close()
    expect(await second).toBe("Decompression pool is closed")
    await expect(first).rejects.toThrow("closed")
    expect(pool.stats().waitingJobs).toBe(0)
  })

  test("rejects an impossible capacity waiter immediately and still admits a later waiter", async () => {
    const workers: FakeWorker[] = []
    const pool = new DecompressPool(
      1,
      () => {
        const worker = new FakeWorker()
        workers.push(worker)
        return worker as unknown as Worker
      },
      2,
      undefined,
      4,
      1000,
    )
    const first = pool.submit(new Uint8Array(1))
    const started = performance.now()
    await expect(pool.submit(new Uint8Array(100))).rejects.toBeInstanceOf(DecompressPoolCapacityError)
    expect(performance.now() - started).toBeLessThan(100)
    expect(pool.stats()).toMatchObject({ waitingJobs: 0, capacityWaitTimeouts: 0 })

    const second = pool.submit(new Uint8Array(1))
    expect(pool.stats().waitingJobs).toBe(1)
    workers[0]!.reply('{"job":1}')
    await new Promise((resolve) => setTimeout(resolve, 0))
    workers[0]!.reply('{"job":2}')
    await Promise.all([first, second])
    await pool.close()
  })

  test("reports a structured worker data error without retiring the worker", async () => {
    const { pool, workers } = fixture()
    const first = pool.submit(new Uint8Array([1])).catch((error: Error) => error)
    workers[0]!.emit("message", { id: workers[0]!.request!.id, error: { name: "OCDBFrameError", message: "CRC mismatch" } })
    const error = (await first) as Error
    expect(error).toBeInstanceOf(OCDBFrameError)
    expect(error.name).toBe("OCDBFrameError")
    const second = pool.submit(new Uint8Array([2]))
    workers[0]!.reply()
    expect((await second).value).toEqual({ ok: true })
    expect(workers).toHaveLength(1)
    await pool.close()
  })
})

describe("decompression pool real worker", () => {
  test("returns byte-identical raw bytes and the canonical parsed value", async () => {
    const raw = JSON.stringify({ text: "x".repeat(100 * 1024), index: 7 })
    const frame = frameFor(raw)
    const pool = new DecompressPool(1, () => new Worker(realWorkerUrl))
    const decoded = await pool.submit(frame)
    expect(sha256(decoded.raw)).toBe(sha256(decodeValueBytesRaw(frame)))
    expect(decoded.value).toEqual(JSON.parse(raw))
    await pool.close()
  })

  test("keeps the real worker alive after a corrupt-frame error", async () => {
    let spawned = 0
    const pool = new DecompressPool(1, () => {
      spawned++
      return new Worker(realWorkerUrl)
    })
    await expect(pool.submit(CORRUPT_JUMBO_FRAME)).rejects.toMatchObject({ name: "OCDBFrameError" })
    const raw = JSON.stringify({ text: "y".repeat(100 * 1024), index: 8 })
    const decoded = await pool.submit(frameFor(raw))
    expect(decoded.value).toEqual(JSON.parse(raw))
    expect(spawned).toBe(1)
    expect(pool.stats()).toMatchObject({ queuedJobs: 0, inFlightJobs: 0, parsedJobs: 1 })
    await pool.close()
  })

  test("global pool stays enabled after a real data error and serves the next jumbo frame", async () => {
    await decompressPoolClose()
    const before = decompressPoolStats()
    await expect(decompressValueAsync(CORRUPT_JUMBO_FRAME)).rejects.toMatchObject({ name: "OCDBFrameError" })
    const afterError = decompressPoolStats()
    expect(afterError.poolDisabled).toBe(0)
    expect(afterError.workerDataErrors - before.workerDataErrors).toBe(1)

    const raw = JSON.stringify({ text: "z".repeat(100 * 1024), index: 9 })
    const decoded = await decompressValueAsync(frameFor(raw))
    expect(decoded.value).toEqual(JSON.parse(raw))
    const afterSuccess = decompressPoolStats()
    expect(afterSuccess.parsedJobs - before.parsedJobs).toBe(1)
    expect(afterSuccess.poolDisabled).toBe(0)
    await decompressPoolClose()
  })

  test("real worker exit is replaced and the next job succeeds", async () => {
    let worker: Worker | undefined
    const pool = new DecompressPool(1, () => {
      worker = new Worker(realWorkerUrl)
      return worker
    })
    await pool.submit(frameFor(JSON.stringify({ text: "warm", index: 0 })))
    await worker!.terminate()
    await new Promise((resolve) => setTimeout(resolve, 25))
    const raw = JSON.stringify({ text: "w".repeat(100 * 1024), index: 10 })
    const decoded = await pool.submit(frameFor(raw))
    expect(decoded.value).toEqual(JSON.parse(raw))
    await pool.close()
  })

  test("real worker decodes a v4 segmented frame byte-identically", async () => {
    const raw = JSON.stringify({ text: "v".repeat(5 * 1024 * 1024), index: 12 })
    const frame = frameFor(raw)
    expect(frame[4]).toBe(4)
    const pool = new DecompressPool(1, () => new Worker(realWorkerUrl))
    const decoded = await pool.submit(frame)
    expect(sha256(decoded.raw)).toBe(sha256(decodeValueBytesRaw(frame)))
    expect(decoded.value).toEqual(JSON.parse(raw))
    await pool.close()
  })

  test("a corrupt legacy v2 frame is a data error, not infrastructure", async () => {
    expect(() => decodeValueBytesRaw(CORRUPT_V2_FRAME)).toThrow(OCDBFrameError)
    await decompressPoolClose()
    const before = decompressPoolStats()
    await expect(decompressValueAsync(CORRUPT_V2_FRAME)).rejects.toBeInstanceOf(OCDBFrameError)
    const afterError = decompressPoolStats()
    expect(afterError.poolDisabled).toBe(0)
    expect(afterError.workerDataErrors - before.workerDataErrors).toBe(1)
    expect(afterError.workerInfrastructureErrors - before.workerInfrastructureErrors).toBe(0)

    const raw = JSON.stringify({ text: "h".repeat(100 * 1024), index: 11 })
    const decoded = await decompressValueAsync(frameFor(raw))
    expect(decoded.value).toEqual(JSON.parse(raw))
    await decompressPoolClose()
  })

  test("a direct v5 frame is a data error and leaves the pool enabled", async () => {
    await decompressPoolClose()
    const before = decompressPoolStats()
    await expect(decompressValueAsync(V5_FRAME)).rejects.toBeInstanceOf(OCDBFrameError)
    const after = decompressPoolStats()
    expect(after.poolDisabled).toBe(0)
    expect(after.workerDataErrors - before.workerDataErrors).toBe(1)
    await decompressPoolClose()
  })

  test("real worker close rejects queued jobs and refuses later submissions", async () => {
    const pool = new DecompressPool(1, () => new Worker(realWorkerUrl))
    const raw = JSON.stringify({ text: "q".repeat(100 * 1024) })
    const jobs = Array.from({ length: 4 }, () => pool.submit(frameFor(raw)).catch((error: Error) => error.message))
    await pool.close()
    expect(await Promise.all(jobs)).toEqual(Array(4).fill("Decompression pool is closed"))
    await expect(pool.submit(frameFor(raw))).rejects.toThrow("closed")
  })
})
