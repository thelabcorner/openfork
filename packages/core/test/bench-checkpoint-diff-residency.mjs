#!/usr/bin/env node
/**
 * Controlled checkpoint-cache component benchmark; not a six-session OOM proof.
 * Run in separate Node processes with --expose-gc:
 *   node --expose-gc test/bench-checkpoint-diff-residency.mjs legacy
 *   node --expose-gc test/bench-checkpoint-diff-residency.mjs bounded
 *
 * Generates deterministic non-repeating patch bodies. No user data is read.
 */
import { makeCheckpointDiffCache } from "../src/checkpoint-diff-cache.ts"

const policy = process.argv[2]
if (!["legacy", "bounded"].includes(policy) || typeof global.gc !== "function") {
  console.error("usage: node --expose-gc test/bench-checkpoint-diff-residency.mjs legacy|bounded")
  process.exit(2)
}
const entries = 128
const patchBytes = 256 * 1024

function makePatch(index) {
  const bytes = Buffer.allocUnsafe(patchBytes)
  let state = ((index + 1) * 2654435761) >>> 0
  for (let i = 0; i < bytes.length; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    bytes[i] = 65 + (state >>> 0) % 26
  }
  return bytes.toString("latin1")
}

global.gc()
global.gc()
const before = process.memoryUsage()
const legacy = new Map()
// Explicit aggressive 16 MiB candidate; the shipped default is deliberately higher
// because a broad 128-key scan at this budget showed severe cache thrashing.
const bounded = makeCheckpointDiffCache({ maxEstimatedBytes: 16 * 1024 * 1024 })
for (let i = 0; i < entries; i++) {
  const key = `snapshot:${i}:${i + 1}`
  const value = [{ path: `src/diff-${i}.ts`, status: "modified", additions: 1, deletions: 1, patch: makePatch(i) }]
  if (policy === "legacy") {
    legacy.set(key, value)
    if (legacy.size > 128) legacy.delete(legacy.keys().next().value)
  } else {
    bounded.set(key, value)
  }
}
global.gc()
global.gc()
const after = process.memoryUsage()
const stats = bounded.stats()
console.log(JSON.stringify({
  policy,
  fixture: { entries, patchBytes, seed: "xorshift32-index-v1" },
  retainedEntries: policy === "legacy" ? legacy.size : stats.entries,
  estimatedRetainedBytes: policy === "legacy" ? null : stats.estimatedBytes,
  evictions: policy === "legacy" ? 0 : stats.evictions,
  heapUsedAfterGC: after.heapUsed,
  heapDeltaFromBefore: after.heapUsed - before.heapUsed,
  rssAfterGC: after.rss,
  rssDeltaFromBefore: after.rss - before.rss,
  externalAfterGC: after.external,
}))
