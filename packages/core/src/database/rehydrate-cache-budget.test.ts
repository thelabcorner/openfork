import { describe, expect, test } from "bun:test"
import {
  REHYDRATE_DEFAULT_ENTRIES,
  REHYDRATE_DEFAULT_RAW_MIB,
  REHYDRATE_MAX_ENTRIES,
  REHYDRATE_MAX_RAW_MIB,
  rehydrateCacheBudget,
} from "./rehydrate-cache-budget"

const MiB = 1024 * 1024

describe("EventV2 process-local rehydration cache admission budgets", () => {
  test("keeps existing defaults with empty/unset configuration", () => {
    expect(rehydrateCacheBudget()).toEqual({
      entries: REHYDRATE_DEFAULT_ENTRIES,
      rawBytes: REHYDRATE_DEFAULT_RAW_MIB * MiB,
    })
    expect(rehydrateCacheBudget({ entries: "", rawMiB: "  " })).toEqual(rehydrateCacheBudget())
  })

  test("rejects invalid and non-finite values rather than admitting unbounded cache", () => {
    for (const invalid of ["Infinity", "-Infinity", "NaN", "invalid", "0", "-1", "1e309"]) {
      expect(rehydrateCacheBudget({ entries: invalid, rawMiB: invalid })).toEqual(rehydrateCacheBudget())
    }
  })

  test("clamps large finite numeric overrides to explicit hard maximum", () => {
    expect(rehydrateCacheBudget({ entries: "100000000", rawMiB: "100000000" })).toEqual({
      entries: REHYDRATE_MAX_ENTRIES,
      rawBytes: REHYDRATE_MAX_RAW_MIB * MiB,
    })
  })

  test("allows bounded, smaller replay working sets with integer byte accounting", () => {
    expect(rehydrateCacheBudget({ entries: "128", rawMiB: "16" })).toEqual({
      entries: 128,
      rawBytes: 16 * MiB,
    })
    expect(rehydrateCacheBudget({ entries: "2.5", rawMiB: "1.5" })).toEqual({
      entries: 2,
      rawBytes: Math.floor(1.5 * MiB),
    })
  })

  test("enforces at least one entry and one MiB of source-byte capacity", () => {
    expect(rehydrateCacheBudget({ entries: "0.01", rawMiB: "0.01" })).toEqual({
      entries: 1,
      rawBytes: MiB,
    })
  })
})
