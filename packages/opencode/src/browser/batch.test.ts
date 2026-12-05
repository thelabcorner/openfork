import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Parameters, receipt, summarize, stepTimeout, validate, assertOutput } from "./batch"

describe("broker-owned bounded browser batch", () => {
  const input = {
    tabId: "owned-tab-1",
    steps: [
      { operation: "snapshot" as const, args: { format: "text" } },
      { operation: "click" as const, args: { target: { ref: "e1", snapshotVersion: 1 } } },
      { operation: "wait_for" as const, args: { condition: { type: "text", text: "Updated" } }, assertTextContains: "satisfied" },
    ],
  }

  test("requires an explicit tab and restricts all executable leaf operations", () => {
    expect(validate(input)).toBe(8000)
    expect(() => validate({ ...input, tabId: "" })).toThrow("explicit tabId")
    expect(() => validate({ ...input, steps: [] })).toThrow("1..8")
    expect(() => validate({ ...input, steps: Array(9).fill(input.steps[0]) })).toThrow("1..8")
    expect(() => validate({ ...input, steps: [{ operation: "evaluate" as never, args: {} }] })).toThrow("Invalid")
    expect(() => validate({ ...input, steps: [{ operation: "open" as never, args: {} }] })).toThrow("Invalid")
    expect(() => validate({ ...input, steps: [{ operation: "claim" as never, args: {} }] })).toThrow("Invalid")
    expect(() => validate({ ...input, steps: [{ operation: "status", args: { tabId: "foreign" } }] }))
      .toThrow("cannot override")
    expect(() => validate({ ...input, steps: [{ operation: "wait_for",
      args: { condition: { type: "expression", script: "globalThis.hijack()" } } }] }))
      .toThrow("cannot execute JavaScript")
  })

  test("canonical schema rejects unsupported browser operations before execution", () => {
    expect(Schema.decodeUnknownResult(Parameters)({
      tabId: "owned-tab-1", steps: [{ operation: "evaluate", args: { script: "alert(1)" } }],
    })._tag).toBe("Failure")
  })

  test("bounded per-leaf receipts prevent large model-visible outputs", () => {
    const r = receipt(1, "snapshot", "passed", 31.7, "é".repeat(5_000), undefined, "req-1")
    expect(new TextEncoder().encode(r.output).byteLength).toBeLessThanOrEqual(1550)
    expect(r.requestId).toBe("req-1")
    const summary = summarize([r], 1024)
    expect(new TextEncoder().encode(summary).byteLength).toBeLessThanOrEqual(1024)
    expect(summary).toContain("Browser batch")
  })

  test("step timeout is never larger than remaining deadline or ceiling", () => {
    expect(stepTimeout(45_000, 80_000)).toBe(10_000)
    expect(stepTimeout(450, 5_000)).toBe(450)
    expect(stepTimeout(0)).toBe(0)
    expect(stepTimeout(12_000, 25)).toBe(25)
  })

  test("postconditions are evaluated against result text, not inferred from command acknowledgement", () => {
    expect(assertOutput('{"waited":{"satisfied":true}}', { operation: "wait_for", args: {},
      assertTextContains: '"satisfied":true' })).toBe(true)
    expect(assertOutput('{"waited":{"satisfied":false}}', { operation: "wait_for", args: {},
      assertTextContains: '"satisfied":true' })).toBe(false)
    expect(assertOutput("any", { operation: "status", args: {} })).toBe(true)
  })
})
