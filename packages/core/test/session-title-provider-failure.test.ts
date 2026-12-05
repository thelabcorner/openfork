import { describe, expect, test } from "bun:test"
import { isTerminalTitleProviderFailure } from "../src/session/title-provider-failure"

describe("title provider failure retry guard", () => {
  test("does not repeat rejected credentials or a known retired model", () => {
    expect(isTerminalTitleProviderFailure(new Error("401 Unauthorized"))).toBe(true)
    expect(isTerminalTitleProviderFailure({ statusCode: 403, message: "Access denied" })).toBe(true)
    expect(isTerminalTitleProviderFailure({ error: { code: "invalid_api_key" } })).toBe(true)
    expect(isTerminalTitleProviderFailure({ isRetryable: false, message: "Rejected request" })).toBe(true)
    expect(isTerminalTitleProviderFailure(new Error("No endpoints found for thinkingmachines/inkling:free"))).toBe(true)
    expect(isTerminalTitleProviderFailure({ cause: new Error("Model not found") })).toBe(true)
  })

  test("retains recovery for transient outages and ambiguous 404s", () => {
    expect(isTerminalTitleProviderFailure(new Error("ECONNRESET"))).toBe(false)
    expect(isTerminalTitleProviderFailure({ statusCode: 429, isRetryable: true })).toBe(false)
    expect(isTerminalTitleProviderFailure({ statusCode: 502, isRetryable: true })).toBe(false)
    expect(isTerminalTitleProviderFailure({ statusCode: 404, isRetryable: true })).toBe(false)
    expect(isTerminalTitleProviderFailure(new Error("Response timed out"))).toBe(false)
    expect(isTerminalTitleProviderFailure(new Error("Model produced too many tokens"))).toBe(false)
  })

  test("bounds cyclic and hostile error structures", () => {
    const cyclic: { cause?: unknown; message: string } = { message: "temporary failure" }
    cyclic.cause = cyclic
    expect(isTerminalTitleProviderFailure(cyclic)).toBe(false)
    expect(isTerminalTitleProviderFailure(null)).toBe(false)
  })
})