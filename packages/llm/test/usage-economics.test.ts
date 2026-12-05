import { describe, expect, test } from "bun:test"
import { Usage, UsageEconomics } from "../src/schema"

describe("UsageEconomics", () => {
  test("captures documented fields and preserves explicit zero/false", () => {
    const economics = UsageEconomics.from({
      cost: 0,
      opencode: {
        allowance: 0,
        list_cost: 0.5,
        billing_source: "go",
        estimated: false,
      },
    })

    expect(economics).toMatchObject({
      allowance: 0,
      listCost: 0.5,
      cost: 0,
      billingSource: "go",
      estimated: false,
    })
  })

  test("omits missing and invalid fields instead of defaulting them", () => {
    const economics = UsageEconomics.from({
      cost: -1,
      opencode: {
        allowance: "1",
        list_cost: Number.POSITIVE_INFINITY,
        billing_source: "",
        estimated: "no",
      },
    })

    expect(economics).toBeUndefined()
  })

  test("keeps a valid known zero while dropping invalid siblings", () => {
    const economics = UsageEconomics.from({
      cost: 0,
      opencode: {
        allowance: -0.1,
        list_cost: null,
        billing_source: "",
        estimated: 1,
      },
    })

    expect(economics).toMatchObject({ cost: 0 })
    expect(economics).not.toHaveProperty("allowance")
    expect(economics).not.toHaveProperty("listCost")
    expect(economics).not.toHaveProperty("billingSource")
    expect(economics).not.toHaveProperty("estimated")
  })

  test("reads the documented AI SDK provider-native usage.raw fallback", () => {
    const economics = UsageEconomics.from({
      inputTokens: 1,
      raw: {
        cost: 0,
        opencode: {
          allowance: 1.25,
          billing_source: "byok",
          estimated: true,
        },
      },
    })

    expect(economics).toMatchObject({
      allowance: 1.25,
      cost: 0,
      billingSource: "byok",
      estimated: true,
    })
  })

  test("bounds billing_source and never retains unknown sibling fields", () => {
    const economics = UsageEconomics.from({
      opencode: {
        billing_source: "x".repeat(65),
        secret: "must-not-survive",
      },
    })

    expect(economics).toBeUndefined()
  })

  test("Usage stores the witness separately from token accounting", () => {
    const usage = new Usage({
      inputTokens: 2,
      outputTokens: 3,
      reasoningTokens: 1,
      economics: new UsageEconomics({ allowance: 4 }),
    })

    expect(usage.economics?.allowance).toBe(4)
    expect(usage.economics?.cost).toBeUndefined()
    // Reasonings remain part of outputTokens; the witness is not a token field.
    expect(usage.outputTokens).toBe(3)
    expect(usage.economics).not.toHaveProperty("tokens")
  })
})
