import { describe, expect, test } from "bun:test"
import {
  COMPRESS_POOL_INLINE_FALLBACK_MAX_INPUT_BYTES,
  COMPRESS_POOL_MAX_OUTSTANDING_INPUT_BYTES,
  COMPRESS_POOL_MAX_QUEUED_JOBS,
  CompressionAttemptsExhaustedError,
  compressPoolClose,
  compressPoolStats,
  compressTextAsync,
  compressionPoolMayAdmit,
} from "./compress-pool"
import { compressText, decodeStored } from "./json-codec"

const payload = (repeat: number) =>
  JSON.stringify({
    kind: "compress-pool-metrics",
    items: Array.from({ length: repeat }, (_, index) => ({
      index,
      path: "packages/core/src/database/compress-pool.ts",
      note: "ratio-first codec payload with repeated keys and realistic structure",
    })),
  })

describe("compression pool memory ownership counters", () => {
  test("admission is bounded by count AND outstanding input bytes, including in-flight jobs", () => {
    const max = COMPRESS_POOL_MAX_OUTSTANDING_INPUT_BYTES
    expect(compressionPoolMayAdmit(0, 0, max)).toBe(true)
    expect(compressionPoolMayAdmit(0, 1, max)).toBe(false)
    expect(compressionPoolMayAdmit(0, 0, max + 1)).toBe(false)
    expect(compressionPoolMayAdmit(COMPRESS_POOL_MAX_QUEUED_JOBS, 0, 1)).toBe(false)
    expect(compressionPoolMayAdmit(COMPRESS_POOL_MAX_QUEUED_JOBS - 1, max - 2, 2)).toBe(true)
  })

  test("charges queued and in-flight strings then releases them after settlement", async () => {
    const json = payload(800)
    const count = 6
    const jobs = Array.from({ length: count }, () => compressTextAsync(json))
    const pending = compressPoolStats()
    expect(pending.queuedJobs + pending.inFlightJobs).toBe(count)
    expect(pending.queuedInputEstimatedBytes + pending.inFlightInputEstimatedBytes).toBe(json.length * 2 * count)
    expect(pending.peakOutstandingInputEstimatedBytes).toBeGreaterThanOrEqual(json.length * 2 * count)
    const values = await Promise.all(jobs)
    expect(values).toHaveLength(count)
    const settled = compressPoolStats()
    expect(settled).toMatchObject({
      queuedJobs: 0,
      inFlightJobs: 0,
      waitingJobs: 0,
      queuedInputEstimatedBytes: 0,
      inFlightInputEstimatedBytes: 0,
      failed: 0,
    })
    expect(settled.completed).toBeGreaterThanOrEqual(count)
    await compressPoolClose()
    expect(compressPoolStats()).toMatchObject({
      queuedJobs: 0,
      inFlightJobs: 0,
      waitingJobs: 0,
      queuedInputEstimatedBytes: 0,
      inFlightInputEstimatedBytes: 0,
    })
  })

  test("saturation waits asynchronously and never compresses on the foreground", async () => {
    const json = payload(700)
    const before = compressPoolStats()
    // A burst larger than the 16 queued + 2 working jobs must not retain
    // unbounded worker requests and must not run the codec on the event loop.
    const jobs = Array.from({ length: 24 }, () => compressTextAsync(json))
    const pending = compressPoolStats()
    expect(pending.queuedJobs).toBeLessThanOrEqual(COMPRESS_POOL_MAX_QUEUED_JOBS)
    expect(pending.queuedInputEstimatedBytes + pending.inFlightInputEstimatedBytes)
      .toBeLessThanOrEqual(COMPRESS_POOL_MAX_OUTSTANDING_INPUT_BYTES)
    expect(pending.waitingJobs).toBeGreaterThan(0)
    expect(pending.queuedJobs + pending.inFlightJobs + pending.waitingJobs).toBe(24)
    expect(pending.admissionWaits - before.admissionWaits).toBeGreaterThan(0)
    expect(pending.admissionBypasses).toBe(0)
    expect(pending.workerPoolDisabled).toBe(0)
    expect(pending.inlineFallbacks - before.inlineFallbacks).toBe(0)
    const frames = await Promise.all(jobs)
    expect(frames.every((frame) => decodeStored(frame) === json)).toBe(true)
    const after = compressPoolStats()
    expect(after.inlineFallbacks - before.inlineFallbacks).toBe(0)
    expect(after.queuedJobs + after.inFlightJobs + after.waitingJobs).toBe(0)
    expect(after.completed - before.completed).toBeGreaterThanOrEqual(24)
    await compressPoolClose()
  })

  test("worker result is byte-identical to the synchronous codec and decodes exactly", async () => {
    const json = payload(900)
    const frame = await compressTextAsync(json)
    const sync = compressText(json)
    expect(frame).toBeInstanceOf(Uint8Array)
    expect(sync).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(frame as Uint8Array).equals(Buffer.from(sync as Uint8Array))).toBe(true)
    expect(decodeStored(frame)).toBe(json)
    await compressPoolClose()
  })

  test("explicit codec/level paths stay byte-identical across worker and sync", async () => {
    const json = payload(900)
    const optionsList = [
      { codec: 1 as const, level: 19 },
      { codec: 1 as const, level: 1 },
      { codec: 2 as const, level: 11 },
      { codec: 2 as const, level: 5 },
      { codec: 3 as const, level: 9 },
      { codec: 3 as const, level: 1 },
    ]
    for (const options of optionsList) {
      const frame = await compressTextAsync(json, options)
      const sync = compressText(json, options)
      if (typeof sync === "string") {
        expect(frame).toBe(sync)
      } else {
        expect(frame).toBeInstanceOf(Uint8Array)
        expect(Buffer.from(frame as Uint8Array).equals(Buffer.from(sync))).toBe(true)
      }
      expect(decodeStored(frame)).toBe(json)
    }
    await compressPoolClose()
  })

  test("two concurrent submissions (the sealer's maximum) never queue, reject or inline", async () => {
    const json = payload(900)
    const before = compressPoolStats()
    const [a, b] = await Promise.all([compressTextAsync(json), compressTextAsync(json)])
    expect(decodeStored(a)).toBe(json)
    expect(decodeStored(b)).toBe(json)
    const after = compressPoolStats()
    expect(after.inlineFallbacks - before.inlineFallbacks).toBe(0)
    expect(after.admissionRejections - before.admissionRejections).toBe(0)
    expect(after.workerCrashes - before.workerCrashes).toBe(0)
    await compressPoolClose()
  })

  test("a small poison payload gets one bounded exact inline attempt; a large one fails closed", async () => {
    const small = payload(600)
    const smallBefore = compressPoolStats()
    expect(small.length * 2).toBeLessThanOrEqual(COMPRESS_POOL_INLINE_FALLBACK_MAX_INPUT_BYTES)
    const smallError = await compressTextAsync(small, { codec: 3, level: 100 }).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(smallError).toBeInstanceOf(RangeError)
    const smallAfter = compressPoolStats()
    expect(smallAfter.inlineFallbacks - smallBefore.inlineFallbacks).toBe(1)
    expect(smallAfter.workerCrashes - smallBefore.workerCrashes).toBe(2)
    // Recovery is automatic: a normal payload still reaches a worker.
    const healthy = await compressTextAsync(payload(600))
    expect(decodeStored(healthy)).toBe(payload(600))
    expect(compressPoolStats().completed).toBeGreaterThan(smallAfter.completed)

    const large = payload(2_500)
    const largeBefore = compressPoolStats()
    expect(large.length * 2).toBeGreaterThan(COMPRESS_POOL_INLINE_FALLBACK_MAX_INPUT_BYTES)
    const largeError = await compressTextAsync(large, { codec: 3, level: 100 }).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(largeError).toBeInstanceOf(CompressionAttemptsExhaustedError)
    const largeAfter = compressPoolStats()
    expect(largeAfter.inlineFallbacks - largeBefore.inlineFallbacks).toBe(0)
    await compressPoolClose()
  })
})
