import { describe, expect, test } from "bun:test"
import { supervisionBlockedKey, pollSupervisionWhileWorking } from "./supervision-status-presentation"

describe("Continuous Supervision status presentation", () => {
  test("distinguishes cross-route denial from review failure and unknown sanitized reasons", () => {
    expect(supervisionBlockedKey("cross_route_consent_required")).toBe("supervision.issue.crossRoute")
    expect(supervisionBlockedKey("auditor_route_unavailable")).toBe("supervision.issue.modelRoute")
    expect(supervisionBlockedKey("auditor_invalid_verdict")).toBe("supervision.issue.verdict")
    expect(supervisionBlockedKey("focused_goal_active")).toBe("supervision.issue.goalActive")
    expect(supervisionBlockedKey("prompt_budget_exceeded")).toBe("supervision.issue.evidence")
    expect(supervisionBlockedKey("arbitrary secret: do not render")).toBe("supervision.issue.generic")
    expect(supervisionBlockedKey(null)).toBeUndefined()
  })
  test("refreshes a live active worker only, not idle or disabled pairings", () => {
    expect(pollSupervisionWhileWorking({ enabled: true, working: true, phase: "unknown" })).toBe(true)
    expect(pollSupervisionWhileWorking({ enabled: true, working: true, phase: "degraded" })).toBe(true)
    expect(pollSupervisionWhileWorking({ enabled: true, working: false, phase: "unknown" })).toBe(false)
    expect(pollSupervisionWhileWorking({ enabled: false, working: true, phase: "disabled" })).toBe(false)
  })
})
