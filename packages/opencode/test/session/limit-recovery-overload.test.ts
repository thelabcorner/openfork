import { describe, expect, test } from "bun:test"
import { explicitGatewayOverload, obsoleteOverloadRecovery } from "../../src/session/limit-recovery-overload"

const source = "msg_failed_capacity"
const recovery = {
  sourceAssistantMessageID: source,
  failureClass: "account-rate-limit",
  autoResume: true,
  manualResume: false,
}
const assistant = (message: string, statusCode: number, id = source) => [{
  info: {
    id,
    role: "assistant",
    error: {
      name: "APIError",
      data: { message, statusCode },
    },
  },
}]
const capacity = "Upstream request failed: [overloaded] the server is overloaded; retry shortly"

describe("legacy overloaded 429 recovery safety", () => {
  test("identifies only explicit 429 gateway-capacity rejection", () => {
    expect(explicitGatewayOverload(capacity, 429)).toBe(true)
    expect(explicitGatewayOverload(capacity, 503)).toBe(false)
    expect(explicitGatewayOverload("429 rate limited: overload mentioned in notes", 429)).toBe(false)
    expect(explicitGatewayOverload(undefined, 429)).toBe(false)
  })

  test("disables only matching auto-resume cursors with a proven source assistant error", () => {
    expect(obsoleteOverloadRecovery(recovery, assistant(capacity, 429))).toBe(true)
    expect(obsoleteOverloadRecovery(recovery, assistant(capacity, 429, "msg_other"))).toBe(false)
    expect(obsoleteOverloadRecovery(recovery, [])).toBe(false)
    expect(obsoleteOverloadRecovery(recovery, assistant(capacity, 503))).toBe(false)
    expect(obsoleteOverloadRecovery(recovery, assistant("Account quota exceeded", 429))).toBe(false)
  })

  test("preserves user-initiated and previously disabled recovery", () => {
    expect(obsoleteOverloadRecovery({ ...recovery, manualResume: true }, assistant(capacity, 429))).toBe(false)
    expect(obsoleteOverloadRecovery({ ...recovery, autoResume: false }, assistant(capacity, 429))).toBe(false)
    expect(obsoleteOverloadRecovery({ ...recovery, failureClass: "account-quota" }, assistant(capacity, 429))).toBe(false)
    expect(obsoleteOverloadRecovery({ ...recovery, failureClass: "rate-limit" }, assistant(capacity, 429))).toBe(true)
  })

  test("does not accept similarly named errors without the actual APIError discriminator", () => {
    const errors = [{ info: { id: source, role: "assistant", error: { name: "AuthError", data: { message: capacity, statusCode: 429 } } } }]
    expect(obsoleteOverloadRecovery(recovery, errors)).toBe(false)
  })
})
