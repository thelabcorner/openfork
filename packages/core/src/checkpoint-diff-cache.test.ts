import { describe, expect, test } from "bun:test"
import type { File } from "./file"
import {
  CHECKPOINT_DIFF_CACHE_MAX_ENTRIES,
  CHECKPOINT_DIFF_CACHE_MAX_ESTIMATED_BYTES,
  estimateCheckpointDiffBytes,
  makeCheckpointDiffCache,
} from "./checkpoint-diff-cache"

const diff = (path: string, patch: string): File.Diff => ({
  path: path as File.Diff["path"],
  status: "modified",
  additions: 1,
  deletions: 1,
  patch,
})

describe("checkpoint diff cache", () => {
  test("keeps exact immutable diff object identity on hits", () => {
    const cache = makeCheckpointDiffCache()
    const diffs = [diff("src/a.ts", "@@ -1 +1 @@\n-old\n+new")]
    cache.set("tree:a:b", diffs)
    expect(cache.get("tree:a:b")).toBe(diffs)
    expect(cache.stats()).toMatchObject({ entries: 1, hits: 1, misses: 0 })
    expect(cache.stats().estimatedBytes).toBe(estimateCheckpointDiffBytes("tree:a:b", diffs))
  })

  test("evicts LRU by combined estimated bytes, not only entry count", () => {
    const small = [diff("a", "x".repeat(50))]
    const large = [diff("b", "x".repeat(90))]
    const budget = estimateCheckpointDiffBytes("a", small) + estimateCheckpointDiffBytes("b", large) - 1
    const cache = makeCheckpointDiffCache({ maxEntries: 10, maxEstimatedBytes: budget })
    cache.set("a", small)
    cache.set("b", large)
    expect(cache.get("a")).toBeUndefined()
    expect(cache.get("b")).toBe(large)
    expect(cache.stats()).toMatchObject({ entries: 1, evictions: 1 })
    expect(cache.stats().estimatedBytes).toBeLessThanOrEqual(budget)
  })

  test("LRU recent hit survives entry-count pressure", () => {
    const cache = makeCheckpointDiffCache({ maxEntries: 2 })
    const a = [diff("a", "1")]
    const b = [diff("b", "2")]
    const c = [diff("c", "3")]
    cache.set("a", a)
    cache.set("b", b)
    expect(cache.get("a")).toBe(a)
    cache.set("c", c)
    expect(cache.get("b")).toBeUndefined()
    expect(cache.get("a")).toBe(a)
    expect(cache.get("c")).toBe(c)
    expect(cache.stats().entries).toBe(2)
  })

  test("oversized diffs bypass retention but remain losslessly available to caller", () => {
    const cache = makeCheckpointDiffCache({ maxEstimatedBytes: 1_000 })
    const huge = [diff("large", "a".repeat(4_096))]
    cache.set("huge", huge)
    expect(huge[0]!.patch).toHaveLength(4_096)
    expect(cache.get("huge")).toBeUndefined()
    expect(cache.stats()).toMatchObject({ entries: 0, estimatedBytes: 0, oversizeBypasses: 1 })
  })

  test("replacement and clear release cache charge and references", () => {
    const cache = makeCheckpointDiffCache()
    cache.set("key", [diff("a", "x".repeat(1000))])
    cache.set("key", [diff("a", "y")])
    expect(cache.stats()).toMatchObject({ entries: 1, evictions: 0 })
    expect(cache.stats().estimatedBytes).toBe(estimateCheckpointDiffBytes("key", [diff("a", "y")]))
    cache.clear()
    expect(cache.stats()).toMatchObject({ entries: 0, estimatedBytes: 0 })
  })

  test("enforces defaults and invalid-budget rejection", () => {
    expect(makeCheckpointDiffCache().stats()).toMatchObject({
      maxEntries: CHECKPOINT_DIFF_CACHE_MAX_ENTRIES,
      maxEstimatedBytes: CHECKPOINT_DIFF_CACHE_MAX_ESTIMATED_BYTES,
    })
    expect(() => makeCheckpointDiffCache({ maxEntries: -1 })).toThrow(RangeError)
    expect(() => makeCheckpointDiffCache({ maxEstimatedBytes: Infinity })).toThrow(RangeError)
    const noCache = makeCheckpointDiffCache({ maxEntries: 0 })
    noCache.set("none", [diff("a", "b")])
    expect(noCache.stats().entries).toBe(0)
  })
})
