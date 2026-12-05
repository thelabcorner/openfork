import { describe, expect, test } from "bun:test"
import { autoCompactionPatch, backgroundCompactionPatch, backgroundCompactionState } from "./background-compaction-settings"

describe("background compaction desktop setting", () => {
  test("defaults off when the experimental flag is absent", () => {
    expect(backgroundCompactionState({})).toEqual({ enabled: false, available: true, canToggle: true })
    expect(backgroundCompactionState({ experimental: { background_compaction: false } }).enabled).toBe(false)
    expect(backgroundCompactionState({ experimental: { background_compaction: true } }).enabled).toBe(true)
  })

  test("cannot enable while auto compaction is disabled, but can still turn an existing flag off", () => {
    expect(backgroundCompactionState({ compaction: { auto: false }, experimental: { background_compaction: true } })).toEqual({
      enabled: true,
      available: false,
      canToggle: true,
    })
    expect(backgroundCompactionState({ compaction: { auto: false } })).toEqual({
      enabled: false,
      available: false,
      canToggle: false,
    })
  })

  test("writes a narrow global configuration patch for either switch state", () => {
    expect(backgroundCompactionPatch(true)).toEqual({ experimental: { background_compaction: true } })
    expect(backgroundCompactionPatch(false)).toEqual({ experimental: { background_compaction: false } })
    expect(Object.keys(backgroundCompactionPatch(true))).toEqual(["experimental"])
    expect(autoCompactionPatch(false)).toEqual({ compaction: { auto: false } })
    expect(autoCompactionPatch(true)).toEqual({ compaction: { auto: true } })
  })
})