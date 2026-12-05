import { describe, expect, test } from "bun:test"
import { continuousSupervisionEnabled } from "./continuous-supervision-default"

describe("continuous supervision default availability", () => {
  test("shows enabled by default without saved preferences", () => {
    expect(continuousSupervisionEnabled()).toBe(true)
    expect(continuousSupervisionEnabled({})).toBe(true)
    expect(continuousSupervisionEnabled({ model: { providerID: "test", modelID: "auditor" } })).toBe(true)
  })
  test("preserves an explicit opt-out and allows opting in again", () => {
    expect(continuousSupervisionEnabled({ enabled: false })).toBe(false)
    expect(continuousSupervisionEnabled({ enabled: true })).toBe(true)
  })
})
