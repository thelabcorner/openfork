import { describe, expect, test } from "bun:test"
import { SidecarRecoveryGate } from "./sidecar-recovery-gate"

describe("sidecar unexpected-exit recovery gate", () => {
  test("OOM reason dominates zero exit code; retries only after a healthy generation", () => {
    const gate = new SidecarRecoveryGate()
    const first = gate.beginAttempt(0)!
    expect(first).toBe(1)
    expect(gate.markHealthy(first, 100)).toBe(true)
    expect(gate.onExit({ generation: first, reason: "oom", exitCode: 0, nowMs: 200 })).toEqual({
      kind: "retry",
      generation: first,
      failures: 1,
      delayMs: 1_000,
      notBeforeMs: 1_200,
      reason: "oom",
    })
    expect(gate.beginAttempt(1_199)).toBeNull()
    expect(gate.beginAttempt(1_200)).toBe(2)
  })

  test("duplicate and stale exits cannot cause retries or poison a newer generation", () => {
    const gate = new SidecarRecoveryGate()
    const first = gate.beginAttempt(0)!
    gate.markHealthy(first, 0)
    gate.onExit({ generation: first, reason: "crashed", exitCode: -1, nowMs: 100 })
    const duplicate = gate.onExit({ generation: first, reason: "crashed", exitCode: -1, nowMs: 101 })
    expect(duplicate).toEqual({ kind: "ignored", generation: first })
    const second = gate.beginAttempt(1_100)!
    expect(second).toBe(2)
    expect(gate.markHealthy(first, 1_200)).toBe(false)
    expect(gate.markHealthy(second, 1_200)).toBe(true)
    expect(gate.onExit({ generation: first, reason: "oom", exitCode: 0, nowMs: 1_300 })).toEqual({
      kind: "ignored", generation: first,
    })
    expect(gate.status).toMatchObject({ phase: "healthy", generation: second, consecutiveFailures: 1 })
  })

  test("bounded exponential backoff exhausts after configured attempts", () => {
    const gate = new SidecarRecoveryGate({ maxRetries: 2, baseDelayMs: 500, maxDelayMs: 800, stableResetMs: 20_000 })
    let generation = gate.beginAttempt(0)!
    gate.markHealthy(generation, 0)
    const first = gate.onExit({ generation, exitCode: 2, nowMs: 10 })
    expect(first).toMatchObject({ kind: "retry", delayMs: 500, failures: 1 })
    generation = gate.beginAttempt(510)!
    gate.markHealthy(generation, 520)
    const second = gate.onExit({ generation, exitCode: 0, nowMs: 530 })
    expect(second).toMatchObject({ kind: "retry", delayMs: 800, failures: 2 })
    generation = gate.beginAttempt(1330)!
    gate.markHealthy(generation, 1340)
    const third = gate.onExit({ generation, reason: "oom", exitCode: 0, nowMs: 1350 })
    expect(third).toMatchObject({ kind: "exhausted", failures: 3 })
    expect(gate.status.phase).toBe("exhausted")
    expect(gate.beginAttempt(1_000_000)).toBeNull()
  })

  test("a stable generation resets only the consecutive-failure budget", () => {
    const gate = new SidecarRecoveryGate({ maxRetries: 1, stableResetMs: 5_000 })
    let generation = gate.beginAttempt(0)!
    gate.markHealthy(generation, 0)
    gate.onExit({ generation, exitCode: 1, nowMs: 100 })
    generation = gate.beginAttempt(1_100)!
    gate.markHealthy(generation, 1_200)
    const decision = gate.onExit({ generation, exitCode: 1, nowMs: 6_300 })
    expect(decision).toMatchObject({ kind: "retry", failures: 1, delayMs: 1_000 })
  })

  test("intentional stop, shutdown and startup failures never auto-retry", () => {
    const shutdown = new SidecarRecoveryGate()
    const first = shutdown.beginAttempt(0)!
    shutdown.markHealthy(first, 1)
    expect(shutdown.onExit({ generation: first, exitCode: 0, requestedStop: true, nowMs: 2 })).toEqual({
      kind: "stopped", generation: first,
    })
    expect(shutdown.beginAttempt(99_000)).toBeNull()

    const shutdownDuringBackoff = new SidecarRecoveryGate()
    const gen = shutdownDuringBackoff.beginAttempt(0)!
    shutdownDuringBackoff.markHealthy(gen, 1)
    shutdownDuringBackoff.onExit({ generation: gen, reason: "oom", exitCode: 0, nowMs: 2 })
    shutdownDuringBackoff.stop()
    expect(shutdownDuringBackoff.beginAttempt(2_000)).toBeNull()

    const startup = new SidecarRecoveryGate()
    const startGen = startup.beginAttempt(0)!
    expect(startup.onExit({ generation: startGen, reason: "launch-failed", exitCode: 1, nowMs: 1 })).toMatchObject({
      kind: "exhausted", failures: 0,
    })
    expect(startup.beginAttempt(30_000)).toBeNull()
  })

  test("unrequested zero-code exit is still unexpected when no OOM notification arrives", () => {
    const gate = new SidecarRecoveryGate()
    const gen = gate.beginAttempt(0)!
    gate.markHealthy(gen, 0)
    expect(gate.onExit({ generation: gen, exitCode: 0, nowMs: 1 })).toMatchObject({
      kind: "retry", reason: "unknown",
    })
  })

  test("rejects invalid configurations and never schedules timers or forks", () => {
    expect(() => new SidecarRecoveryGate({ maxRetries: -1 })).toThrow(RangeError)
    expect(() => new SidecarRecoveryGate({ baseDelayMs: 0 })).toThrow(RangeError)
    expect(() => new SidecarRecoveryGate({ maxDelayMs: 10, baseDelayMs: 100 })).toThrow(RangeError)
    const gate = new SidecarRecoveryGate({ maxRetries: 0 })
    const generation = gate.beginAttempt(0)!
    gate.markHealthy(generation, 0)
    expect(gate.onExit({ generation, exitCode: 1, nowMs: 1 })).toMatchObject({ kind: "exhausted" })
    expect(gate.status.retryNotBeforeMs).toBeNull()
  })
})
