import { describe, expect, test } from "bun:test"
import { OxpError } from "@/oxp/error"
import { OxpResult } from "@/oxp/result"

describe("OXP error contract", () => {
  test("bounds verbose downstream diagnostics before tagged-error construction", () => {
    const source = "x".repeat(OxpError.MAX_DETAIL_LENGTH + 500)
    const detail = OxpError.boundDetail(source)
    expect(detail.length).toBe(OxpError.MAX_DETAIL_LENGTH)
    expect(detail.endsWith("...")).toBe(true)
    const error = new OxpError.Conflict({ detail })
    expect(error.detail).toBe(detail)
    expect(error._tag).toBe("OXP_CONFLICT")
  })

  test("normalizes empty or non-string diagnostics to a valid detail", () => {
    expect(OxpError.boundDetail("", "fallback")).toBe("fallback")
    expect(OxpError.boundDetail(undefined, "fallback")).toBe("fallback")
    expect(OxpError.boundDetail(new Error("boom"))).toBe("boom")
  })

  test("keeps an unbindable explicit route distinct from an unavailable provider account", () => {
    const route = new OxpError.RouteBindingUnavailable({ detail: "explicit public route intent" })
    expect(route._tag).toBe("OXP_ROUTE_BINDING_UNAVAILABLE")
    expect(route.message).toBe("explicit public route intent")
    expect(OxpError.isError(route)).toBe(true)
    expect(route).not.toBeInstanceOf(OxpError.ProviderAccountUnavailable)
    expect(route).not.toBeInstanceOf(OxpError.Conflict)
    expect(route.metadata).toBeUndefined()
  })

  test("fail-closed history admission has a typed non-retryable OXP error", () => {
    const detail = "Durable admission outcome could not be established"
    const failure = new OxpError.HistoryUnavailable({ detail })
    expect(failure._tag).toBe("OXP_HISTORY_UNAVAILABLE")
    expect(failure.message).toBe(detail)
    expect(OxpError.isError(failure)).toBe(true)
    expect(failure).not.toBeInstanceOf(OxpError.Internal)
    expect(failure).not.toBeInstanceOf(OxpError.DependencyUnavailable)
    expect(OxpResult.projectError(failure)).toEqual({
      code: "OXP_HISTORY_UNAVAILABLE",
      message: detail,
      retryable: false,
    })
  })
})