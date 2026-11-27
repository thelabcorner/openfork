import type { File } from "./file"

/**
 * A bounded, location-scoped cache for recomputable snapshot diffs.
 *
 * Estimates are deliberately conservative: UTF-16 string length plus small
 * per-object/entry allowances. These are NOT measured V8 retained bytes;
 * the telemetry names the charge as an estimate. No patch is serialized,
 * copied, truncated, or modified for accounting.
 */
export const CHECKPOINT_DIFF_CACHE_MAX_ENTRIES = 128
// Preserve ordinary 128-entry working sets while bounding pathological patch bodies.
// The 16 MiB experiment thrashed on a 128-key broad scan; default to 96 MiB.
export const CHECKPOINT_DIFF_CACHE_MAX_ESTIMATED_BYTES = 96 * 1024 * 1024

export function estimateCheckpointDiffBytes(key: string, diffs: readonly File.Diff[]): number {
  let bytes = 128 + key.length * 2 + diffs.length * 96
  for (const diff of diffs) bytes += (diff.path.length + diff.patch.length) * 2
  return bytes
}

export function makeCheckpointDiffCache(options: {
  maxEntries?: number
  maxEstimatedBytes?: number
} = {}) {
  const maxEntries = options.maxEntries ?? CHECKPOINT_DIFF_CACHE_MAX_ENTRIES
  const maxEstimatedBytes = options.maxEstimatedBytes ?? CHECKPOINT_DIFF_CACHE_MAX_ESTIMATED_BYTES
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0 ||
      !Number.isSafeInteger(maxEstimatedBytes) || maxEstimatedBytes < 0) {
    throw new RangeError("Checkpoint diff-cache budgets must be nonnegative safe integers")
  }

  const values = new Map<string, { diffs: readonly File.Diff[]; bytes: number }>()
  let estimatedBytes = 0
  let hits = 0
  let misses = 0
  let evictions = 0
  let oversizeBypasses = 0

  const remove = (key: string) => {
    const entry = values.get(key)
    if (!entry) return false
    values.delete(key)
    estimatedBytes -= entry.bytes
    return true
  }

  return {
    get(key: string): readonly File.Diff[] | undefined {
      const hit = values.get(key)
      if (!hit) {
        misses++
        return undefined
      }
      hits++
      values.delete(key)
      values.set(key, hit)
      return hit.diffs
    },
    set(key: string, diffs: readonly File.Diff[]): void {
      remove(key)
      const bytes = estimateCheckpointDiffBytes(key, diffs)
      // An oversize result remains usable by the caller; never pin it here.
      if (maxEntries === 0 || bytes > maxEstimatedBytes) {
        oversizeBypasses++
        return
      }
      while (values.size >= maxEntries || estimatedBytes + bytes > maxEstimatedBytes) {
        const oldest = values.keys().next().value
        if (oldest === undefined) break
        remove(oldest)
        evictions++
      }
      values.set(key, { diffs, bytes })
      estimatedBytes += bytes
    },
    stats() {
      return {
        entries: values.size,
        estimatedBytes,
        maxEntries,
        maxEstimatedBytes,
        hits,
        misses,
        evictions,
        oversizeBypasses,
      }
    },
    clear() {
      values.clear()
      estimatedBytes = 0
    },
  }
}
