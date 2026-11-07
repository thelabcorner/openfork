import { describe, expect, test } from "bun:test"
import { createNativeNotificationDeduper } from "./notification-dedupe"

describe("native notification deduplication across renderers", () => {
  test("a completed turn fires once regardless of how many renderer windows report it", () => {
    let clock = 100
    const gate = createNativeNotificationDeduper(() => clock)
    expect(gate.has("turn:local:ses_a:msg_1")).toBe(false)
    gate.mark("turn:local:ses_a:msg_1")
    expect(gate.has("turn:local:ses_a:msg_1")).toBe(true)
    expect(gate.has("turn:local:ses_a:msg_2")).toBe(false)
    expect(gate.has("turn:remote:ses_a:msg_1")).toBe(false)
    expect(gate.has(undefined)).toBe(false)
    clock += 24 * 60 * 60 * 1000
    expect(gate.has("turn:local:ses_a:msg_1")).toBe(false)
  })

  test("does not suppress a second turn while bounding the lifetime cache", () => {
    const gate = createNativeNotificationDeduper(() => 5)
    for (let i = 0; i < 1100; i++) gate.mark("turn:" + i)
    expect(gate.has("turn:0")).toBe(false)
    expect(gate.has("turn:1099")).toBe(true)
  })
})
