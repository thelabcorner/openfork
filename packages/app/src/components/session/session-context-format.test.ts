import { describe, expect, test } from "bun:test"
import { createSessionContextFormatter } from "./session-context-format"

const format = createSessionContextFormatter("en-US").duration

describe("session context time formatter", () => {
  const time = createSessionContextFormatter("en-US").time

  test("formats ISO timestamps and epoch milliseconds as the same local instant", () => {
    const iso = "2026-11-22T02:28:58.940Z"
    expect(time(iso)).toBe(time(Date.parse(iso)))
    expect(time(iso)).not.toBe("—")
    expect(time("2026-11-22T04:28:58.940+02:00")).toBe(time(iso))
    expect(time(0)).not.toBe("—")
  })

  test("does not crash the pane for missing or invalid timestamps", () => {
    for (const value of [undefined, null, "", "not a date", NaN, Infinity, 1e20]) {
      expect(time(value)).toBe("—")
    }
  })
})

describe("session context duration formatter", () => {
  test("renders sub-minute values in seconds", () => {
    expect(format(5.4)).toBe("5.4s")
    expect(format(0)).toBe("0.0s")
  })

  test("renders minute values as m s", () => {
    expect(format(96 * 60 + 49)).toBe("1h 36m 49s")
  })

  test("promotes long minute values into hours", () => {
    expect(format(828 * 60 + 52)).toBe("13h 48m 52s")
  })

  test("promotes values into days", () => {
    const value = 2 * 86_400 + 3 * 3_600 + 4 * 60 + 5
    expect(format(value)).toBe("2d 3h 4m 5s")
  })

  test("omits higher tiers when they are zero", () => {
    expect(format(3_600)).toBe("1h 0m 0s")
    expect(format(60)).toBe("1m 0s")
  })

  test("rounds seconds without ever showing a stray 60s", () => {
    expect(format(119.6)).toBe("2m 0s")
    expect(format(3_599.6)).toBe("1h 0m 0s")
  })

  test("renders absent values as a dash", () => {
    expect(format(null)).toBe("—")
    expect(format(undefined)).toBe("—")
  })
})
