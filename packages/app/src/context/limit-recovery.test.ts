import { describe, expect, test } from "bun:test"
import type { SessionLimitRecoveryInfo } from "@opencode-ai/sdk/v2/client"
import { acceptRecoveryProjection } from "./limit-recovery"

const recovery = (generation: number, timeUpdated = 100, autoResume = false) =>
  ({
    sessionID: "ses_test",
    generation,
    timeUpdated,
    autoResume,
  }) as SessionLimitRecoveryInfo

describe("limit recovery projection", () => {
  test("older projections and cleared generations cannot regress or resurrect recovery", () => {
    expect(acceptRecoveryProjection(undefined, undefined, recovery(1))).toBe(true)
    expect(acceptRecoveryProjection(recovery(2), undefined, recovery(1))).toBe(false)
    expect(acceptRecoveryProjection(recovery(2), undefined, recovery(2))).toBe(true)
    expect(acceptRecoveryProjection(recovery(2), undefined, recovery(3))).toBe(true)
    expect(acceptRecoveryProjection(null, 2, recovery(2))).toBe(false)
    expect(acceptRecoveryProjection(null, 2, recovery(1))).toBe(false)
    expect(acceptRecoveryProjection(null, 2, recovery(3))).toBe(true)
  })

  test("same-generation updates cannot regress the controls after delayed refresh/event", () => {
    const autoResumeEnabled = recovery(5, 200, true)
    expect(acceptRecoveryProjection(autoResumeEnabled, undefined, recovery(5, 150))).toBe(false)
    expect(acceptRecoveryProjection(autoResumeEnabled, undefined, recovery(5, 201, false))).toBe(true)
    expect(acceptRecoveryProjection(autoResumeEnabled, undefined, recovery(4, 500))).toBe(false)
    expect(acceptRecoveryProjection(autoResumeEnabled, undefined, recovery(6, 1))).toBe(true)
  })
})
