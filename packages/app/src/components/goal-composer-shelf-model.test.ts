import { describe, expect, test } from "bun:test"
import {
  formatGoalElapsed,
  goalActiveElapsedMs,
  goalLifecycleAction,
  isGoalCountingStatus,
  isGoalTerminal,
  nextCriterionStatus,
} from "./goal-composer-shelf-model"

describe("Goal composer shelf model", () => {

  test("formats elapsed time with every applicable unit", () => {
    expect(formatGoalElapsed(-500)).toBe("0s")
    expect(formatGoalElapsed(0)).toBe("0s")
    expect(formatGoalElapsed(59_999)).toBe("59s")
    expect(formatGoalElapsed(60_000)).toBe("1m")
    expect(formatGoalElapsed(90_000)).toBe("1m 30s")
    expect(formatGoalElapsed(3_660_000)).toBe("1h 1m")
    expect(formatGoalElapsed(3_661_000)).toBe("1h 1m 1s")
    expect(formatGoalElapsed(7_200_000)).toBe("2h")
    expect(formatGoalElapsed(90_000_000)).toBe("1d 1h")
    expect(formatGoalElapsed(9 * 86_400_000 + 3 * 3_600_000 + 5 * 60_000 + 7_000)).toBe("1w 2d 3h 5m 7s")
    expect(formatGoalElapsed(65 * 86_400_000 + 2 * 3_600_000)).toBe("2mo 5d 2h")
  })

  test("maps only legal shelf lifecycle controls", () => {
    expect(goalLifecycleAction("draft")).toBe("start")
    expect(goalLifecycleAction("active")).toBe("pause")
    expect(goalLifecycleAction("paused")).toBe("resume")
    expect(goalLifecycleAction("blocked")).toBe("resume")
    expect(goalLifecycleAction("verifying")).toBeUndefined()
    expect(goalLifecycleAction("completed")).toBeUndefined()
  })

  test("cycles a criterion through every reviewable status", () => {
    expect(nextCriterionStatus("pending")).toBe("passed")
    expect(nextCriterionStatus("passed")).toBe("failed")
    expect(nextCriterionStatus("failed")).toBe("pending")
    expect(nextCriterionStatus("")).toBe("pending")
  })

  test("recognizes every terminal state", () => {
    expect(["completed", "cancelled", "failed"].every(isGoalTerminal)).toBe(true)
    expect(["draft", "active", "paused", "blocked", "verifying"].some(isGoalTerminal)).toBe(false)
  })

  test("counts only active and verifying statuses", () => {
    expect(isGoalCountingStatus("active")).toBe(true)
    expect(isGoalCountingStatus("verifying")).toBe(true)
    expect(isGoalCountingStatus("draft")).toBe(false)
    expect(isGoalCountingStatus("paused")).toBe(false)
    expect(isGoalCountingStatus("blocked")).toBe(false)
    expect(isGoalCountingStatus("completed")).toBe(false)
  })

  test("elapsed is folded activeMs plus the open segment while counting", () => {
    expect(goalActiveElapsedMs({ status: "active", time: { activeMs: 1_000, activeSince: 5_000 } }, 8_000)).toBe(4_000)
    expect(goalActiveElapsedMs({ status: "verifying", time: { activeMs: 2_000, activeSince: 0 } }, 500)).toBe(2_500)
  })

  test("elapsed freezes at folded total when not counting", () => {
    expect(goalActiveElapsedMs({ status: "paused", time: { activeMs: 3_000, activeSince: 0 } }, 99_000)).toBe(3_000)
    expect(goalActiveElapsedMs({ status: "blocked", time: { activeMs: 3_000, activeSince: null } }, 99_000)).toBe(3_000)
    expect(goalActiveElapsedMs({ status: "draft", time: { activeMs: 0 } }, 50_000)).toBe(0)
    expect(goalActiveElapsedMs({ status: "completed", time: { activeMs: 4_000 } }, 80_000)).toBe(4_000)
  })

  test("never subtracts a future segment start", () => {
    expect(goalActiveElapsedMs({ status: "active", time: { activeMs: 100, activeSince: 10_000 } }, 5_000)).toBe(100)
  })
})
