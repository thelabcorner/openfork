import { PerformanceObserver, monitorEventLoopDelay, constants as perfConstants } from "node:perf_hooks"
import { getHeapStatistics } from "node:v8"

/**
 * Process-local diagnostics for Electron's NodeService utility isolate.
 *
 * An Electron renderer --js-flags setting is not a measurement of this isolate.
 * Never serialize process.env, raw execArgv, session data, or heap snapshots.
 */
export const SIDECAR_MEMORY_DIAGNOSTICS_ENV = "OPENFORK_SIDECAR_MEMORY_DIAGNOSTICS"
const SAMPLE_INTERVAL_MS = 5_000
const PRESSURE_HEARTBEAT_MS = 60_000
const PREFIX = "[openfork:sidecar-memory] "

type GcWindow = { count: number; totalPauseMs: number; maxPauseMs: number; majorCount?: number }
type DiagnosticsMode = "off" | "pressure" | "full"
type SidecarRole = "electron-utility-sidecar" | "external-node-sidecar"

export function resolveSidecarDiagnosticsMode(enabled: boolean | undefined, env: string | undefined): DiagnosticsMode {
  if (enabled !== undefined) return enabled ? "full" : "off"
  return env === "1" ? "full" : env === "0" ? "off" : "pressure"
}

export function shouldEmitSidecarPressureSample(input: {
  elapsedSinceReportMs: number
  heapUsedBytes: number
  heapLimitBytes: number
  gcPauseMaxMs: number
  eventLoopDelayMaxMs: number
}) {
  return input.elapsedSinceReportMs >= PRESSURE_HEARTBEAT_MS ||
    (input.heapLimitBytes > 0 && input.heapUsedBytes >= input.heapLimitBytes * 0.75) ||
    input.gcPauseMaxMs >= 100 || input.eventLoopDelayMaxMs >= 250
}

function sidecarRole(versions: { electron?: string }): SidecarRole {
  return versions.electron ? "electron-utility-sidecar" : "external-node-sidecar"
}

/**
 * Whitelist scalar owner counters at the logging boundary. Never blindly
 * serialize an object supplied by a hot-swappable backend module: even a
 * trusted local module could accidentally expose prompts or credentials.
 */
export function sanitizeSidecarMemoryOwners(value: unknown) {
  if (!value || typeof value !== "object") return undefined
  try {
    const candidate = value as Record<string, unknown>
    const v1 = candidate.v1
    const compression = candidate.compression
    const decompression = candidate.decompression
    const toolOutput = candidate.toolOutput
    const watcher = candidate.watcher
    const instances = candidate.instances
    if (![v1, compression, decompression, toolOutput, watcher, instances].some((entry) => entry && typeof entry === "object")) return undefined
    const read = (source: unknown, key: string) => {
      if (!source || typeof source !== "object") return 0
      const number = (source as Record<string, unknown>)[key]
      return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : 0
    }
    return {
      v1ActiveDrains: read(v1, "activeDrains"),
      v1HydratedMessages: read(v1, "hydratedSnapshotMessages"),
      v1HydratedParts: read(v1, "hydratedSnapshotParts"),
      v1ResidentMessages: read(v1, "residentMessages"),
      v1ResidentParts: read(v1, "residentParts"),
      v1ResidentPayloadCodeUnits: read(v1, "residentPayloadCodeUnits"),
      v1CompactedMessages: read(v1, "compactedMessages"),
      v1BufferedEvents: read(v1, "bufferedEvents"),
      v1PendingEvents: read(v1, "pendingEvents"),
      v1StaleDrains: read(v1, "staleDrains"),
      v1LoadingDrains: read(v1, "loadingDrains"),
      compressionQueuedJobs: read(compression, "queuedJobs"),
      compressionInFlightJobs: read(compression, "inFlightJobs"),
      compressionQueuedInputEstimatedBytes: read(compression, "queuedInputEstimatedBytes"),
      compressionInFlightInputEstimatedBytes: read(compression, "inFlightInputEstimatedBytes"),
      compressionWaitingInputEstimatedBytes: read(compression, "waitingInputEstimatedBytes"),
      compressionCompletedJobs: read(compression, "completed"),
      compressionAdmissionBypasses: read(compression, "admissionBypasses"),
      compressionWorkerPoolDisabled: read(compression, "workerPoolDisabled"),
      compressionInlineFallbacks: read(compression, "inlineFallbacks"),
      compressionInlineFallbackMaxMs: read(compression, "inlineFallbackMaxMs"),
      compressionInlineFallbackTotalMs: read(compression, "inlineFallbackTotalMs"),
      decompressionQueuedJobs: read(decompression, "queuedJobs"),
      decompressionInFlightJobs: read(decompression, "inFlightJobs"),
      decompressionParseQueuedJobs: read(decompression, "parseQueuedJobs"),
      decompressionParsedJobs: read(decompression, "parsedJobs"),
      decompressionWaitingJobs: read(decompression, "waitingJobs"),
      decompressionWaitingInputBytes: read(decompression, "waitingInputBytes"),
      decompressionCapacityErrors: read(decompression, "workerCapacityErrors"),
      decompressionInfrastructureErrors: read(decompression, "workerInfrastructureErrors"),
      decompressionWorkerRetries: read(decompression, "workerRetries"),
      decompressionRetainedEstimatedBytes: read(decompression, "retainedEstimatedBytes"),
      decompressionPeakRetainedEstimatedBytes: read(decompression, "peakRetainedEstimatedBytes"),
      decompressionPoolDisabled: read(decompression, "poolDisabled"),
      decompressionInlineFallbacks: read(decompression, "inlineFallbacks"),
      decompressionInlineFallbackMaxMs: read(decompression, "inlineFallbackMaxMs"),
      decompressionParseMaxMs: read(decompression, "parseMaxMs"),
      toolOutputsObserved: read(toolOutput, "outputs"),
      v1ToolOutputsSettled: read(toolOutput, "v1SettledOutputs"),
      v1LargeToolOutputsSettled: read(toolOutput, "v1LargeOutputs"),
      v1MaxToolTextEstimatedBytes: read(toolOutput, "v1MaxTextEstimatedBytes"),
      v1MaxToolMediaUriEstimatedBytes: read(toolOutput, "v1MaxFileUriEstimatedBytes"),
      largeToolOutputsObserved: read(toolOutput, "largeOutputs"),
      maxToolTextEstimatedBytes: read(toolOutput, "maxTextEstimatedBytes"),
      maxToolMediaUriEstimatedBytes: read(toolOutput, "maxFileUriEstimatedBytes"),
      watcherActiveRoots: read(watcher, "activeRoots"),
      watcherActiveSubscriptions: read(watcher, "activeSubscriptions"),
      cachedInstanceProjects: read(instances, "cachedProjects"),
      retainedInstanceWarmupFibers: read(instances, "retainedWarmupFibers"),
      activeInstanceScopedCaches: read(instances, "activeCaches"),
      residentInstanceServiceValues: read(instances, "residentDirectoryValues"),
    }
  } catch {
    // A failed or replaced backend may throw while a sample is in progress.
    return undefined
  }
}

export function explicitOldSpaceLimitMiB(argv: readonly string[]): number | null {
  let direct: number | null = null
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ""
    // Electron's utility process empirically honors V8 flags via --js-flags,
    // not the bare Node option. Prefer the effective transport when both exist.
    const jsFlag = /^--js-flags=--max[-_]old[-_]space[-_]size=(\d+)$/.exec(arg)
    if (jsFlag) {
      const value = Number(jsFlag[1])
      if (Number.isSafeInteger(value) && value > 0) return value
    }
    const inline = /^--max[-_]old[-_]space[-_]size=(\d+)$/.exec(arg)
    const separate = /^--max[-_]old[-_]space[-_]size$/.test(arg)
    const raw = inline?.[1] ?? (separate ? argv[++i] : undefined)
    if (!raw || !/^\d+$/.test(raw)) continue
    const value = Number(raw)
    if (Number.isSafeInteger(value) && value > 0) direct = value
  }
  return direct
}

export function sidecarMemoryStartupRecord(
  input: {
    pid: number
    versions: { node?: string; v8?: string; electron?: string }
    execArgv: readonly string[]
    heapLimitBytes: number
  },
) {
  return {
    event: "startup" as const,
    role: sidecarRole(input.versions),
    pid: input.pid,
    node: input.versions.node ?? null,
    v8: input.versions.v8 ?? null,
    electron: input.versions.electron ?? null,
    effectiveHeapLimitBytes: input.heapLimitBytes,
    observedOldSpaceArgMiB: explicitOldSpaceLimitMiB(input.execArgv),
    inspectorArgObserved: input.execArgv.some((flag) => /^--inspect(?:-brk)?(?:=|$)/.test(flag)),
    samplingEnabled: false,
  }
}

export function sidecarMemorySampleRecord(
  usage: Pick<NodeJS.MemoryUsage, "rss" | "heapUsed" | "heapTotal" | "external" | "arrayBuffers">,
  gc: Readonly<GcWindow>,
  pid: number,
  sampledAt: number,
  ownerCounts?: unknown,
  eventLoopDelay?: { p95Ms: number; maxMs: number },
  role: SidecarRole = sidecarRole(process.versions),
) {
  const owners = sanitizeSidecarMemoryOwners(ownerCounts)
  return {
    event: "sample" as const,
    role,
    pid,
    timeUnixMs: sampledAt,
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
    arrayBufferBytes: usage.arrayBuffers,
    gcCount: gc.count,
    gcMajorCount: gc.majorCount ?? 0,
    gcPauseTotalMs: Math.round(gc.totalPauseMs * 1000) / 1000,
    gcPauseMaxMs: Math.round(gc.maxPauseMs * 1000) / 1000,
    ...(eventLoopDelay ? {
      eventLoopDelayP95Ms: eventLoopDelay.p95Ms,
      eventLoopDelayMaxMs: eventLoopDelay.maxMs,
    } : {}),
    ...(owners ? { owners } : {}),
  }
}

/**
 * One observer and one unref'ed sampler per utility process, not per Session.
 * Normal operation emits scalar pressure windows and a low-rate heartbeat.
 * Verbose sampling is explicit opt-in, local log only, and never forces GC.
 */
export function startSidecarMemoryDiagnostics(options: {
  enabled?: boolean
  report?: (line: string) => void
  sampleIntervalMs?: number
  ownerCounts?: () => unknown
  /** Optional, scalar-only hook for the separately opted-in CPU profiler.
   * Fires even when a pressure-mode log line is intentionally suppressed. */
  onWindow?: (window: {
    eventLoopDelayMaxMs: number
    gcPauseMaxMs: number
    windowStartUnixMs: number
  }) => void
} = {}): () => void {
  const mode = resolveSidecarDiagnosticsMode(options.enabled, process.env[SIDECAR_MEMORY_DIAGNOSTICS_ENV])
  const heapLimitBytes = getHeapStatistics().heap_size_limit
  const role = sidecarRole(process.versions)
  const report = options.report ?? console.info
  const emit = (value: object) => {
    try {
      report(PREFIX + JSON.stringify(value))
    } catch {
      // A failed diagnostics sink must not affect the execution runtime.
    }
  }
  emit({
    ...sidecarMemoryStartupRecord({
      pid: process.pid,
      versions: process.versions,
      execArgv: process.execArgv,
      heapLimitBytes,
    }),
    samplingEnabled: mode !== "off",
    diagnosticsMode: mode,
  })
  if (mode === "off") return () => {}

  let gc: GcWindow = { count: 0, totalPauseMs: 0, maxPauseMs: 0, majorCount: 0 }
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gc.count++
      // Modern Node reports GC kind in detail; never read the deprecated
      // entry.kind accessor or record arbitrary performance-entry metadata.
      const kind = (entry as { detail?: { kind?: number } }).detail?.kind
      if (kind === perfConstants.NODE_PERFORMANCE_GC_MAJOR) gc.majorCount = (gc.majorCount ?? 0) + 1
      gc.totalPauseMs += entry.duration
      gc.maxPauseMs = Math.max(gc.maxPauseMs, entry.duration)
    }
  })
  let gcObservationSupported = false
  try {
    const supported = (PerformanceObserver as typeof PerformanceObserver & { supportedEntryTypes?: readonly string[] }).supportedEntryTypes
    if (supported?.includes("gc")) {
      observer.observe({ entryTypes: ["gc"] })
      gcObservationSupported = true
    }
  } catch {
    // Some embedded Node builds may not expose GC performance entries.
  }
  // Low-overhead pressure monitoring distinguishes host stalls from slow workers.
  const eventLoop = monitorEventLoopDelay({ resolution: mode === "full" ? 20 : 50 })
  eventLoop.enable()
  const interval = Math.max(1_000, options.sampleIntervalMs ?? SAMPLE_INTERVAL_MS)
  let lastReport = performance.now()
  let windowStartedAt = Date.now()
  const timer = setInterval(() => {
    const now = Date.now()
    const windowStartUnixMs = windowStartedAt
    windowStartedAt = now
    const window = gc
    gc = { count: 0, totalPauseMs: 0, maxPauseMs: 0, majorCount: 0 }
    const nsToMs = (value: number) => Number.isFinite(value) && value >= 0
      ? Math.round(value / 1_000) / 1_000
      : 0
    const eventLoopDelay = {
      p95Ms: nsToMs(eventLoop.percentile(95)),
      maxMs: nsToMs(eventLoop.max),
    }
    eventLoop.reset()
    try {
      try {
        options.onWindow?.({
          eventLoopDelayMaxMs: eventLoopDelay.maxMs,
          gcPauseMaxMs: window.maxPauseMs,
          windowStartUnixMs,
        })
      } catch {
        // A diagnostic observer is never allowed to interrupt the sampler.
      }
      const usage = process.memoryUsage()
      const monotonicNow = performance.now()
      if (mode === "pressure" && !shouldEmitSidecarPressureSample({
        elapsedSinceReportMs: monotonicNow - lastReport,
        heapUsedBytes: usage.heapUsed,
        heapLimitBytes,
        gcPauseMaxMs: window.maxPauseMs,
        eventLoopDelayMaxMs: eventLoopDelay.maxMs,
      })) return
      lastReport = monotonicNow
      // A backend refresh or missing diagnostics export can make only the
      // owner probe fail. Never drop the fundamental process memory sample.
      let ownerCounts: unknown
      try {
        ownerCounts = options.ownerCounts?.()
      } catch {}
      emit({ ...sidecarMemorySampleRecord(
        usage,
        window,
        process.pid,
        now,
        ownerCounts,
        eventLoopDelay,
        role,
      ), windowStartUnixMs, gcObservationSupported, effectiveHeapLimitBytes: heapLimitBytes, diagnosticsMode: mode })
    } catch {
      // Diagnostic sampling is best effort; errors never fail the sidecar.
    }
  }, interval)
  timer.unref?.()
  return () => {
    clearInterval(timer)
    observer.disconnect()
    eventLoop.disable()
  }
}
