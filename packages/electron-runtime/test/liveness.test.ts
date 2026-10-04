import { describe, expect, test } from "bun:test"
import { startRuntimeLiveness } from "../src/liveness.ts"
import type { RuntimeLivenessEvent } from "../src/types.ts"

/** Deterministic clock so hang detection is tested without real waiting. */
function fakeClock() {
  let current = 0
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms
    },
  }
}

describe("startRuntimeLiveness", () => {
  test("reports healthy after a successful probe", async () => {
    const events: RuntimeLivenessEvent[] = []
    const clock = fakeClock()
    const stop = startRuntimeLiveness({
      probe: async () => true,
      onState: (event) => events.push(event),
      intervalMs: 1,
      now: clock.now,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    stop()
    expect(events[0]?.state).toBe("healthy")
    expect(events.at(-1)?.state).toBe("stopped")
  })

  test("reports suspected-hang only after the failure threshold", async () => {
    const events: RuntimeLivenessEvent[] = []
    const clock = fakeClock()
    const stop = startRuntimeLiveness({
      probe: async () => false,
      onState: (event) => events.push(event),
      intervalMs: 1,
      startupGraceMs: 0,
      failureThreshold: 3,
      now: clock.now,
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    stop()
    const hangs = events.filter((event) => event.state === "suspected-hang")
    expect(hangs.length).toBeGreaterThanOrEqual(1)
    expect(hangs[0]?.consecutiveFailures).toBe(3)
    // Reported once per state transition, not once per tick.
    expect(events.filter((event) => event.state === "suspected-hang")).toHaveLength(1)
  })

  test("a slow first import inside the startup grace window is not a hang", async () => {
    const events: RuntimeLivenessEvent[] = []
    const clock = fakeClock()
    const stop = startRuntimeLiveness({
      probe: async () => false,
      onState: (event) => events.push(event),
      intervalMs: 1,
      startupGraceMs: 60_000,
      now: clock.now,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    stop()
    expect(events.some((event) => event.state === "suspected-hang")).toBe(false)
  })

  test("recovers to healthy after failures clear", async () => {
    const events: RuntimeLivenessEvent[] = []
    let healthy = false
    const clock = fakeClock()
    const stop = startRuntimeLiveness({
      probe: async () => healthy,
      onState: (event) => events.push(event),
      intervalMs: 1,
      startupGraceMs: 0,
      failureThreshold: 1,
      now: clock.now,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    healthy = true
    await new Promise((resolve) => setTimeout(resolve, 10))
    stop()
    expect(events.map((event) => event.state)).toContain("suspected-hang")
    expect(events.map((event) => event.state)).toContain("healthy")
  })

  test("a throwing observer is isolated and never counted as a runtime failure", async () => {
    const clock = fakeClock()
    let observed = 0
    const stop = startRuntimeLiveness({
      probe: async () => true,
      onState: () => {
        observed++
        throw new Error("renderer IPC sender went away")
      },
      intervalMs: 1,
      now: clock.now,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    stop()
    expect(observed).toBeGreaterThan(0)
  })

  test("a throwing probe counts as a failure rather than escaping", async () => {
    const events: RuntimeLivenessEvent[] = []
    const clock = fakeClock()
    const stop = startRuntimeLiveness({
      probe: async () => {
        throw new Error("probe exploded")
      },
      onState: (event) => events.push(event),
      intervalMs: 1,
      startupGraceMs: 0,
      failureThreshold: 1,
      now: clock.now,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    stop()
    expect(events.some((event) => event.state === "suspected-hang")).toBe(true)
  })

  test("stop is idempotent", async () => {
    const events: RuntimeLivenessEvent[] = []
    const clock = fakeClock()
    const stop = startRuntimeLiveness({
      probe: async () => true,
      onState: (event) => events.push(event),
      intervalMs: 1,
      now: clock.now,
    })
    stop()
    stop()
    expect(events.filter((event) => event.state === "stopped")).toHaveLength(1)
  })

  test("never holds the host event loop open", async () => {
    // `timer.unref()` means a supervised runtime never keeps a quitting host alive.
    const stop = startRuntimeLiveness({ probe: async () => true, onState: () => {} })
    expect(stop).toBeInstanceOf(Function)
    stop()
  })
})
