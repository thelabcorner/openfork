import { describe, expect, test } from "bun:test"
import { createStageFailureBackoff } from "../../src/snapshot/stage-failure-backoff"

describe("shadow Git staging failure backoff", () => {
  test("suppresses repeated failed stages without pretending to have a tree", () => {
    let ms = 100
    const gate = createStageFailureBackoff(() => ms)
    expect(gate.allow()).toBe(true)
    gate.failed()
    expect(gate.diagnostics()).toMatchObject({
      stageConsecutiveFailures: 1,
      stageRetryRemainingMs: 2_000,
      stageSuppressedRetries: 0,
    })
    for (let index = 0; index < 40; index++) expect(gate.allow()).toBe(false)
    expect(gate.diagnostics().stageSuppressedRetries).toBe(40)
    ms += 1_999
    expect(gate.allow()).toBe(false)
    ms += 1
    expect(gate.allow()).toBe(true)
    // A retry that fails again extends the cooldown but is still permitted
    // once its clock deadline arrives; this is not indefinite failure caching.
    gate.failed()
    expect(gate.diagnostics().stageRetryRemainingMs).toBe(4_000)
    ms += 4_000
    expect(gate.allow()).toBe(true)
    gate.succeeded()
    expect(gate.diagnostics()).toMatchObject({
      stageConsecutiveFailures: 0,
      stageRetryRemainingMs: 0,
      stageSuppressedRetries: 41,
    })
    expect(gate.allow()).toBe(true)
  })

  test("caps exponential retries at 30 seconds even with persistent failures", () => {
    let ms = 0
    const gate = createStageFailureBackoff(() => ms)
    const expected = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]
    for (const duration of expected) {
      gate.failed()
      expect(gate.diagnostics().stageRetryRemainingMs).toBe(duration)
      ms += duration
      expect(gate.allow()).toBe(true)
    }
    gate.succeeded()
    gate.failed()
    expect(gate.diagnostics().stageRetryRemainingMs).toBe(2_000)
  })

  test("counts only rejected attempts and creates no timers or retained snapshots", () => {
    let ms = 1_000
    const gate = createStageFailureBackoff(() => ms)
    expect(gate.allow()).toBe(true)
    expect(gate.diagnostics().stageSuppressedRetries).toBe(0)
    gate.failed()
    expect(gate.allow()).toBe(false)
    ms = 4_000
    expect(gate.allow()).toBe(true)
    gate.succeeded()
    expect(gate.diagnostics().stageSuppressedRetries).toBe(1)
    expect(Object.keys(gate.diagnostics()).sort()).toEqual([
      "stageConsecutiveFailures", "stageRetryRemainingMs", "stageSuppressedRetries",
    ])
  })
})
