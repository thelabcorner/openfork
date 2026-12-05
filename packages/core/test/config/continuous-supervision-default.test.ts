import { describe, expect, test } from "bun:test"
import { ConfigExperimental } from "@opencode-ai/core/config/experimental"

describe("continuous supervision availability", () => {
  test("defaults to available without a project configuration entry", () => {
    expect(ConfigExperimental.continuousSupervisionAvailable()).toBe(true)
    expect(ConfigExperimental.continuousSupervisionAvailable({})).toBe(true)
    expect(ConfigExperimental.continuousSupervisionAvailable({ continuous_supervision: true })).toBe(true)
  })

  test("honors explicit administrative disable without granting any session consent", () => {
    expect(ConfigExperimental.continuousSupervisionAvailable({ continuous_supervision: false })).toBe(false)
    // Availability does not create supervision pairings or completion consent.
  })
})
