/**
 * M0 probe: settled usage / provider cache semantics for ContextOccupancy.
 * Distinguishes (a) provider billed cumulative usage, (b) latest settled
 * projected footprint, (c) current in-flight occupancy (unobservable here).
 * Documents that project() is a NAIVE additive sum that includes cache
 * read+write: providers reporting inclusive input totals may double-count,
 * so the figure stays "settled/estimated footprint", never active prompt size.
 */
import { describe, expect, test } from "bun:test"
import { ContextOccupancy } from "@opencode-ai/core/session/context-occupancy"

describe("M0 usage semantics probe", () => {
  test("telemetry path reports the latest settled footprint as an additive estimate, not in-flight occupancy", () => {
    const footprint = ContextOccupancy.project({
      telemetry: {
        updatedAt: 1_000,
        context: {
          model: { providerID: "anthropic", modelID: "claude-test", name: "Claude Test", contextLimit: 200_000 },
          tokens: {
            input: 1_000,
            output: 500,
            reasoning: 200,
            cache: { read: 3_000, write: 1_000 },
          },
        },
      },
      history: {},
    })
    expect(footprint).toBeDefined()
    // naive additive sum: input+output+reasoning+cache.read+cache.write
    expect(footprint!.total).toBe(1_000 + 500 + 200 + 3_000 + 1_000)
    expect(footprint!.limit).toBe(200_000)
    expect(footprint!.usage).toBe(Math.round(((1_000 + 500 + 200 + 3_000 + 1_000) / 200_000) * 100))
    expect(footprint!.updatedAt).toBe(1_000)
    // The projection exposes NO in-flight field: absence must stay explicit in
    // the future context contract ("activeContext: unavailable"), never filled
    // with this settled number.
    expect(footprint).not.toHaveProperty("inFlight")
  })

  test("history fallback reports the latest settled record only; cumulative totals stay a separate projection", () => {
    const footprint = ContextOccupancy.project({
      telemetry: null,
      history: {
        latest: {
          providerID: "test",
          providerName: "Test Provider",
          modelID: "m1",
          modelName: "Model One",
          completedAt: 2_000,
          contextLimit: 100_000,
          tokens: { input: 10, output: 20, reasoning: 0, cacheRead: 30, cacheWrite: 40 },
        },
      },
    })
    expect(footprint).toBeDefined()
    expect(footprint!.total).toBe(10 + 20 + 0 + 30 + 40)
    expect(footprint!.updatedAt).toBe(2_000)
    // cache counters are ADDITIVE in the sum: for a provider whose input total
    // already includes cache reads this double-counts. Until a per-provider
    // normalization matrix certifies each family, consumers must label this
    // figure estimated/settled, with cache counters shown separately.
    expect(footprint!.total).toBeGreaterThan(10 + 20)
  })

  test("missing telemetry and history yield no footprint instead of a fabricated zero", () => {
    expect(ContextOccupancy.project(undefined)).toBeUndefined()
    expect(ContextOccupancy.project({ telemetry: null, history: {} })).toBeUndefined()
  })

  test("model capacity is the settled model's limit, and unknown limits stay unknown", () => {
    const unknownLimit = ContextOccupancy.project({
      telemetry: {
        updatedAt: 3_000,
        context: {
          model: { providerID: "p", modelID: "m" },
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
      history: {},
    })
    expect(unknownLimit!.limit).toBeUndefined()
    expect(unknownLimit!.usage).toBeNull()
  })
})
