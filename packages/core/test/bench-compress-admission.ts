/**
 * M3 isolated compression-submission comparison.
 * Run: bun run test/bench-compress-admission.ts 2|16|32
 * Independent Bun process per variant; no production database or sidecar.
 */
import { performance } from "node:perf_hooks"
import {
  compressPoolClose,
  compressPoolStats,
  compressTextAsync,
} from "../src/database/compress-pool"
import { decodeStored } from "../src/database/json-codec"

const concurrency = Number(process.argv[2] ?? 2)
if (![2, 16, 32].includes(concurrency)) throw new RangeError("Expected concurrency 2, 16, or 32")
const payloads = Array.from({ length: 48 }, (_, index) =>
  JSON.stringify({
    ordinal: index,
    payload: ("synthetic-chunkdb-payload-" + String(index).padStart(3, "0") + "\n").repeat(2_500),
  }),
)
const result: Array<string | Uint8Array | undefined> = new Array(payloads.length)
let next = 0
let maxQueued = 0
let maxOutstandingInput = 0
let maxRss = process.memoryUsage().rss
const started = performance.now()
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < payloads.length) {
    const index = next++
    const frame = await compressTextAsync(payloads[index]!)
    if (decodeStored(frame) !== payloads[index]) throw new Error("Compression result differs from canonical value")
    result[index] = frame
    const stats = compressPoolStats()
    maxQueued = Math.max(maxQueued, stats.queuedJobs)
    maxOutstandingInput = Math.max(
      maxOutstandingInput,
      stats.queuedInputEstimatedBytes + stats.inFlightInputEstimatedBytes,
    )
    maxRss = Math.max(maxRss, process.memoryUsage().rss)
  }
}))
const ended = performance.now()
const stats = compressPoolStats()
if (result.some((entry) => entry === undefined)) throw new Error("Missing compressed result")
console.log(JSON.stringify({
  benchmark: "compress-pool-admission",
  runtime: Bun.version,
  concurrency,
  items: payloads.length,
  sourceBytes: payloads.reduce((sum, item) => sum + item.length * 2, 0),
  elapsedMs: ended - started,
  maxQueuedObserved: maxQueued,
  peakOutstandingInputEstimatedBytes: stats.peakOutstandingInputEstimatedBytes,
  maxOutstandingSampledBytes: maxOutstandingInput,
  admissionBypasses: stats.admissionBypasses,
  completedWorkers: stats.completed,
  failedWorkers: stats.failed,
  maxRssBytes: maxRss,
}))
await compressPoolClose()
