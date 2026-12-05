#!/usr/bin/env node
/**
 * Synthetic checkpoint-cache latency + hit-rate tradeoff harness.
 *
 * Workload is NOT a replacement for actual snapshot.diff latency measurements:
 * every miss regenerates a deterministic 256 KiB text patch in JS, which is a
 * fixed synthetic stand-in for expensive tree diff work. The data are invented.
 * Run in separate Node processes:
 *   node test/bench-checkpoint-diff-traffic.mjs legacy|bounded hot|scan|mixed
 */
import { performance } from "node:perf_hooks"
import { makeCheckpointDiffCache } from "../src/checkpoint-diff-cache.ts"

const [policy, pattern] = process.argv.slice(2)
if (!["legacy", "bounded"].includes(policy) ||
    !["hot", "scan", "mixed"].includes(pattern)) {
  console.error("usage: node test/bench-checkpoint-diff-traffic.mjs legacy|bounded hot|scan|mixed")
  process.exit(2)
}

const TOTAL_KEYS = 128
const PATCH_BYTES = 256 * 1024
const REQUESTS = 512
const cache = policy === "bounded" ? makeCheckpointDiffCache() : new Map()
const counts = { hits: 0, misses: 0 }

function makePatch(index) {
  const bytes = Buffer.allocUnsafe(PATCH_BYTES)
  let state = ((index + 1) * 2654435761) >>> 0
  for (let i = 0; i < bytes.length; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    bytes[i] = 65 + (state >>> 0) % 26
  }
  return bytes.toString("latin1")
}
function get(id) {
  const key = `snapshot:${id}:${id + 1}`
  if (policy === "legacy") {
    const hit = cache.get(key)
    if (hit) {
      cache.delete(key)
      cache.set(key, hit)
      counts.hits++
      return hit
    }
  } else {
    const hit = cache.get(key)
    if (hit) {
      counts.hits++
      return hit
    }
  }
  counts.misses++
  const value = [{ path: `src/file-${id}.ts`, status: "modified", additions: 1, deletions: 1, patch: makePatch(id) }]
  if (policy === "legacy") {
    cache.set(key, value)
    if (cache.size > 128) cache.delete(cache.keys().next().value)
  } else cache.set(key, value)
  return value
}

const indices = Array.from({ length: REQUESTS }, (_, i) => {
  if (pattern === "hot") return i % 8
  if (pattern === "scan") return i % TOTAL_KEYS
  // Repeatable, mostly-hot access with a smaller broad-cold tail.
  return i % 5 !== 0 ? (i % 8) : ((i * 17) % TOTAL_KEYS)
})

const measurements = []
const start = performance.now()
for (const key of indices) {
  const t0 = performance.now()
  const result = get(key)
  if (result.length !== 1 || result[0].patch.length !== PATCH_BYTES) {
    throw new Error("Synthetic cache returned a nonidentical patch")
  }
  measurements.push(performance.now() - t0)
}
const totalMs = performance.now() - start
const sorted = measurements.slice().sort((a, b) => a - b)
const percentile = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]
console.log(JSON.stringify({
  policy, pattern,
  fixture: { totalKeys: TOTAL_KEYS, requests: REQUESTS, patchBytes: PATCH_BYTES, seed: "xorshift32-index-v1" },
  ...counts,
  hitRate: counts.hits / REQUESTS,
  retainedEntries: policy === "legacy" ? cache.size : cache.stats().entries,
  totalMs: +totalMs.toFixed(3),
  p50Ms: +percentile(0.50).toFixed(3),
  p95Ms: +percentile(0.95).toFixed(3),
  p99Ms: +percentile(0.99).toFixed(3),
}))
