import { describe, expect, test } from "bun:test"
import { explicitGatewayOverload, obsoleteOverloadRecovery } from "./limit-recovery-overload"

const failure = {
  info: {
    id: "msg_failed",
    role: "assistant",
    error: {
      name: "APIError",
      data: {
        message: "Upstream request failed: [overloaded] the server is overloaded; retry shortly",
        statusCode: 429,
      },
    },
  },
}
const recovery = {
  sourceAssistantMessageID: "msg_failed",
  failureClass: "account-rate-limit",
  autoResume: true,
  manualResume: false,
}
describe("obsolete OXP gateway overload recovery", () => {
  test("only an explicit capacity code paired with HTTP 429 is an overload", () => {
    expect(explicitGatewayOverload(failure.info.error.data.message, 429)).toBe(true)
    expect(explicitGatewayOverload(failure.info.error.data.message, 503)).toBe(false)
    expect(explicitGatewayOverload("account is overloaded (trace: [overloaded])", 429)).toBe(false)
    expect(explicitGatewayOverload("too many requests", 429)).toBe(false)
  })

  test("disarms an old automatic cursor while preserving the worker and history", () => {
    expect(obsoleteOverloadRecovery(recovery, [failure])).toBe(true)
    expect(obsoleteOverloadRecovery({ ...recovery, failureClass: "rate-limit" }, [failure])).toBe(true)
    expect(obsoleteOverloadRecovery({ ...recovery, autoResume: false }, [failure])).toBe(false)
    expect(obsoleteOverloadRecovery({ ...recovery, manualResume: true }, [failure])).toBe(false)
    expect(obsoleteOverloadRecovery({ ...recovery, failureClass: "account-quota" }, [failure])).toBe(false)
    expect(obsoleteOverloadRecovery({ ...recovery, sourceAssistantMessageID: "msg_other" }, [failure])).toBe(false)
    expect(
      obsoleteOverloadRecovery(recovery, [
        { ...failure, info: { ...failure.info, error: { ...failure.info.error, name: "OtherError" } } },
      ]),
    ).toBe(false)
    expect(
      obsoleteOverloadRecovery(recovery, [
        {
          ...failure,
          info: {
            ...failure.info,
            error: { ...failure.info.error, data: { ...failure.info.error.data, statusCode: 503 } },
          },
        },
      ]),
    ).toBe(false)
    expect(obsoleteOverloadRecovery(recovery, [])).toBe(false)
  })
})
