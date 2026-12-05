import { describe, expect, test } from "bun:test"
import { retainLastGoodUsage, type ProviderResult } from "./limits-format"

const previous: ProviderResult = {
  providerId: "claude",
  providerName: "Claude",
  ok: true,
  configured: true,
  usage: { windows: {} },
  fetchedAt: 1_000,
  nextRefreshAt: 2_000,
}

describe("retainLastGoodUsage", () => {
  test("keeps the measurement and its age while surfacing the fresh failure", () => {
    const result = retainLastGoodUsage({
      ...previous,
      ok: false,
      error: "Rate limited (429)",
      usage: null,
      fetchedAt: 3_000,
      nextRefreshAt: 4_000,
    }, previous)
    expect(result.ok).toBe(false)
    expect(result.error).toBe("Rate limited (429)")
    expect(result.usage).toEqual(previous.usage)
    expect(result.fetchedAt).toBe(1_000)
    expect(result.nextRefreshAt).toBe(4_000)
  })

  test("does not invent data without a same-provider last-good reading", () => {
    const failure: ProviderResult = { ...previous, ok: false, error: "429", usage: null }
    expect(retainLastGoodUsage(failure, undefined)).toBe(failure)
    expect(retainLastGoodUsage(failure, { ...previous, providerId: "codex" })).toBe(failure)
  })

  test("respects authoritative success, unconfigured, and already-layered results", () => {
    const success: ProviderResult = { ...previous }
    expect(retainLastGoodUsage(success, previous)).toBe(success)
    const unconfigured: ProviderResult = { ...previous, ok: false, configured: false, usage: null }
    expect(retainLastGoodUsage(unconfigured, previous)).toBe(unconfigured)
    const layered: ProviderResult = { ...previous, ok: false, error: "429" }
    expect(retainLastGoodUsage(layered, previous)).toBe(layered)
  })
})
