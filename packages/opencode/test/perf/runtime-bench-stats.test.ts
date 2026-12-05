import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  allGatesPassed,
  failedGates,
  gate,
  percentile,
  summarizeMillis,
  summaryDelta,
} from "../../script/runtime-bench-stats"
import {
  appendTelemetry,
  assertTelemetryRecord,
  memoryRecord,
  newRunID,
  TelemetryLeakError,
} from "../../script/runtime-bench-telemetry"

describe("runtime benchmark statistics", () => {
  test("percentiles use R-7 interpolation and never mutate input", () => {
    const values = [5, 1, 4, 2, 3]
    expect(percentile(values, 0)).toBe(1)
    expect(percentile(values, 0.5)).toBe(3)
    expect(percentile(values, 0.95)).toBeCloseTo(4.8, 6)
    expect(percentile(values, 1)).toBe(5)
    expect(values).toEqual([5, 1, 4, 2, 3])
  })

  test("summaries are scalar and empty-safe", () => {
    expect(summarizeMillis([])).toEqual({
      count: 0,
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
    })
    const summary = summarizeMillis([1, 2, 3, 4])
    expect(summary).toMatchObject({ count: 4, minMs: 1, p50Ms: 2.5, maxMs: 4, meanMs: 2.5 })
  })

  test("rejects non-finite and negative samples rather than fabricating a latency", () => {
    expect(() => summarizeMillis([1, Number.NaN])).toThrow("finite")
    expect(() => summarizeMillis([1, Number.POSITIVE_INFINITY])).toThrow("finite")
    expect(() => summarizeMillis([-1])).toThrow("non-negative")
    expect(() => percentile([1], 1.1)).toThrow("fraction")
  })

  test("gates are explicit and failed gates are named", () => {
    const gates = [gate("scenario.complete", true, 6, 6), gate("memory.budget", false, 4096, 2048)]
    expect(allGatesPassed(gates)).toBe(false)
    expect(failedGates(gates)).toEqual(["memory.budget"])
    expect(allGatesPassed([])).toBe(false)
    expect(() => gate("bad", true, Number.NaN)).toThrow("non-finite")
  })

  test("summary deltas report percentages without asserting a threshold", () => {
    const baseline = summarizeMillis([10, 10, 10, 10])
    const candidate = summarizeMillis([20, 20, 20, 20])
    expect(summaryDelta(baseline, candidate)).toEqual({ p50Percent: 100, p95Percent: 100, p99Percent: 100, maxPercent: 100 })
    expect(Object.values(summaryDelta(summarizeMillis([]), candidate)).every((value) => value === undefined)).toBe(true)
  })
})

describe("scalar benchmark telemetry", () => {
  test("accepts only finite scalar/structural records", () => {
    const record = {
      kind: "window",
      runId: newRunID(),
      phaseId: "working",
      sessions: 6,
      history: 20_000,
      gc: { count: 2, maxPauseMs: 3.5, totalPauseMs: 5 },
      eventLoopDelay: { p50Ms: 1, p95Ms: 2, p99Ms: 3, maxMs: 4 },
      memory: memoryRecord({ rss: 1, heapUsed: 2, heapTotal: 3, external: 4, arrayBuffers: 5 } as NodeJS.MemoryUsage),
      negative: { allRequestsOk: true },
    }
    expect(() => assertTelemetryRecord(record)).not.toThrow()
  })

  test("rejects paths, prompts, session ids, secrets, raw SQL, and free-form errors", () => {
    const unsafe = [
      { kind: "window", directory: "C:\\Users\\somebody" },
      { kind: "window", sessionID: "ses_123" },
      { kind: "window", prompt: "hello" },
      { kind: "window", token: "sk-secret" },
      { kind: "window", sql: "select * from message" },
      { kind: "window", error: "C:\\Users\\somebody\\db" },
      { kind: "window", detailText: "transcript" },
      { kind: "window", environment: { PATH: "C:\\" } },
    ]
    for (const record of unsafe) expect(() => assertTelemetryRecord(record)).toThrow(TelemetryLeakError)
  })

  test("rejects unsafe string values and non-finite numbers", () => {
    expect(() => assertTelemetryRecord({ kind: "window", status: "C:\\Users\\somebody" })).toThrow(TelemetryLeakError)
    expect(() => assertTelemetryRecord({ kind: "window", durationMs: Number.NaN })).toThrow(TelemetryLeakError)
    expect(() => assertTelemetryRecord({ kind: "window", durationMs: -1 })).toThrow(TelemetryLeakError)
    expect(() => assertTelemetryRecord({ kind: "window", value: undefined })).toThrow(TelemetryLeakError)
  })

  test("appendTelemetry writes one validated JSON line and refuses to write a leak", () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-bench-telemetry-"))
    try {
      const path = join(dir, "telemetry.jsonl")
      appendTelemetry(path, { kind: "gate", runId: newRunID(), phaseId: "requests", ok: true })
      expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1)
      expect(() => appendTelemetry(path, { kind: "gate", prompt: "must not persist" })).toThrow(TelemetryLeakError)
      expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
