import { describe, expect, test } from "bun:test"
import { boundedEvaluation, evaluationExpression } from "./browser-evaluation"

describe("bounded browser evaluation (Chrome + Electron)", () => {
  test("does not alter legacy scripts with no args", () => {
    expect(evaluationExpression("document.title")).toBe("document.title")
  })

  test("function argument delivery is explicit, not silently dropped", () => {
    const expression = evaluationExpression("(a, b) => a + b", [2, 3])
    expect(expression).toContain("const fn = ((a, b) => a + b)")
    expect(expression).toContain("fn(...[2,3])")
    expect(() => evaluationExpression("x", {} as unknown as unknown[])).toThrow()
    expect(() => evaluationExpression("() => 1", [BigInt(1)])).toThrow("JSON-serializable")
  })

  test("enforces UTF-8 bytes and never exposes a partial JSON result", () => {
    expect(boundedEvaluation({ ok: true }, 64)).toMatchObject({ result: { ok: true }, truncated: false })
    expect(boundedEvaluation("é".repeat(32), 32)).toMatchObject({ result: null, type: "string", truncated: true })
    expect(boundedEvaluation(["a", "b"], 2)).toMatchObject({ result: null, type: "array", truncated: true })
    expect(boundedEvaluation(undefined)).toMatchObject({ result: null, type: "undefined", truncated: false })
    expect(() => boundedEvaluation("x", 0)).toThrow("positive integer")
    expect(() => boundedEvaluation({ x: BigInt(1) })).toThrow("not JSON-serializable")
  })

  test("host cap is authoritative even when caller requests a larger budget", () => {
    expect(boundedEvaluation("A".repeat(100), 60000, 32).truncated).toBe(true)
  })
})
