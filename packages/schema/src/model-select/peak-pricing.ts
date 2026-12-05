// OpenCode Go publishes time-of-day pricing for DeepSeek through structured
// catalog multipliers (weekday UTC windows 01:00-04:00 and 06:00-10:00, factor
// 2). The catalog is the price authority: this module only owns the published
// schedule, identity scoping, and the projection of catalog rows into the
// expected/settlement rates the shared pricing engine consumes.
import { barePricingModelID } from "../model-account-identity"
import type { PricingEntry, UsagePricing } from "./usage-profile"

export type DeepSeekRatePeriod = "peak" | "off-peak"

// Published weekday-only UTC windows. Kept as schedule metadata, not a private
// price table: the rates always come from the decoded catalog rows below.
const PEAK_WINDOWS: ReadonlyArray<{ start: number; end: number }> = [
  { start: 1, end: 4 },
  { start: 6, end: 10 },
]
const PEAK_HOURS_PER_WEEK = 5 * (3 + 4)
const HOURS_PER_WEEK = 7 * 24
export const DEEPSEEK_PEAK_FRACTION = PEAK_HOURS_PER_WEEK / HOURS_PER_WEEK
export const DEEPSEEK_OFF_PEAK_FRACTION = 1 - DEEPSEEK_PEAK_FRACTION

// Exact catalog identities that currently publish a time multiplier. This is
// identity scoping for UI badges, never a rate table. Provider-scoped so the
// flat DeepSeek rows on OpenCode Zen do not inherit Go's weekday peak schedule.
const GO_TIME_PRICED_MODEL_IDS = new Set(["deepseek-v4.1-flash", "deepseek-v4-pro"])

export const isDeepSeekPeakPricedModel = (model: { id: string; provider: { id: string } }) =>
  model.provider.id === "opencode-go" && GO_TIME_PRICED_MODEL_IDS.has(barePricingModelID(model.id))

export function deepSeekRatePeriod(date: Date): DeepSeekRatePeriod {
  const day = date.getUTCDay()
  // The published multiplier is weekday-only; weekends are entirely off-peak.
  if (day === 0 || day === 6) return "off-peak"
  const hour = date.getUTCHours()
  return PEAK_WINDOWS.some((window) => hour >= window.start && hour < window.end) ? "peak" : "off-peak"
}

export type TimeRegimePricing = { offPeak: UsagePricing; peak: UsagePricing }

export type OfficialModelPricing = {
  /** Expected $/M rates under the published schedule (time-blended if needed). */
  expected: UsagePricing
  /** Present only when the catalog prices distinct peak/off-peak rows. */
  time?: TimeRegimePricing
}

function blendTimePricing(time: TimeRegimePricing): UsagePricing {
  const peak = DEEPSEEK_PEAK_FRACTION
  const offPeak = DEEPSEEK_OFF_PEAK_FRACTION
  const mix = (off: number, atPeak: number) => off * offPeak + atPeak * peak
  return {
    input: mix(time.offPeak.input, time.peak.input),
    output: mix(time.offPeak.output, time.peak.output),
    cache: {
      read: mix(time.offPeak.cache.read, time.peak.cache.read),
      write: mix(time.offPeak.cache.write, time.peak.cache.write),
    },
  }
}

/**
 * Project the authoritative catalog rows for one model.
 *
 * Returns undefined when the catalog has no usable row for the exact bare id, so
 * callers keep their existing value rather than inventing $0. Query the Go
 * catalog only for Go models; these rows must not price Zen's flat siblings.
 */
export function officialPricingFor(
  entries: readonly PricingEntry[],
  model: { id: string },
): OfficialModelPricing | undefined {
  const id = barePricingModelID(model.id)
  const rows = entries.filter((entry) => entry.names.includes(id))
  if (rows.length === 0) return undefined
  const offPeak = rows.find((entry) => entry.timeRegime === "off-peak")?.pricing
  const peak = rows.find((entry) => entry.timeRegime === "peak")?.pricing
  if (offPeak && peak) {
    const time = { offPeak, peak }
    return { expected: blendTimePricing(time), time }
  }
  const flat = rows.find((entry) => !entry.timeRegime && !entry.threshold)
  if (flat) return { expected: flat.pricing }
  // Tiered models publish a base row plus a higher-context override; the
  // threshold map owns the override, so the base price is the expected anchor.
  const base = rows.find((entry) => entry.threshold?.operator === "<=")
  if (base) return { expected: base.pricing }
  return undefined
}
