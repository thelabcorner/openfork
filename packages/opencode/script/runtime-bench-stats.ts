/**
 * Pure latency statistics and structural gates for the disposable runtime
 * benchmark. Deliberately has no OpenFork imports so it can be unit tested
 * without creating a database, server, instance, or worker.
 */

export type NumericSummary = {
  readonly count: number
  readonly min: number
  readonly p50: number
  readonly p95: number
  readonly p99: number
  readonly max: number
  readonly mean: number
}

export type MillisecondSummary = {
  readonly count: number
  readonly minMs: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly p99Ms: number
  readonly maxMs: number
  readonly meanMs: number
}

export type BenchmarkGate = {
  readonly name: string
  readonly ok: boolean
  readonly observed?: number
  readonly expected?: number
}

const round = (value: number) => Math.round(value * 1000) / 1000

function assertFiniteSamples(values: readonly number[], label: string) {
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`${label} must contain only finite, non-negative numbers`)
    }
  }
}

/** R-7 (linear interpolation) percentile, matching common timer summaries. */
export function percentile(values: readonly number[], fraction: number): number {
  assertFiniteSamples(values, "percentile samples")
  if (values.length === 0) return 0
  if (!(fraction >= 0 && fraction <= 1)) throw new Error("percentile fraction must be within [0, 1]")
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 1) return sorted[0]!
  const position = (sorted.length - 1) * fraction
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]!
  const weight = position - lower
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * weight
}

export function summarizeNumbers(values: readonly number[]): NumericSummary {
  assertFiniteSamples(values, "numeric samples")
  if (values.length === 0) return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 }
  let total = 0
  let min = Number.POSITIVE_INFINITY
  let max = 0
  for (const value of values) {
    total += value
    min = Math.min(min, value)
    max = Math.max(max, value)
  }
  return {
    count: values.length,
    min: round(min),
    p50: round(percentile(values, 0.5)),
    p95: round(percentile(values, 0.95)),
    p99: round(percentile(values, 0.99)),
    max: round(max),
    mean: round(total / values.length),
  }
}

export function summarizeMillis(values: readonly number[]): MillisecondSummary {
  const summary = summarizeNumbers(values)
  return {
    count: summary.count,
    minMs: summary.min,
    p50Ms: summary.p50,
    p95Ms: summary.p95,
    p99Ms: summary.p99,
    maxMs: summary.max,
    meanMs: summary.mean,
  }
}

export function gate(name: string, ok: boolean, observed?: number, expected?: number): BenchmarkGate {
  if (!name.trim()) throw new Error("benchmark gate must have a name")
  for (const value of [observed, expected]) {
    if (value !== undefined && !Number.isFinite(value)) throw new Error(`gate ${name} has a non-finite observation`)
  }
  return { name, ok, ...(observed === undefined ? {} : { observed }), ...(expected === undefined ? {} : { expected }) }
}

export function allGatesPassed(gates: readonly BenchmarkGate[]) {
  return gates.length > 0 && gates.every((item) => item.ok)
}

export function failedGates(gates: readonly BenchmarkGate[]) {
  return gates.filter((item) => !item.ok).map((item) => item.name)
}

/**
 * Compare two summaries without enforcing a machine-dependent performance
 * threshold. Used only to report an isolated-vs-reference delta.
 */
export function summaryDelta(baseline: MillisecondSummary, candidate: MillisecondSummary) {
  const deltaPercent = (base: number, next: number) =>
    base > 0 ? Math.round(((next - base) / base) * 10000) / 100 : undefined
  return {
    p50Percent: deltaPercent(baseline.p50Ms, candidate.p50Ms),
    p95Percent: deltaPercent(baseline.p95Ms, candidate.p95Ms),
    p99Percent: deltaPercent(baseline.p99Ms, candidate.p99Ms),
    maxPercent: deltaPercent(baseline.maxMs, candidate.maxMs),
  }
}
