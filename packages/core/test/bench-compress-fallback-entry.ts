/**
 * Isolated Node scenario entry for bench-compress-fallback.ts.
 *
 * This file is bundled with Bun.build (target node) and executed by Node v24
 * with a sibling compress-worker.js, matching the production sidecar's
 * worker-asset shape. It never opens a database, sidecar, or live Session.
 */
import { monitorEventLoopDelay } from "node:perf_hooks"
import {
  CompressionAttemptsExhaustedError,
  compressPoolClose,
  compressPoolStats,
  compressTextAsync,
} from "../src/database/compress-pool"
import { decodeStored } from "../src/database/json-codec"

const mode = process.argv[2] ?? "healthy"
const size = Number(process.argv[3] ?? 8 * 1024 * 1024)
const count = Number(process.argv[4] ?? 24)

function payload(chars: number) {
  const parts: string[] = ['{"kind":"compress-fallback-bench","items":[']
  let remaining = Math.max(0, chars - 60)
  let index = 0
  while (remaining > 0) {
    const prose =
      "Tool output block " +
      index +
      ": the quick brown fox jumps over the lazy dog; " +
      '{"path":"packages/core/src/database/compress-pool.ts","line":' +
      index +
      ',"ok":true,"note":"mixed structure and repeated keys exercise a realistic JSON corpus"}'
    const chunk =
      index % 7 === 0 ? prose + '"blob":"' + "QWxhZGRpbjpvcGVuIHNlc2FtZQ".repeat(8) + '"' : prose
    const entry = (index > 0 ? "," : "") + JSON.stringify({ index, text: chunk })
    if (entry.length > remaining) break
    parts.push(entry)
    remaining -= entry.length
    index++
  }
  parts.push("]}")
  return parts.join("")
}

const histogram = monitorEventLoopDelay({ resolution: 5 })
histogram.enable()
let last = performance.now()
let maxGapMs = 0
let ticks = 0
const heartbeat = setInterval(() => {
  const now = performance.now()
  maxGapMs = Math.max(maxGapMs, now - last)
  last = now
  ticks++
}, 5)

const before = compressPoolStats()
const started = performance.now()
const frames: Array<string | Uint8Array> = []
const expectedErrors: string[] = []
const unexpectedErrors: string[] = []
let expectedKinds = 0

async function settle(promise: Promise<string | Uint8Array>) {
  try {
    frames.push(await promise)
  } catch (error) {
    unexpectedErrors.push(String(error))
  }
}

async function expectFailure(promise: Promise<string | Uint8Array>, kind: "range" | "attempts") {
  try {
    frames.push(await promise)
    unexpectedErrors.push("expected failure but resolved")
  } catch (error) {
    const matches =
      kind === "range"
        ? error instanceof RangeError
        : kind === "attempts"
          ? error instanceof CompressionAttemptsExhaustedError
          : false
    if (!matches) unexpectedErrors.push("wrong failure: " + String(error))
    expectedErrors.push(String(error))
    expectedKinds++
  }
}

if (mode === "healthy" || mode === "oversize") {
  const text = payload(size)
  await settle(compressTextAsync(text))
} else if (mode === "saturation") {
  const text = payload(size)
  const jobs = Array.from({ length: count }, () => compressTextAsync(text))
  const settled = await Promise.allSettled(jobs)
  for (const entry of settled) {
    if (entry.status === "fulfilled") frames.push(entry.value)
    else unexpectedErrors.push(String(entry.reason))
  }
} else if (mode === "crash" || mode === "crash-burst") {
  // Deterministic worker generation failure through the public API: an invalid
  // deflate level throws inside the worker message handler.
  await expectFailure(compressTextAsync(payload(8192), { codec: 3, level: 100 }), "range")
  if (mode === "crash") {
    await settle(compressTextAsync(payload(size)))
  } else {
    const text = payload(size)
    const jobs = Array.from({ length: count }, () => compressTextAsync(text))
    const settled = await Promise.allSettled(jobs)
    for (const entry of settled) {
      if (entry.status === "fulfilled") frames.push(entry.value)
      else unexpectedErrors.push(String(entry.reason))
    }
  }
} else if (mode === "crash-poison-large") {
  const poison = payload(300_000) // conservative charge above the inline ceiling
  await expectFailure(compressTextAsync(poison, { codec: 3, level: 100 }), "attempts")
  await settle(compressTextAsync(payload(size)))
} else {
  throw new Error("unknown mode " + mode)
}
const compressElapsedMs = performance.now() - started
// Let pending timer callbacks observe the final event-loop gap before teardown.
await new Promise<void>((resolve) => setTimeout(resolve, 25))
const after = compressPoolStats()
histogram.disable()
clearInterval(heartbeat)

const expected = payload(size)
const expectedFailureCount = mode.startsWith("crash") ? 1 : 0
const decoded = frames.map((frame) => decodeStored(frame))
const roundTripExact =
  expectedErrors.length === expectedFailureCount &&
  expectedKinds === expectedFailureCount &&
  unexpectedErrors.length === 0 &&
  decoded.every((value) => value === expected)
console.log(
  JSON.stringify({
    mode,
    nodeVersion: process.versions.node,
    size,
    payloadChars: payload(size).length,
    payloadEstimatedBytes: payload(size).length * 2,
    count,
    roundTripExact,
    expectedFailures: expectedErrors.length,
    unexpectedErrors: unexpectedErrors.slice(0, 3),
    compressElapsedMs: Math.round(compressElapsedMs),
    timerMaxGapMs: Math.round(maxGapMs),
    timerTicks: ticks,
    loopDelayMaxMs: Math.round(histogram.max / 1e6),
    loopDelayP99Ms: Math.round(histogram.percentile(99) / 1e6),
    inlineFallbacks: after.inlineFallbacks - before.inlineFallbacks,
    inlineFallbackMaxMs: after.inlineFallbackMaxMs,
    inlineFallbackTotalMs: after.inlineFallbackTotalMs,
    workerPoolDisabled: after.workerPoolDisabled,
    admissionBypasses: after.admissionBypasses,
    admissionWaits: after.admissionWaits - before.admissionWaits,
    admissionRejections: after.admissionRejections - before.admissionRejections,
    oversizeAdmissions: after.oversizeAdmissions - before.oversizeAdmissions,
    workerCrashes: after.workerCrashes - before.workerCrashes,
    workerRestarts: after.workerRestarts - before.workerRestarts,
    workerRetries: after.workerRetries - before.workerRetries,
    workerPoolSuspended: after.workerPoolSuspended,
    queuedJobs: after.queuedJobs,
    inFlightJobs: after.inFlightJobs,
    waitingJobs: after.waitingJobs,
    peakWaitingJobs: after.peakWaitingJobs,
    peakOutstandingInputEstimatedBytes: after.peakOutstandingInputEstimatedBytes,
    completed: after.completed - before.completed,
    failed: after.failed - before.failed,
  }),
)
await compressPoolClose()
