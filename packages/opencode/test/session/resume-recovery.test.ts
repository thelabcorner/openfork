import { describe, expect, test } from "bun:test"
import { resumeHasUnfinishedTurn } from "@/session/resume-recovery"

describe("explicit Session Resume demand", () => {
  test("does not invent provider work for empty or settled sessions", () => {
    expect(resumeHasUnfinishedTurn(undefined)).toBe(false)
    expect(resumeHasUnfinishedTurn({ role: "assistant", time: { completed: 100 }, finish: "stop" })).toBe(false)
    expect(
      resumeHasUnfinishedTurn({
        role: "assistant",
        time: { completed: 100 },
        finish: "length",
        error: { name: "APIError" },
      }),
    ).toBe(false)
    expect(resumeHasUnfinishedTurn({ role: "system" })).toBe(false)
  })

  test("preserves incomplete user, stream, and tool continuation chains", () => {
    expect(resumeHasUnfinishedTurn({ role: "user", time: { completed: 100 } })).toBe(true)
    expect(resumeHasUnfinishedTurn({ role: "assistant", time: {} })).toBe(true)
    expect(resumeHasUnfinishedTurn({ role: "assistant", time: { completed: 100 }, finish: "unknown" })).toBe(true)
    expect(resumeHasUnfinishedTurn({ role: "assistant", time: { completed: 100 }, finish: "tool-calls" })).toBe(true)
    expect(resumeHasUnfinishedTurn({ role: "assistant", time: { completed: 100 }, finish: "length" })).toBe(true)
  })
})
