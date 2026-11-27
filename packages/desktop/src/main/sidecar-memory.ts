import { PerformanceObserver, monitorEventLoopDelay } from "node:perf_hooks"
import { getHeapStatistics } from "node:v8"

/**
 * Process-local diagnostics for Electron's NodeService utility isolate.
 *
 * An Electron renderer --js-flags setting is not a measurement of this isolate.
 * Never serialize process.env, raw execArgv, session data, or heap snapshots.
 */
export const SIDECAR_MEMORY_DIAGNOSTICS_ENV = "OPENFORK_SIDECAR_MEMORY_DIAGNOSTICS"
const SAMPLE_INTERVAL_MS = 5_000
const PREFIX = "[openfork:sidecar-memory] "

type GcWindow = { count: number; totalPauseMs: number; maxPauseMs: number }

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
      compressionQueuedJobs: read(compression, "queuedJobs"),
      compressionInFlightJobs: read(compression, "inFlightJobs"),
      compressionQueuedInputEstimatedBytes: read(compression, "queuedInputEstimatedBytes"),
      compressionInFlightInputEstimatedBytes: read(compression, "inFlightInputEstimatedBytes"),
      compressionAdmissionBypasses: read(compression, "admissionBypasses"),
      compressionWorkerPoolDisabled: read(compression, "workerPoolDisabled"),
      compressionInlineFallbacks: read(compression, "inlineFallbacks"),
      compressionInlineFallbackMaxMs: read(compression, "inlineFallbackMaxMs"),
      compressionInlineFallbackTotalMs: read(compression, "inlineFallbackTotalMs"),
      decompressionQueuedJobs: read(decompression, "queuedJobs"),
      decompressionInFlightJobs: read(decompression, "inFlightJobs"),
      decompressionParseQueuedJobs: read(decompression, "parseQueuedJobs"),
      decompressionRetainedEstimatedBytes: read(decompression, "retainedEstimatedBytes"),
      decompressionPeakRetainedEstimatedBytes: read(decompression, "peakRetainedEstimatedBytes"),
      decompressionPoolDisabled: read(decompression, "poolDisabled"),
      decompressionInlineFallbacks: read(decompression, "inlineFallbacks"),
      decompressionInlineFallbackMaxMs: read(decompression, "inlineFallbackMaxMs"),
      decompressionParseMaxMs: read(decompression, "parseMaxMs"),
      toolOutputsObserved: read(toolOutput, "outputs"),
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
    role: "electron-utility-sidecar" as const,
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
) {
  const owners = sanitizeSidecarMemoryOwners(ownerCounts)
  return {
    event: "sample" as const,
    role: "electron-utility-sidecar" as const,
    pid,
    timeUnixMs: sampledAt,
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    heapTotalBytes: usage.heapTotal,
    externalBytes: usage.external,
    arrayBufferBytes: usage.arrayBuffers,
    gcCount: gc.count,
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
 * Normal operation emits a single minimal startup breadcrumb. Detailed sampling
 * is explicit opt-in, local log only, and does not force garbage collection.
 */
export function startSidecarMemoryDiagnostics(options: {
  enabled?: boolean
  report?: (line: string) => void
  sampleIntervalMs?: number
  ownerCounts?: () => unknown
} = {}): () => void {
  const enabled = options.enabled ?? process.env[SIDECAR_MEMORY_DIAGNOSTICS_ENV] === "1"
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
      heapLimitBytes: getHeapStatistics().heap_size_limit,
    }),
    samplingEnabled: enabled,
  })
  if (!enabled) return () => {}

  let gc: GcWindow = { count: 0, totalPauseMs: 0, maxPauseMs: 0 }
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gc.count++
      gc.totalPauseMs += entry.duration
      gc.maxPauseMs = Math.max(gc.maxPauseMs, entry.duration)
    }
  })
  try {
    observer.observe({ entryTypes: ["gc"] })
  } catch {
    // Some embedded Node builds may not expose GC performance entries.
  }
  // Only enabled with explicit diagnostics; sampling the event-loop histogram
  // distinguishes synchronous JS/GC stalls from genuinely slow SQLite workers.
  const eventLoop = monitorEventLoopDelay({ resolution: 20 })
  eventLoop.enable()
  const interval = Math.max(1_000, options.sampleIntervalMs ?? SAMPLE_INTERVAL_MS)
  const timer = setInterval(() => {
    const window = gc
    gc = { count: 0, totalPauseMs: 0, maxPauseMs: 0 }
    const nsToMs = (value: number) => Number.isFinite(value) && value >= 0
      ? Math.round(value / 1_000) / 1_000
      : 0
    const eventLoopDelay = {
      p95Ms: nsToMs(eventLoop.percentile(95)),
      maxMs: nsToMs(eventLoop.max),
    }
    eventLoop.reset()
    try {
      // A backend refresh or missing diagnostics export can make only the
      // owner probe fail. Never drop the fundamental process memory sample.
      let ownerCounts: unknown
      try {
        ownerCounts = options.ownerCounts?.()
      } catch {}
      emit(sidecarMemorySampleRecord(
        process.memoryUsage(),
        window,
        process.pid,
        Date.now(),
        ownerCounts,
        eventLoopDelay,
      ))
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
