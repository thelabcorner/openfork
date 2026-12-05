import { createLatencyHistogram, type LatencySnapshot } from "./latency-histogram"

/**
 * Bounded, scalar-only admission telemetry for mandatory OXP attribution.
 *
 * The server's activityBegin histogram covers the full caller-visible begin;
 * these phase histograms explain where that time went without retaining tool
 * arguments, paths, prompts, Session/message identities, SQL text or payloads.
 *
 * Phase ownership:
 * - prepare: bounded request shaping, config lookup and correlation hashing
 * - activityTransaction: the isolated activity lane's BEGIN IMMEDIATE and
 *   atomic invocation/counter writes (mandatory admission deadline)
 * - links: separate atomic lineage pages only when initial links were not
 *   admitted in the begin transaction
 * - historyAdmission: the durable EventV2 history projection required before
 *   dispatch today. It runs on the foreground EventV2 writer, not the
 *   activity lane, and is intentionally measured separately.
 * - beginTotal: the exact span the OXP server observes as activityBegin.
 *
 * No field is per-invocation, per-Session or per-tool. Fixed phases and fixed
 * counters keep cardinality and bytes bounded for the process lifetime.
 */
export type Phase =
  | "prepare"
  | "activityTransaction"
  | "links"
  | "historyAdmission"
  | "beginTotal"
  | "settleTotal"

export type Counter =
  | "beginCalls"
  | "beginSuccess"
  | "beginFailure"
  | "admissionFailure"
  | "linkFailure"
  | "historyFailure"
  | "settleCalls"
  | "settleFailure"
  | "deadlineExceeded"
  | "lateSuccess"

const PHASES: readonly Phase[] = [
  "prepare",
  "activityTransaction",
  "links",
  "historyAdmission",
  "beginTotal",
  "settleTotal",
]

const COUNTERS: readonly Counter[] = [
  "beginCalls",
  "beginSuccess",
  "beginFailure",
  "admissionFailure",
  "linkFailure",
  "historyFailure",
  "settleCalls",
  "settleFailure",
  "deadlineExceeded",
  "lateSuccess",
]

const FAILURE_COUNTER: Partial<Record<Phase, Counter>> = {
  activityTransaction: "admissionFailure",
  links: "linkFailure",
  historyAdmission: "historyFailure",
}

const histograms = new Map<Phase, ReturnType<typeof createLatencyHistogram>>(
  PHASES.map((phase) => [phase, createLatencyHistogram()]),
)
const counters = Object.fromEntries(COUNTERS.map((counter) => [counter, 0])) as Record<Counter, number>

/** Mandatory invocation admission and optional attribution have distinct budgets. */
export const ADMISSION_DEADLINE_MS = 5_000
export const OPTIONAL_WRITE_DEADLINE_MS = 650

function finiteNonNegative(value: number) {
  return Number.isFinite(value) && value >= 0
}

export function observe(phase: Phase, elapsedMs: number) {
  if (!finiteNonNegative(elapsedMs)) return
  histograms.get(phase)?.observe(elapsedMs)
}

export function increment(counter: Counter, amount = 1) {
  if (!Number.isSafeInteger(amount) || amount < 1) return
  counters[counter] += amount
}

export function noteFailure(phase: Phase) {
  const counter = FAILURE_COUNTER[phase]
  if (counter) increment(counter)
}

export interface Snapshot {
  readonly deadlines: {
    readonly admissionDeadlineMs: number
    readonly optionalWriteDeadlineMs: number
    readonly lateSuccess: number
    readonly deadlineExceeded: number
  }
  readonly counters: Readonly<Record<Counter, number>>
  readonly phases: Readonly<Record<Phase, LatencySnapshot>>
}

export function snapshot(): Snapshot {
  const phases = Object.fromEntries(
    PHASES.map((phase) => [phase, histograms.get(phase)!.snapshot()]),
  ) as Record<Phase, LatencySnapshot>
  return Object.freeze({
    deadlines: Object.freeze({
      admissionDeadlineMs: ADMISSION_DEADLINE_MS,
      optionalWriteDeadlineMs: OPTIONAL_WRITE_DEADLINE_MS,
      lateSuccess: counters.lateSuccess,
      deadlineExceeded: counters.deadlineExceeded,
    }),
    counters: Object.freeze({ ...counters }),
    phases: Object.freeze(phases),
  })
}

/** Reset only for explicit diagnostics/benchmark windows. */
export function reset() {
  for (const phase of PHASES) histograms.set(phase, createLatencyHistogram())
  for (const counter of COUNTERS) counters[counter] = 0
}

export * as OxpAdmissionDiagnostics from "./admission-diagnostics"
