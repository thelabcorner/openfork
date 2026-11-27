/**
 * Memory-safe process-local EventV2 cache budgets. The environment can tune a
 * working set but may not silently disable its admission limits.
 *
 * These are budgets for source raw_len, NOT measured decoded V8 heap bytes.
 * Keep the existing default policy unless a valid, explicitly bounded override
 * is present. No application payloads or DBs are accessed here.
 */
export const REHYDRATE_DEFAULT_ENTRIES = 1_024
export const REHYDRATE_DEFAULT_RAW_MIB = 64
export const REHYDRATE_MAX_ENTRIES = 4_096
export const REHYDRATE_MAX_RAW_MIB = 256

const mib = 1024 * 1024

function boundedNumber(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === "") return fallback
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback
  return Math.min(max, Math.max(min, numeric))
}

export function rehydrateCacheBudget(
  options: { entries?: string; rawMiB?: string } = {},
): { entries: number; rawBytes: number } {
  return {
    entries: Math.floor(boundedNumber(options.entries, REHYDRATE_DEFAULT_ENTRIES, 1, REHYDRATE_MAX_ENTRIES)),
    rawBytes: Math.floor(boundedNumber(options.rawMiB, REHYDRATE_DEFAULT_RAW_MIB, 1, REHYDRATE_MAX_RAW_MIB) * mib),
  }
}
