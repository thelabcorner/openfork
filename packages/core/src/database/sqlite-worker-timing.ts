/**
 * Opt-in, scalar-only timing for worker-backed SQLite. No SQL, bind values,
 * rows, paths, Session IDs, or stack traces are retained or emitted.
 */
export type SqliteWorkerTiming = {
  readonly lane: string
  readonly operation: string
  readonly roundTripMs: number
  readonly workerQueueMs: number
  readonly nativePrepareMs: number
  readonly nativeExecuteMs: number
  readonly deliveryMs: number
  readonly workerPending: number
}

const enabled = process.env.OPENFORK_SQLITE_WORKER_TIMING === "1"
const thresholdMs = 500
const buckets = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_000, 5_000, 10_000] as const
type Metric = "roundTripMs" | "workerQueueMs" | "nativePrepareMs" | "nativeExecuteMs" | "deliveryMs" | "permitWaitMs"
type LaneWindow = {
  count: number
  maxRoundTripMs: number
  metricCounts: Record<Metric, number>
  histograms: Record<Metric, number[]>
}
const lanes = new Map<string, LaneWindow>()

export function sqliteWorkerTimingEnabled() {
  return enabled
}

function laneWindow(lane: string) {
  const name = /^[a-z0-9_-]{1,32}$/i.test(lane) ? lane : "other"
  let value = lanes.get(name)
  if (!value) {
    if (lanes.size >= 16) return undefined
    value = {
      count: 0,
      maxRoundTripMs: 0,
      metricCounts: {
        roundTripMs: 0,
        workerQueueMs: 0,
        nativePrepareMs: 0,
        nativeExecuteMs: 0,
        deliveryMs: 0,
        permitWaitMs: 0,
      },
      histograms: {
        roundTripMs: Array(buckets.length + 1).fill(0),
        workerQueueMs: Array(buckets.length + 1).fill(0),
        nativePrepareMs: Array(buckets.length + 1).fill(0),
        nativeExecuteMs: Array(buckets.length + 1).fill(0),
        deliveryMs: Array(buckets.length + 1).fill(0),
        permitWaitMs: Array(buckets.length + 1).fill(0),
      },
    }
    lanes.set(name, value)
  }
  return value
}

function add(window: LaneWindow, metric: Metric, value: number) {
  window.metricCounts[metric]++
  const bucket = buckets.findIndex((upper) => value <= upper)
  window.histograms[metric][bucket < 0 ? buckets.length : bucket]++
}

export function recordSqlitePermitWait(lane: string, permitWaitMs: number) {
  if (!enabled) return
  const window = laneWindow(lane)
  if (!window) return
  add(window, "permitWaitMs", Math.max(0, permitWaitMs))
}

export function recordSqliteWorkerTiming(sample: SqliteWorkerTiming, slowThresholdMs = thresholdMs) {
  if (!enabled) return
  const window = laneWindow(sample.lane)
  if (!window) return
  window.count++
  window.maxRoundTripMs = Math.max(window.maxRoundTripMs, sample.roundTripMs)
  add(window, "roundTripMs", sample.roundTripMs)
  add(window, "workerQueueMs", sample.workerQueueMs)
  add(window, "nativePrepareMs", sample.nativePrepareMs)
  add(window, "nativeExecuteMs", sample.nativeExecuteMs)
  add(window, "deliveryMs", sample.deliveryMs)
  if (sample.roundTripMs >= slowThresholdMs) {
    // Fixed-field warning. Deliberately omit SQL text, parameter values, row
    // counts, paths and caller stacks. This is emitted only for slow samples.
    console.warn("[openfork:sqlite-worker-timing]", {
      lane: sample.lane,
      operation: sample.operation,
      roundTripMs: Math.round(sample.roundTripMs * 10) / 10,
      workerQueueMs: Math.round(sample.workerQueueMs * 10) / 10,
      nativePrepareMs: Math.round(sample.nativePrepareMs * 10) / 10,
      nativeExecuteMs: Math.round(sample.nativeExecuteMs * 10) / 10,
      deliveryMs: Math.round(sample.deliveryMs * 10) / 10,
      workerPending: sample.workerPending,
    })
  }
}

export function sqliteWorkerTimingWindow() {
  if (!enabled) return []
  const result = [...lanes.entries()].map(([lane, window]) => {
    const percentile = (metric: Metric, p: number) => {
      const histogram = window.histograms[metric]
      const metricCount = window.metricCounts[metric]
      if (metricCount === 0) return 0
      const target = Math.max(1, Math.ceil(metricCount * p))
      let cumulative = 0
      for (let index = 0; index < histogram.length; index++) {
        cumulative += histogram[index]!
        if (cumulative >= target) return index < buckets.length ? buckets[index]! : ">10000"
      }
      return 0
    }
    return {
      lane,
      count: window.count,
      maxRoundTripMs: Math.round(window.maxRoundTripMs * 10) / 10,
      roundTripP50Ms: percentile("roundTripMs", 0.5),
      roundTripP95Ms: percentile("roundTripMs", 0.95),
      workerQueueP50Ms: percentile("workerQueueMs", 0.5),
      workerQueueP95Ms: percentile("workerQueueMs", 0.95),
      nativePrepareP50Ms: percentile("nativePrepareMs", 0.5),
      nativePrepareP95Ms: percentile("nativePrepareMs", 0.95),
      nativeExecuteP50Ms: percentile("nativeExecuteMs", 0.5),
      nativeExecuteP95Ms: percentile("nativeExecuteMs", 0.95),
      deliveryP50Ms: percentile("deliveryMs", 0.5),
      deliveryP95Ms: percentile("deliveryMs", 0.95),
      permitWaitP50Ms: percentile("permitWaitMs", 0.5),
      permitWaitP95Ms: percentile("permitWaitMs", 0.95),
    }
  })
  lanes.clear()
  return result
}
