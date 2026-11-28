import { createHash } from "node:crypto"
import { performance } from "node:perf_hooks"

// These are operational reference points, not an OpenAI lease or expiry contract.
// ChatGPT tool access has been observed beyond the former ~25-minute baseline.
export const HANDOFF_AFTER_MS = 20 * 60 * 1000
export const PRIOR_BASELINE_MS = 25 * 60 * 1000
export const OBSERVATION_MILESTONES = [
  { key: "25m", ms: 25 * 60 * 1000 },
  { key: "30m", ms: 30 * 60 * 1000 },
  { key: "45m", ms: 45 * 60 * 1000 },
  { key: "60m", ms: 60 * 60 * 1000 },
  { key: "90m", ms: 90 * 60 * 1000 },
] as const

type Milestone = (typeof OBSERVATION_MILESTONES)[number]["key"]

const MAX_TRACKED_PARENTS = 256
// This bounds process-local storage, NOT the host's tool window. A new span
// after eviction/restart is never evidence of a new ChatGPT turn or lease.
const RETAIN_IDLE_MS = 2 * 60 * 60 * 1000
const MAX_CORRELATION_BYTES = 1024

export interface ParentCorrelation {
  readonly scheme: "openai/session"
  readonly value: string
  readonly scope: "conversation"
}

type Entry = {
  epoch: number
  spanID: number
  epochObservedAt: number
  lastCallAt: number
  callCount: number
  /** Historical name: advisory prepared once; MCP delivery is not acknowledged. */
  handoffReminderDelivered: boolean
  durableContinuationEstablished: boolean
  firstSuccessfulCallStartedAt?: number
  lastSuccessfulCallStartedAt?: number
  successfulMilestonesMask: number
}

export type Observation =
  | { readonly state: "unattributed"; readonly shouldRemind: false }
  | {
      readonly state: "active" | "handoff-recommended"
      /** Historical field name: an observed process-local span, not a proven host epoch. */
      readonly epoch: number
      /** Internal settlement fence; never an authorization token or external parent identity. */
      readonly spanID: number
      readonly observedAgeMs: number
      readonly observedBeyondPriorBaseline: boolean
      readonly shouldRemind: boolean
      readonly durableContinuationEstablished: boolean
    }

export interface Stats {
  /** Count of observed tracking spans, not a count of authenticated ChatGPT turns. */
  readonly parentEpochs: number
  readonly parentEpochReminders: number
  readonly conversationCorrelatedCalls: number
  readonly unattributedParentCalls: number
  readonly trackedParents: number
  /** Calls reaching OXP after the prior 25m baseline, regardless of leaf success. */
  readonly callsStartedAfterPriorBaseline: number
  /** Calls with successful leaf execution which STARTED after the prior baseline. */
  readonly successfulCallsStartedAfterPriorBaseline: number
  readonly maxSuccessfulCallStartAgeMs: number
  readonly longestSuccessfulCallStartSpanMs: number
  /** Distinct observed spans with a successful call STARTING at/after the milestone. */
  readonly successfulCallStartMilestones: Readonly<Record<Milestone, number>>
}

function boundedCorrelation(value: unknown) {
  return typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_CORRELATION_BYTES
    ? value
    : undefined
}

function keyOf(correlation: ParentCorrelation | undefined) {
  if (!correlation) return
  return createHash("sha256")
    .update(correlation.scheme, "utf8")
    .update("\0")
    .update(correlation.value, "utf8")
    .digest("base64url")
}

export function parentCorrelation(meta: unknown): ParentCorrelation | undefined {
  const source =
    meta && typeof meta === "object" && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)
      : undefined
  const chatGPTSession = boundedCorrelation(source?.["openai/session"])
  if (chatGPTSession) {
    return {
      scheme: "openai/session",
      value: chatGPTSession,
      scope: "conversation",
    }
  }
  // openai/subject identifies a user, not a conversation. Neither subject
  // nor MCP transport/session identity is a valid parent-correlation fallback.
  return undefined
}

export function makeTracker(options: { readonly now?: () => number } = {}) {
  const now = options.now ?? (() => performance.now())
  const entries = new Map<string, Entry>()
  let nextSpanID = 0
  let parentEpochs = 0
  let parentEpochReminders = 0
  let conversationCorrelatedCalls = 0
  let unattributedParentCalls = 0
  let callsStartedAfterPriorBaseline = 0
  let successfulCallsStartedAfterPriorBaseline = 0
  let maxSuccessfulCallStartAgeMs = 0
  let longestSuccessfulCallStartSpanMs = 0
  const successfulCallStartMilestones: Record<Milestone, number> = {
    "25m": 0,
    "30m": 0,
    "45m": 0,
    "60m": 0,
    "90m": 0,
  }

  const prune = (at: number) => {
    for (const [key, entry] of entries) {
      if (at - entry.lastCallAt >= RETAIN_IDLE_MS) entries.delete(key)
    }
    while (entries.size >= MAX_TRACKED_PARENTS) {
      let oldestKey: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [key, entry] of entries) {
        if (entry.lastCallAt < oldestAt) {
          oldestAt = entry.lastCallAt
          oldestKey = key
        }
      }
      if (!oldestKey) break
      entries.delete(oldestKey)
    }
  }

  const begin = (key: string, at: number) => {
    // Globally unique within this host run so durable activity segmentation
    // cannot accidentally merge spans after idle/cardinality eviction.
    const spanID = ++nextSpanID
    const entry: Entry = {
      epoch: spanID,
      spanID,
      epochObservedAt: at,
      lastCallAt: at,
      callCount: 1,
      handoffReminderDelivered: false,
      durableContinuationEstablished: false,
      successfulMilestonesMask: 0,
    }
    entries.set(key, entry)
    parentEpochs += 1
    return entry
  }

  const observe = (correlation: ParentCorrelation | undefined): Observation => {
    const key = keyOf(correlation)
    if (!key) {
      unattributedParentCalls += 1
      return { state: "unattributed", shouldRemind: false }
    }
    conversationCorrelatedCalls += 1
    const at = now()
    // A successful MCP invocation after 25m is evidence AGAINST treating 25m
    // as an exact deadline. It cannot prove whether the host reopened a turn.
    // Retain the original anchor until bounded idle eviction, not 25m rollover.
    let entry = entries.get(key)
    if (entry && at - entry.lastCallAt >= RETAIN_IDLE_MS) {
      entries.delete(key)
      entry = undefined
    }
    if (!entry) {
      prune(at)
      entry = begin(key, at)
    } else {
      entry.lastCallAt = Math.max(entry.lastCallAt, at)
      entry.callCount += 1
    }

    const observedAgeMs = Math.floor(Math.max(0, at - entry.epochObservedAt))
    if (observedAgeMs >= PRIOR_BASELINE_MS) callsStartedAfterPriorBaseline += 1
    const shouldRemind = observedAgeMs >= HANDOFF_AFTER_MS && !entry.handoffReminderDelivered
    if (shouldRemind) {
      entry.handoffReminderDelivered = true
      parentEpochReminders += 1
    }
    return {
      state: observedAgeMs >= HANDOFF_AFTER_MS ? "handoff-recommended" : "active",
      epoch: entry.epoch,
      spanID: entry.spanID,
      observedAgeMs,
      observedBeyondPriorBaseline: observedAgeMs >= PRIOR_BASELINE_MS,
      shouldRemind,
      durableContinuationEstablished: entry.durableContinuationEstablished,
    }
  }

  /**
   * Call exactly once on successful leaf dispatch. Milestones are determined
   * from call START, never settlement time: a slow 10m call completing at 50m
   * must not masquerade as evidence of another invocation at 50m.
   * The spanID fence also rejects completions after eviction/replacement.
   */
  const markSuccessfulCall = (correlation: ParentCorrelation | undefined, observation: Observation) => {
    if (observation.state === "unattributed") return false
    const key = keyOf(correlation)
    const entry = key ? entries.get(key) : undefined
    if (!entry || entry.spanID !== observation.spanID) return false
    const startedAt = entry.epochObservedAt + observation.observedAgeMs
    entry.firstSuccessfulCallStartedAt = Math.min(entry.firstSuccessfulCallStartedAt ?? startedAt, startedAt)
    entry.lastSuccessfulCallStartedAt = Math.max(entry.lastSuccessfulCallStartedAt ?? startedAt, startedAt)
    longestSuccessfulCallStartSpanMs = Math.max(
      longestSuccessfulCallStartSpanMs,
      entry.lastSuccessfulCallStartedAt - entry.firstSuccessfulCallStartedAt,
    )
    maxSuccessfulCallStartAgeMs = Math.max(maxSuccessfulCallStartAgeMs, observation.observedAgeMs)
    if (observation.observedBeyondPriorBaseline) successfulCallsStartedAfterPriorBaseline += 1
    for (const [index, milestone] of OBSERVATION_MILESTONES.entries()) {
      const bit = 1 << index
      if (observation.observedAgeMs < milestone.ms || (entry.successfulMilestonesMask & bit) !== 0) continue
      entry.successfulMilestonesMask |= bit
      successfulCallStartMilestones[milestone.key] += 1
    }
    return true
  }

  // As with successful-call metrics, a delayed worker creation/continuation
  // must never mark a newer span after its original entry was evicted.
  const markDurableContinuation = (correlation: ParentCorrelation | undefined, observation: Observation) => {
    if (observation.state === "unattributed") return false
    const key = keyOf(correlation)
    const entry = key ? entries.get(key) : undefined
    if (!entry || entry.spanID !== observation.spanID) return false
    entry.durableContinuationEstablished = true
    return true
  }

  const hasDurableContinuation = (correlation: ParentCorrelation | undefined) => {
    const key = keyOf(correlation)
    return key ? entries.get(key)?.durableContinuationEstablished === true : false
  }

  const stats = (): Stats => ({
    parentEpochs,
    parentEpochReminders,
    conversationCorrelatedCalls,
    unattributedParentCalls,
    trackedParents: entries.size,
    callsStartedAfterPriorBaseline,
    successfulCallsStartedAfterPriorBaseline,
    maxSuccessfulCallStartAgeMs,
    longestSuccessfulCallStartSpanMs,
    successfulCallStartMilestones: { ...successfulCallStartMilestones },
  })

  return { observe, markSuccessfulCall, markDurableContinuation, hasDurableContinuation, stats }
}

export type Tracker = ReturnType<typeof makeTracker>

export * as OxpParentToolEpoch from "./parent-tool-epoch"
