import { describe, expect, test } from "bun:test"
import {
  explicitOldSpaceLimitMiB,
  resolveSidecarDiagnosticsMode,
  shouldEmitSidecarPressureSample,
  sanitizeSidecarMemoryOwners,
  sidecarMemorySampleRecord,
  sidecarMemoryStartupRecord,
  startSidecarMemoryDiagnostics,
} from "./sidecar-memory"

describe("sidecar memory diagnostics", () => {
  test("whitelists backend owner metrics and cannot reflect secret or payload data", () => {
    const owners = sanitizeSidecarMemoryOwners({
      secret: "credential-should-never-appear",
      v1: { activeDrains: 6, hydratedSnapshotMessages: 9_000, hydratedSnapshotParts: 9_000, residentMessages: 9_003, residentParts: 9_008, residentPayloadCodeUnits: 123_456, compactedMessages: 200, bufferedEvents: 3, pendingEvents: 2, staleDrains: 1, loadingDrains: 1, sessionID: "private" },
      compression: { queuedJobs: 2, inFlightJobs: 1, queuedInputEstimatedBytes: 14_000, inFlightInputEstimatedBytes: 7_000, completed: 24, admissionBypasses: 3, workerPoolDisabled: 1, inlineFallbacks: 5, inlineFallbackMaxMs: 90, inlineFallbackTotalMs: 150, input: "secret" },
      decompression: { queuedJobs: 1, inFlightJobs: 2, parseQueuedJobs: 3, parsedJobs: 17, retainedEstimatedBytes: 60_000, peakRetainedEstimatedBytes: 120_000, poolDisabled: 1, inlineFallbacks: 3, inlineFallbackMaxMs: 81, parseMaxMs: 67, raw: "private" },
      toolOutput: { outputs: 18, largeOutputs: 3, maxTextEstimatedBytes: 1024, maxFileUriEstimatedBytes: 8_388_608, uri: "data:secret" },
      watcher: { activeRoots: 2, activeSubscriptions: 3, path: "secret" },
      instances: { cachedProjects: 4, retainedWarmupFibers: 1, activeCaches: 13, residentDirectoryValues: 42, directory: "secret" },
    })
    expect(owners).toEqual({
      v1ActiveDrains: 6,
      v1HydratedMessages: 9_000,
      v1HydratedParts: 9_000,
      v1ResidentMessages: 9_003,
      v1ResidentParts: 9_008,
      v1ResidentPayloadCodeUnits: 123_456,
      v1CompactedMessages: 200,
      v1BufferedEvents: 3,
      v1PendingEvents: 2,
      v1StaleDrains: 1,
      v1LoadingDrains: 1,
      compressionQueuedJobs: 2,
      compressionInFlightJobs: 1,
      compressionQueuedInputEstimatedBytes: 14_000,
      compressionInFlightInputEstimatedBytes: 7_000,
      compressionWaitingInputEstimatedBytes: 0,
      compressionCompletedJobs: 24,
      compressionAdmissionBypasses: 3,
      compressionWorkerPoolDisabled: 1,
      compressionInlineFallbacks: 5,
      compressionInlineFallbackMaxMs: 90,
      compressionInlineFallbackTotalMs: 150,
      decompressionQueuedJobs: 1,
      decompressionInFlightJobs: 2,
      decompressionParseQueuedJobs: 3,
      decompressionParsedJobs: 17,
      decompressionWaitingJobs: 0,
      decompressionWaitingInputBytes: 0,
      decompressionCapacityErrors: 0,
      decompressionInfrastructureErrors: 0,
      decompressionWorkerRetries: 0,
      decompressionRetainedEstimatedBytes: 60_000,
      decompressionPeakRetainedEstimatedBytes: 120_000,
      decompressionPoolDisabled: 1,
      decompressionInlineFallbacks: 3,
      decompressionInlineFallbackMaxMs: 81,
      decompressionParseMaxMs: 67,
      toolOutputsObserved: 18,
      v1ToolOutputsSettled: 0,
      v1LargeToolOutputsSettled: 0,
      v1MaxToolTextEstimatedBytes: 0,
      v1MaxToolMediaUriEstimatedBytes: 0,
      largeToolOutputsObserved: 3,
      maxToolTextEstimatedBytes: 1024,
      maxToolMediaUriEstimatedBytes: 8_388_608,
      watcherActiveRoots: 2,
      watcherActiveSubscriptions: 3,
      cachedInstanceProjects: 4,
      retainedInstanceWarmupFibers: 1,
      activeInstanceScopedCaches: 13,
      residentInstanceServiceValues: 42,
    })
    const encoded = JSON.stringify(owners)
    for (const secret of ["credential", "private", "data:secret", "sessionID", "uri"]) {
      expect(encoded).not.toContain(secret)
    }
    expect(sanitizeSidecarMemoryOwners({ v1: { activeDrains: Number.POSITIVE_INFINITY } })?.v1ActiveDrains).toBe(0)
    expect(sanitizeSidecarMemoryOwners({ v1: { get activeDrains() { throw new Error("unavailable") } } })).toBeUndefined()
    expect(sanitizeSidecarMemoryOwners(null)).toBeUndefined()
  })

  test("reports the effective isolate heap limit instead of assuming renderer flags transfer", () => {
    const record = sidecarMemoryStartupRecord({
      pid: 412,
      versions: { node: "24.21.0", v8: "13.8", electron: "42.3.3" },
      execArgv: ["--inspect=127.0.0.1:0", "--max-old-space-size=4096"],
      heapLimitBytes: 4_345_000_000,
    })
    expect(record.effectiveHeapLimitBytes).toBe(4_345_000_000)
    expect(record.observedOldSpaceArgMiB).toBe(4096)
    expect(record.inspectorArgObserved).toBe(true)
    expect(record.role).toBe("electron-utility-sidecar")
    expect(JSON.stringify(record)).not.toContain("127.0.0.1")
  })

  test("only admits an allowlisted numeric heap argument, never raw arguments", () => {
    expect(explicitOldSpaceLimitMiB(["--max_old_space_size", "2048"])).toBe(2048)
    expect(explicitOldSpaceLimitMiB(["--js-flags=--max-old-space-size=6144"])).toBe(6144)
    expect(explicitOldSpaceLimitMiB([
      "--max-old-space-size=1024",
      "--js-flags=--max-old-space-size=4096",
    ])).toBe(4096)
    expect(explicitOldSpaceLimitMiB(["--js-flags=--max-old-space-size=6144 --inspect=0.0.0.0"])).toBeNull()
    expect(explicitOldSpaceLimitMiB(["--max-old-space-size=banana"])).toBeNull()
    expect(explicitOldSpaceLimitMiB(["--max-old-space-size=-1"])).toBeNull()
    expect(explicitOldSpaceLimitMiB(["--no-warnings", "--credential=secret"])).toBeNull()
  })

  test("samples scalar memory and GC pauses without recording application content", () => {
    const metrics = sidecarMemorySampleRecord(
      { rss: 100, heapUsed: 80, heapTotal: 90, external: 20, arrayBuffers: 10 },
      { count: 2, totalPauseMs: 1.23456, maxPauseMs: 0.98765, majorCount: 1 },
      412,
      1794940000000,
    )
    expect(metrics).toMatchObject({
      rssBytes: 100,
      heapUsedBytes: 80,
      heapTotalBytes: 90,
      externalBytes: 20,
      arrayBufferBytes: 10,
      gcCount: 2,
      gcMajorCount: 1,
      gcPauseTotalMs: 1.235,
      gcPauseMaxMs: 0.988,
    })
    const withLoop = sidecarMemorySampleRecord(
      { rss: 100, heapUsed: 80, heapTotal: 90, external: 20, arrayBuffers: 10 },
      { count: 0, totalPauseMs: 0, maxPauseMs: 0 },
      412,
      1794940000000,
      undefined,
      { p95Ms: 9.12, maxMs: 420 },
    )
    expect(withLoop).toMatchObject({ eventLoopDelayP95Ms: 9.12, eventLoopDelayMaxMs: 420 })
  })

  test("explicitly disabled sampling creates a single bounded, payload-free startup breadcrumb", () => {
    const lines: string[] = []
    const stop = startSidecarMemoryDiagnostics({ enabled: false, report: (line) => lines.push(line) })
    stop()
    stop()
    expect(lines).toHaveLength(1)
    const entry = JSON.parse(lines[0]!.slice(lines[0]!.indexOf("{")))
    expect(entry.event).toBe("startup")
    expect(entry.samplingEnabled).toBe(false)
    expect(entry.effectiveHeapLimitBytes).toBeGreaterThan(0)
    expect(Object.keys(entry).some((key) => /env|password|prompt|token|secret|session/i.test(key))).toBe(false)
  })

  test("normal launches retain pressure evidence without enabling verbose timing", () => {
    expect(resolveSidecarDiagnosticsMode(undefined, undefined)).toBe("pressure")
    expect(resolveSidecarDiagnosticsMode(undefined, "1")).toBe("full")
    expect(resolveSidecarDiagnosticsMode(undefined, "0")).toBe("off")
    expect(resolveSidecarDiagnosticsMode(false, "1")).toBe("off")
    expect(resolveSidecarDiagnosticsMode(true, "0")).toBe("full")
    const healthy = { elapsedSinceReportMs: 5_000, heapUsedBytes: 100, heapLimitBytes: 1000, gcPauseMaxMs: 4, eventLoopDelayMaxMs: 30 }
    expect(shouldEmitSidecarPressureSample(healthy)).toBe(false)
    expect(shouldEmitSidecarPressureSample({ ...healthy, elapsedSinceReportMs: 60_000 })).toBe(true)
    expect(shouldEmitSidecarPressureSample({ ...healthy, heapUsedBytes: 800 })).toBe(true)
    expect(shouldEmitSidecarPressureSample({ ...healthy, gcPauseMaxMs: 250 })).toBe(true)
    expect(shouldEmitSidecarPressureSample({ ...healthy, eventLoopDelayMaxMs: 800 })).toBe(true)
    expect(shouldEmitSidecarPressureSample({ ...healthy, heapLimitBytes: 0 })).toBe(false)
  })

  test("external Node identifies itself rather than claiming to be an Electron utility", () => {
    expect(sidecarMemoryStartupRecord({ pid: 1, versions: { node: "24.21.0" }, execArgv: [], heapLimitBytes: 100 }).role).toBe("external-node-sidecar")
  })

  test("opt-in sampling emits bounded scalar records and stops with its owner", async () => {
    const lines: string[] = []
    const stop = startSidecarMemoryDiagnostics({
      enabled: true,
      sampleIntervalMs: 1_000,
      ownerCounts: () => ({
        v1: { activeDrains: 2, hydratedSnapshotMessages: 3_000, hydratedSnapshotParts: 3_000 },
        toolOutput: { outputs: 5, maxTextEstimatedBytes: 4096 },
        payload: "UNSAFE NEVER LOG",
      }),
      report: (line) => lines.push(line),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_200))
      const samples = lines.slice(1).map((line) => JSON.parse(line.slice(line.indexOf("{"))))
      expect(samples.length).toBeGreaterThanOrEqual(1)
      expect(samples[0]).toMatchObject({ event: "sample", role: process.versions.electron ? "electron-utility-sidecar" : "external-node-sidecar", diagnosticsMode: "full" })
      expect(typeof samples[0].gcObservationSupported).toBe("boolean")
      expect(samples[0].windowStartUnixMs).toBeLessThanOrEqual(samples[0].timeUnixMs)
      expect(samples[0].effectiveHeapLimitBytes).toBeGreaterThan(0)
      expect(samples[0].rssBytes).toBeGreaterThan(0)
      expect(samples[0].heapUsedBytes).toBeGreaterThan(0)
      expect(samples[0].eventLoopDelayP95Ms).toBeGreaterThanOrEqual(0)
      expect(samples[0].eventLoopDelayMaxMs).toBeGreaterThanOrEqual(samples[0].eventLoopDelayP95Ms)
      expect(samples[0]).not.toHaveProperty("environment")
      expect(samples[0].owners).toMatchObject({
        v1ActiveDrains: 2,
        v1HydratedMessages: 3_000,
        toolOutputsObserved: 5,
      })
      expect(lines.join("\n")).not.toContain("UNSAFE NEVER LOG")
    } finally {
      stop()
    }
    const before = lines.length
    await new Promise((resolve) => setTimeout(resolve, 1_050))
    expect(lines).toHaveLength(before)
  })

  test("an unavailable diagnostics sink cannot interrupt startup", () => {
    expect(() =>
      startSidecarMemoryDiagnostics({
        enabled: false,
        report: () => { throw new Error("log transport unavailable") },
      }),
    ).not.toThrow()
  })

  test("an owner probe failure never suppresses the process memory sample", async () => {
    const records: string[] = []
    const stop = startSidecarMemoryDiagnostics({
      enabled: true,
      sampleIntervalMs: 1_000,
      report: (line) => records.push(line),
      ownerCounts: () => { throw new Error("failed runtime refresh") },
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_100))
      const samples = records.map((record) => JSON.parse(record.slice(record.indexOf("{"))))
        .filter((record) => record.event === "sample")
      expect(samples.length).toBeGreaterThan(0)
      expect(samples[0].heapUsedBytes).toBeGreaterThan(0)
      expect(samples[0].owners).toBeUndefined()
      expect(records.join("\n")).not.toContain("runtime refresh")
    } finally {
      stop()
    }
  })
})
