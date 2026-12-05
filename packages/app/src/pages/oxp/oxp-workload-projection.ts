import type { OxpAttributionSnapshot } from "@opencode-ai/sdk/v2/client"
import type { OxpWorkloadMetrics, OxpWorkloadProfile } from "./oxp-workload-panel"

/**
 * The generated current SDK correctly describes JSON-encoded non-finite
 * numbers as number | "NaN" | "Infinity" | "-Infinity". The analytics view
 * only accepts finite numeric scalars: normalize at this one wire boundary,
 * not with casts or silent source-contract changes.
 *
 * This projection does not fetch transcripts and never invents a percentile
 * where the producer has withheld its timing estimate.
 */
type WireProfile = NonNullable<OxpAttributionSnapshot["workload"]>

const nonNegative = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0

const optionalNonNegative = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null

function projectMetrics(value: WireProfile["totals"]): OxpWorkloadMetrics {
  const successes = nonNegative(value.successes)
  const failures = nonNegative(value.failures)
  const settled = successes + failures
  return {
    calls: nonNegative(value.calls),
    successes,
    failures,
    denied: nonNegative(value.denied),
    cancelled: nonNegative(value.cancelled),
    interrupted: nonNegative(value.interrupted),
    running: nonNegative(value.running),
    unknown: nonNegative(value.unknown),
    failureRate: settled > 0 ? failures / settled : null,
    measuredDurations: nonNegative(value.measuredDurations),
    missingDurations: nonNegative(value.missingDurations),
    toolWallMs: nonNegative(value.toolWallMs),
    p50Ms: optionalNonNegative(value.p50Ms),
    p95Ms: optionalNonNegative(value.p95Ms),
  }
}

function projectToolRows(rows: WireProfile["tools"]): OxpWorkloadProfile["tools"] {
  return rows
    .filter((item) => typeof item.tool === "string" && item.tool.length > 0)
    .map((item) => ({ ...projectMetrics(item), tool: item.tool }))
}

export function projectOxpWorkloadProfile(source: WireProfile): OxpWorkloadProfile {
  return {
    scope: {
      since: nonNegative(source.scope.since),
      until: nonNegative(source.scope.until),
      ...(source.scope.activityID ? { activityID: source.scope.activityID } : {}),
    },
    bucketWidthMs: nonNegative(source.bucketWidthMs),
    totals: projectMetrics(source.totals),
    tools: projectToolRows(source.tools),
    topFailures: projectToolRows(source.topFailures),
    topTime: projectToolRows(source.topTime),
    otherTools: nonNegative(source.otherTools),
    otherCalls: nonNegative(source.otherCalls),
    buckets: source.buckets.map((bucket) => ({
      start: nonNegative(bucket.start),
      calls: nonNegative(bucket.calls),
      successes: nonNegative(bucket.successes),
      failures: nonNegative(bucket.failures),
    })),
    coverage: {
      historicalCompleteness: "unknown",
      quantileSampleLimit: nonNegative(source.coverage.quantileSampleLimit),
      p50MinimumSamples: 5,
      p95MinimumSamples: 20,
    },
  }
}
