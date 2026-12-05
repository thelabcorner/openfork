import { describe, expect, test } from "bun:test"
import { supervisionControlFailure } from "./supervision-control-failure"

describe("Continuous Supervision control error mapping", () => {
  test("identifies focus, stale, and reviewer-policy conflicts from SDK wrapped HTTP JSON", () => {
    const wrapped = (status: number, message: string) => new Error(message, {
      cause: { status, body: { name: "ConflictError", data: { message } } },
    })
    expect(supervisionControlFailure(wrapped(409, "Cannot enable Continuous Supervision while this Session has a focused Goal")).key)
      .toBe("supervision.control.error.goal")
    expect(supervisionControlFailure(wrapped(409, "Supervision revision is stale"))).toEqual({
      key: "supervision.control.error.conflict", status: 409,
    })
    expect(supervisionControlFailure(wrapped(409, "already_enabled_with_different_policy")).key)
      .toBe("supervision.control.error.policy")
  })
  test("uses HTTP status for safe user guidance, never arbitrary backend text", () => {
    const error = (status: number) => new Error("arbitrary credential or internal path", { cause: { status, body: {} } })
    expect(supervisionControlFailure(error(400)).key).toBe("supervision.control.error.ineligible")
    expect(supervisionControlFailure(error(403)).key).toBe("supervision.control.error.permission")
    expect(supervisionControlFailure(error(404)).key).toBe("supervision.control.error.notFound")
    expect(supervisionControlFailure(error(503)).key).toBe("supervision.control.error.unavailable")
    expect(supervisionControlFailure(error(500)).key).toBe("supervision.control.error.unknown")
    expect(supervisionControlFailure(new Error("Failed to fetch")).key).toBe("supervision.control.error.network")
  })
})
