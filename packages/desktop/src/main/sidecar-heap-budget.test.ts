import { describe, expect, test } from "bun:test"
import { planSidecarHeapOverride } from "./sidecar-heap-budget"

const machine128GiB = 128 * 1024 * 1024 * 1024

describe("Electron sidecar heap override", () => {
  test("leaves Electron's default V8 heap untouched unless explicitly opted in", () => {
    expect(planSidecarHeapOverride(undefined, machine128GiB)).toEqual({
      execArgv: [],
      requestedMiB: null,
      error: null,
    })
  })

  test("uses the empirically effective --js-flags transport, never a bare Node flag", () => {
    expect(planSidecarHeapOverride("4096", machine128GiB)).toEqual({
      execArgv: ["--js-flags=--max-old-space-size=4096"],
      requestedMiB: 4096,
      error: null,
    })
    expect(planSidecarHeapOverride("2048", machine128GiB).execArgv).toEqual([
      "--js-flags=--max-old-space-size=2048",
    ])
  })

  test("rejects flags, whitespace, invalid formats and unsupported sizes without including input in diagnostics", () => {
    for (const invalid of [" --max-old-space-size=5000", "4096 --inspect=0.0.0.0:9229", "999", "6144", "9000", "2048.0", "01e4"]) {
      const result = planSidecarHeapOverride(invalid, machine128GiB)
      expect(result.execArgv).toEqual([])
      expect(result.error).toBeTruthy()
      expect(JSON.stringify(result)).not.toContain("--inspect")
    }
  })

  test("rejects a budget greater than half of physical memory", () => {
    const result = planSidecarHeapOverride("4096", 4 * 1024 * 1024 * 1024)
    expect(result.execArgv).toEqual([])
    expect(result.error).toContain("half of process memory ceiling")
    expect(planSidecarHeapOverride("1024", 4 * 1024 * 1024 * 1024, 0).execArgv).toHaveLength(1)
  })

  test("honors a tighter process memory constraint than physical RAM", () => {
    const constrained = 2 * 1024 * 1024 * 1024
    expect(planSidecarHeapOverride("2048", machine128GiB, constrained).execArgv).toEqual([])
    expect(planSidecarHeapOverride("2048", machine128GiB, constrained).error).toContain("process memory ceiling")
    expect(planSidecarHeapOverride("1024", machine128GiB, constrained).execArgv).toHaveLength(1)
    // Zero means unknown; negative/NaN limits are ignored rather than rejecting all.
    expect(planSidecarHeapOverride("4096", machine128GiB, 0).execArgv).toHaveLength(1)
  })
})
