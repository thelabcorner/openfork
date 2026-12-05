import { expect, test } from "bun:test"
import { parseCreditRate } from "@/plugin/workbuddy"

test("real published credit multipliers preserve free vs paid distinctions", () => {
  expect(parseCreditRate("x0.00")).toEqual({ rate: 0, free: true, label: "x0.00" })
  expect(parseCreditRate("x0.79 credits")).toEqual({ rate: 0.79, free: false, label: "x0.79 credits" })
  expect(parseCreditRate("x3.47")).toEqual({ rate: 3.47, free: false, label: "x3.47" })
  expect(parseCreditRate(0)).toEqual({ rate: 0, free: true, label: "0" })
  expect(parseCreditRate(0.07)).toEqual({ rate: 0.07, free: false, label: "0.07" })
})

test("malformed, negative, nonnumeric, and embedded prices never manufacture free models", () => {
  const invalid: unknown[] = [
    undefined, null, "", " ", "unknown", "free", "x?", "x-0.5",
    "-1", -1, "x3.47 extra", "x 0.23 / request", "free x0.00", "x1.23 x0.00",
    Infinity, NaN, {}, [],
  ]
  for (const value of invalid)
    expect(parseCreditRate(value)).toEqual({ rate: 0, free: false, label: "" })
})
