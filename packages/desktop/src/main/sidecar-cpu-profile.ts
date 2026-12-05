/**
 * Explicit, short-lived CPU sampling of the *sidecar main JavaScript isolate*.
 *
 * Electron's renderer profiler and the native SQLite worker cannot identify a
 * synchronous stack that blocked the common Node event loop. A local
 * node:inspector.Session uses the in-process protocol: it opens NO TCP port.
 *
 * No raw CPU profile, script URL/path, source text, heap snapshot, prompt or
 * event payload is persisted. Only fixed-size allowlisted function summaries
 * are emitted into the existing local sidecar log. CPU profiling is disabled
 * by default and is never enabled for the Electron utility runtime.
 */
export const SIDECAR_CPU_PROFILE_ENV = "OPENFORK_SIDECAR_CPU_PROFILE"
export const SIDECAR_CPU_PROFILE_ARM_DELAY_ENV = "OPENFORK_SIDECAR_CPU_PROFILE_ARM_AFTER_MS"
export const SIDECAR_CPU_PROFILE_PREFIX = "[openfork:sidecar-cpu] "
const WINDOW_MS = 10_000
const LIFETIME_MS = 5 * 60_000
const MAX_CAPTURES = 2
const STALL_THRESHOLD_MS = 250
const SAMPLING_INTERVAL_MICROS = 2_000
const MAX_SAMPLES_TO_SUMMARIZE = 50_000
const TOP_FUNCTION_LIMIT = 12
const MAX_ARM_DELAY_MS = 15 * 60_000

/** Optional explicit delay so startup cannot consume both runtime captures.
 * Reject invalid input rather than silently activating the inspector early. */
export function resolveSidecarCpuArmDelay(raw: string | undefined): number | null {
  if (raw === undefined) return 0
  if (!/^(?:0|[1-9][0-9]{0,6})$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value <= MAX_ARM_DELAY_MS ? value : null
}

export type SidecarCpuProfileNode = {
  id: number
  callFrame?: { functionName?: string; url?: string }
  children?: number[]
}
export type SidecarCpuProfileData = {
  nodes?: SidecarCpuProfileNode[]
  samples?: number[]
  timeDeltas?: number[]
}
type ProfileSummary = ReturnType<typeof summarizeSidecarCpuProfile>

type InspectorSessionTransport = {
  connect: () => void
  disconnect: () => void
  post: (method: string, params: object, callback: (error: Error | null, result?: unknown) => void) => void
}
type WindowSample = {
  eventLoopDelayMaxMs: number
  gcPauseMaxMs: number
  windowStartUnixMs: number
}

function trustedSource(url: string | undefined) {
  if (typeof url !== "string") return "native-or-unknown"
  if (/^(?:node:|internal\/)/.test(url)) return "node-internal"
  // A remote script can choose an arbitrary URL containing "node-sidecar".
  // Only local source locations can ever authorize retaining a function name.
  if (!/^(?:file:\/\/|[a-zA-Z]:[\\/]|\/)/.test(url)) return "external-or-unknown"
  const normalized = url.replaceAll("\\", "/")
  if (/(?:^|\/)resources\/node-sidecar\//i.test(normalized)) return "openfork-bundle"
  if (/(?:^|\/)packages\/(?:core|opencode|desktop|session-ui)\//i.test(normalized)) return "openfork-source"
  return "external-or-unknown"
}

function safeFunctionName(value: unknown, source: string) {
  if (source === "external-or-unknown") return "[external]"
  if (source === "native-or-unknown") return "[native-or-unknown]"
  if (typeof value !== "string" || value.length > 90 ||
    !/^[a-zA-Z_$][\w.$]*(?: [a-zA-Z_$][\w.$]*)?$/.test(value)) return "[anonymous]"
  return value
}

/** Return aggregate self-sample counts, never raw Inspector nodes or URLs. */
export function summarizeSidecarCpuProfile(profile: SidecarCpuProfileData) {
  const nodes = new Map<number, { name: string; source: string }>()
  const parents = new Map<number, number>()
  for (const node of profile.nodes ?? []) {
    if (!Number.isSafeInteger(node.id)) continue
    const source = trustedSource(node.callFrame?.url)
    nodes.set(node.id, { name: safeFunctionName(node.callFrame?.functionName, source), source })
    for (const child of node.children ?? []) {
      if (Number.isSafeInteger(child) && !parents.has(child)) parents.set(child, node.id)
    }
  }
  const samples = profile.samples ?? []
  const counts = new Map<string, { name: string; source: string; samples: number }>()
  const paths = new Map<string, { frames: string[]; samples: number }>()
  const pathCache = new Map<number, string[]>()
  const stackFor = (nodeID: number) => {
    const known = pathCache.get(nodeID)
    if (known) return known
    const stack: string[] = []
    let current: number | undefined = nodeID
    const seen = new Set<number>()
    // Six frames preserve an actionable call chain without allowing either
    // unusually deep stacks or malicious source URLs into log messages.
    for (let depth = 0; depth < 6 && current !== undefined; depth++) {
      if (seen.has(current)) break
      seen.add(current)
      const frame = nodes.get(current)
      if (!frame) break
      stack.unshift(frame.source + ":" + frame.name)
      current = parents.get(current)
    }
    if (!stack.length) stack.push("native-or-unknown:[native-or-unknown]")
    pathCache.set(nodeID, stack)
    return stack
  }
  let totalSamples = 0
  // Processing the most recent samples bounds summary CPU even when a
  // multi-second main-thread stall delayed the rotating profile timer.
  const start = Math.max(0, samples.length - MAX_SAMPLES_TO_SUMMARIZE)
  for (let i = start; i < samples.length; i++) {
    const frame = nodes.get(samples[i]!) ?? { name: "[native-or-unknown]", source: "native-or-unknown" }
    const key = frame.source + "\0" + frame.name
    const row = counts.get(key)
    if (row) row.samples++
    else counts.set(key, { ...frame, samples: 1 })
    const stack = stackFor(samples[i]!)
    const signature = stack.join("\0")
    const stackRow = paths.get(signature)
    if (stackRow) stackRow.samples++
    else paths.set(signature, { frames: stack, samples: 1 })
    totalSamples++
  }
  const hottest = [...counts.values()]
    .sort((a, b) => b.samples - a.samples || a.source.localeCompare(b.source) || a.name.localeCompare(b.name))
    .slice(0, TOP_FUNCTION_LIMIT)
    .map((row) => ({
      source: row.source,
      function: row.name,
      selfSamples: row.samples,
      sharePct: totalSamples ? Math.round(row.samples * 10_000 / totalSamples) / 100 : 0,
    }))
  const hottestStacks = [...paths.values()]
    .sort((a, b) => b.samples - a.samples || a.frames.join(":").localeCompare(b.frames.join(":")))
    .slice(0, 8)
    .map((row) => ({
      frames: row.frames,
      selfSamples: row.samples,
      sharePct: totalSamples ? Math.round(row.samples * 10_000 / totalSamples) / 100 : 0,
    }))
  return {
    sampleCount: totalSamples,
    ignoredOldSamples: start,
    frameCount: nodes.size,
    hottest,
    hottestStacks,
  }
}

/**
 * Injectable in tests so Bun tests never start a real global inspector.
 * The actual Node process uses dynamic import and no external inspector port.
 */
export function startSidecarCpuProfiler(options: {
  enabled?: boolean
  report?: (line: string) => void
  sessionFactory?: () => Promise<InspectorSessionTransport> | InspectorSessionTransport
  now?: () => number
  windowMs?: number
  lifetimeMs?: number
  maxCaptures?: number
  /** Explicitly wait before opening the in-process inspector. Defaults to the
   * safe, strictly parsed environment setting (0 for immediate capture). */
  armAfterMs?: number
} = {}) {
  const enabled = options.enabled ?? process.env[SIDECAR_CPU_PROFILE_ENV] === "1"
  const noop = { onSample: (_input: WindowSample) => {}, stop: () => {}, enabled: false }
  if (!enabled || (process.versions as { electron?: string }).electron) return noop

  const report = options.report ?? console.info
  const armAfterMs = options.armAfterMs === undefined
    ? resolveSidecarCpuArmDelay(process.env[SIDECAR_CPU_PROFILE_ARM_DELAY_ENV])
    : Number.isSafeInteger(options.armAfterMs) && options.armAfterMs >= 0 && options.armAfterMs <= MAX_ARM_DELAY_MS
      ? options.armAfterMs
      : null
  if (armAfterMs === null) {
    try {
      report(SIDECAR_CPU_PROFILE_PREFIX + JSON.stringify({
        event: "profiler-unavailable", reason: "invalid-arm-delay",
      }))
    } catch {}
    return noop
  }
  const now = options.now ?? (() => performance.now())
  const maxDuration = Math.max(100, Math.min(LIFETIME_MS, options.lifetimeMs ?? LIFETIME_MS))
  const windowMs = Math.max(10, Math.min(WINDOW_MS, options.windowMs ?? WINDOW_MS))
  const maxCaptures = Math.max(1, Math.min(MAX_CAPTURES, options.maxCaptures ?? MAX_CAPTURES))
  let transport: InspectorSessionTransport | undefined
  let deadline: NodeJS.Timeout | undefined
  let armTimer: NodeJS.Timeout | undefined
  let stopped = false
  let recording = false
  let busy = false
  let captures = 0
  let startedAt = 0
  let windowStartedAt = 0

  const emit = (value: object) => {
    try { report(SIDECAR_CPU_PROFILE_PREFIX + JSON.stringify(value)) } catch {}
  }
  const stop = () => {
    if (stopped) return
    stopped = true
    recording = false
    if (deadline) clearTimeout(deadline)
    if (armTimer) clearTimeout(armTimer)
    try { transport?.disconnect() } catch {}
    transport = undefined
  }
  const post = (method: string, params: object = {}): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const session = transport
      if (!session || stopped) return reject(new Error("CPU profiling session stopped"))
      try { session.post(method, params, (error, result) => error ? reject(error) : resolve(result)) }
      catch (error) { reject(error) }
    })

  async function rotate(reason: "periodic" | "stall", pressure?: WindowSample) {
    if (!recording || busy || stopped) return
    busy = true
    try {
      const stoppedProfile = await post("Profiler.stop") as { profile?: SidecarCpuProfileData }
      recording = false
      if (stopped || !transport) return
      if (reason === "stall" && pressure) {
        captures++
        const summary: ProfileSummary = summarizeSidecarCpuProfile(stoppedProfile.profile ?? {})
        emit({
          event: "stall-profile",
          role: "external-node-sidecar",
          timeUnixMs: Date.now(),
          windowStartUnixMs: pressure.windowStartUnixMs,
          eventLoopDelayMaxMs: pressure.eventLoopDelayMaxMs,
          gcPauseMaxMs: pressure.gcPauseMaxMs,
          ...summary,
        })
      }
      if (captures >= maxCaptures || now() - startedAt >= maxDuration) {
        stop()
        return
      }
      await post("Profiler.start")
      if (!stopped) {
        recording = true
        windowStartedAt = now()
      }
    } catch {
      // Inspector errors are treated as diagnostic failure; never let a
      // profiling failure obstruct tools or leak local paths/error text.
      emit({ event: "profiler-unavailable", reason: "inspector-failure" })
      stop()
    } finally {
      busy = false
    }
  }

  const activate = async () => {
    try {
      const session = options.sessionFactory
        ? await options.sessionFactory()
        : (new (await import("node:inspector")).Session() as unknown as InspectorSessionTransport)
      if (stopped) { try { session.disconnect() } catch {}; return }
      transport = session
      session.connect()
      await post("Profiler.enable")
      await post("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL_MICROS })
      await post("Profiler.start")
      if (stopped) return
      recording = true
      startedAt = now()
      windowStartedAt = startedAt
      // CPU window rotation is driven by the *same* memory-diagnostics
      // sampler that decides if a stall occurred. An independent timer could
      // fire first after a long stall, throw away the hot samples, and leave
      // only an idle post-stall profile for the subsequent alarm.
      deadline = setTimeout(stop, maxDuration)
      deadline.unref?.()
      emit({
        event: "start",
        role: "external-node-sidecar",
        samplingIntervalMicros: SAMPLING_INTERVAL_MICROS,
        maxWindowMs: windowMs,
        maxLifetimeMs: maxDuration,
        maxCaptures,
      })
    } catch {
      emit({ event: "profiler-unavailable", reason: "inspector-init" })
      stop()
    }
  }
  if (armAfterMs > 0) {
    // The inspector is NOT connected or sampling during warmup. One bounded
    // timer arms it later for post-startup workloads; the five-minute profile
    // lifetime and two-capture budget begin only after the arm completes.
    armTimer = setTimeout(() => {
      armTimer = undefined
      if (!stopped) void activate()
    }, armAfterMs)
    armTimer.unref?.()
    emit({
      event: "scheduled",
      role: "external-node-sidecar",
      armAfterMs,
      maxLifetimeMs: maxDuration,
      maxCaptures,
    })
  } else {
    void activate()
  }

  return {
    enabled: true,
    onSample: (input: WindowSample) => {
      if (Number.isFinite(input.eventLoopDelayMaxMs) && input.eventLoopDelayMaxMs >= STALL_THRESHOLD_MS)
        void rotate("stall", input)
      else if (now() - windowStartedAt >= windowMs) void rotate("periodic")
    },
    stop,
  }
}
