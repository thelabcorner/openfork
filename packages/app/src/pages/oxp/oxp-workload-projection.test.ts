import { describe, expect, test } from "bun:test"
import type { OxpAttributionSnapshot } from "@opencode-ai/sdk/v2/client"
import { projectOxpWorkloadProfile } from "./oxp-workload-projection"

type WireProfile = NonNullable<OxpAttributionSnapshot["workload"]>

const fixture = (overrides: Record<string, unknown> = {}): WireProfile => ({
  scope: { since: 1_700_000_000_000, until: 1_700_000_060_000 },
  bucketWidthMs: 60_000,
  totals: {
    calls: 6,
    successes: 4,
    failures: 2,
    denied: 0,
    cancelled: 0,
    interrupted: 0,
    running: 0,
    unknown: 0,
    failureRate: 1 / 3,
    measuredDurations: 5,
    missingDurations: 1,
    toolWallMs: 2000,
    p50Ms: 125,
    p95Ms: 875,
  },
  tools: [
    { tool: "read", calls: 6, successes: 4, failures: 2,
      denied: 0, cancelled: 0, interrupted: 0, running: 0, unknown: 0,
      failureRate: 1 / 3, measuredDurations: 5, missingDurations: 1,
      toolWallMs: 2000, p50Ms: 125, p95Ms: 875 },
  ],
  topFailures: [],
  topTime: [],
  otherTools: 0,
  otherCalls: 0,
  buckets: [{ start: 1_700_000_000_000, calls: 6, successes: 4, failures: 2 }],
  coverage: { historicalCompleteness: "unknown", quantileSampleLimit: 1024, p50MinimumSamples: 5, p95MinimumSamples: 20 },
  ...overrides,
} as WireProfile)

describe("OXP SDK workload projection", () => {
  test("preserves finite scalars, tool rankings, timing quantiles and coverage", () => {
    const result = projectOxpWorkloadProfile(fixture())
    expect(result.totals).toEqual({
      calls: 6, successes: 4, failures: 2,
      denied: 0, cancelled: 0, interrupted: 0, running: 0, unknown: 0,
      failureRate: 1 / 3, measuredDurations: 5, missingDurations: 1,
      toolWallMs: 2000, p50Ms: 125, p95Ms: 875,
    })
    expect(result.tools[0]).toMatchObject({ tool: "read", p95Ms: 875 })
    expect(result.buckets).toHaveLength(1)
    expect(result.coverage.quantileSampleLimit).toBe(1024)
  })

  test("refuses SDK-encoded non-finite scalar strings and withholds missing percentiles", () => {
    const source = fixture()
    const result = projectOxpWorkloadProfile(fixture({
      totals: { ...source.totals,
        calls: "NaN", successes: "Infinity", failures: "-Infinity",
        p50Ms: "NaN", p95Ms: null, measuredDurations: "-Infinity",
        toolWallMs: Number.POSITIVE_INFINITY },
      tools: [{ ...source.tools[0]!, calls: "Infinity", p50Ms: null,
        p95Ms: "NaN", toolWallMs: "-Infinity" }],
      topFailures: [{ ...source.tools[0]!, failures: "NaN" }],
      topTime: [],
      otherTools: "NaN",
      otherCalls: "-Infinity",
      buckets: [{ start: 1000, calls: "NaN", successes: "Infinity", failures: "-Infinity" }],
      coverage: { ...source.coverage, quantileSampleLimit: "Infinity" },
    }))
    expect(result.totals.calls).toBe(0)
    expect(result.totals.successes).toBe(0)
    expect(result.totals.failures).toBe(0)
    expect(result.totals.failureRate).toBeNull()
    expect(result.totals.p50Ms).toBeNull()
    expect(result.totals.p95Ms).toBeNull()
    expect(result.totals.toolWallMs).toBe(0)
    expect(result.tools[0]).toMatchObject({
      calls: 0, p50Ms: null, p95Ms: null, toolWallMs: 0,
    })
    expect(result.topFailures[0]?.failures).toBe(0)
    expect(result.otherTools).toBe(0)
    expect(result.otherCalls).toBe(0)
    expect(result.buckets[0]).toEqual({ start: 1000, calls: 0, successes: 0, failures: 0 })
    expect(result.coverage.quantileSampleLimit).toBe(0)
  })
})
