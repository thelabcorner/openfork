import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { Provider } from "@opencode-ai/schema/provider"
import { Model } from "@opencode-ai/schema/model"
import type { WorkerAttemptIdentity } from "../../src/supervision/processor-tap"
import { applyHardInterrupt, preflightHardInterrupt, type HardInterruptWitness } from "../../src/supervision/hard-interrupt-admission"
import { INTERRUPT_RESERVED_DETAIL } from "@opencode-ai/core/supervision/repository"

const worker = SessionID.make("ses_hard_admission_worker")
const auditor = SessionID.make("ses_hard_admission_auditor")
const root = SessionMessage.ID.make("msg_hard_admission_worker_root")
const key: Supervision.PairKey = {
  workerSessionID: worker,
  supervisionID: Supervision.ID.make("csm_hard_admission"),
  epoch: 3,
}
const attempt: WorkerAttemptIdentity = {
  sessionID: worker,
  assistantMessageID: "msg_hard_worker_output",
  attemptID: "phys-hard-27",
  requestSentAt: 100,
  summary: false,
}
const decision: Supervision.Decision & { kind: "interrupt" } = {
  id: Supervision.DecisionID.make("csd_hard_admission"),
  kind: "interrupt",
  anchor: {
    ...key, workerRootMessageID: root, objectiveRevision: 4,
    executionGeneration: 7, attemptID: attempt.attemptID, sequence: 10,
  },
  confidence: "high", reason: "Verified material divergence in the observed prefix.",
  guidance: "Recheck the stated acceptance criterion before completion.",
  evidenceRefs: ["csm_ev_10"],
}
const pair: Supervision.Pair = {
  key,
  scope: { workerSessionID: worker, projectID: ProjectID.make("prj_hard_test"),
    workspaceID: null, directory: "/isolated/lab" },
  auditorSessionID: auditor, enabled: true, revision: 12, objectiveRevision: 4,
  policy: { tier: "enforced", allowCrossRoute: false,
    model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test-model") }) },
  createdAt: 100, updatedAt: 200,
}

const original: HardInterruptWitness = {
  pair,
  receipt: {
    decision, disposition: "issued", detail: null,
    createdAt: 1000, updatedAt: 1000,
  },
  auditorSessionID: auditor,
  workerRootMessageID: root,
  attempt,
  generation: 7, ownerID: "real-session-execution-owner",
  now: 1020,
  observedWindowThrough: 10, producedThrough: 10,
  completeEvidence: true, evidenceRefs: ["csm_ev_10"], gap: false,
  userState: "running",
  goalFocused: false, toolState: "clean",
  hardInterruptConsented: true,
  adapter: {
    physicalCancellationSupported: true, nativeToolsDisabled: true,
    signedOpaqueReplaySafe: true,
  },
}

const change = (edit: (input: HardInterruptWitness) => HardInterruptWitness) => edit(original)
const hostile = [
  ["guidance tier is not a hard-interrupt grant", (x: HardInterruptWitness): HardInterruptWitness =>
    ({ ...x, pair: { ...x.pair, policy: { ...x.pair.policy, tier: "guidance" } } })],
  ["hard-interrupt opt-in absent", (x: HardInterruptWitness) => ({ ...x, hardInterruptConsented: false })],
  ["provider cancellation unsupported", (x: HardInterruptWitness) => ({ ...x, adapter: { ...x.adapter, physicalCancellationSupported: false } })],
  ["native provider effects possible", (x: HardInterruptWitness) => ({ ...x, adapter: { ...x.adapter, nativeToolsDisabled: false } })],
  ["opaque signed history unsupported", (x: HardInterruptWitness) => ({ ...x, adapter: { ...x.adapter, signedOpaqueReplaySafe: false } })],
  ["missing physical execution owner", (x: HardInterruptWitness) => ({ ...x, ownerID: "" })],
  ["new worker generation", (x: HardInterruptWitness) => ({ ...x, generation: 8 })],
  ["other worker Session", (x: HardInterruptWitness) => ({ ...x, attempt: { ...x.attempt, sessionID: SessionID.make("ses_other_worker") } })],
  ["other physical attempt", (x: HardInterruptWitness) => ({ ...x, attempt: { ...x.attempt, attemptID: "new_attempt" } })],
  ["summary-only attempt", (x: HardInterruptWitness) => ({ ...x, attempt: { ...x.attempt, summary: true } })],
  ["wrong objective root", (x: HardInterruptWitness) => ({ ...x, workerRootMessageID: SessionMessage.ID.make("msg_other_root") })],
  ["new objective revision", (x: HardInterruptWitness) => ({ ...x, pair: { ...x.pair, objectiveRevision: 5 } })],
  ["new pair epoch", (x: HardInterruptWitness) => ({ ...x, pair: { ...x.pair, key: { ...x.pair.key, epoch: 4 } } })],
  ["disabled pair", (x: HardInterruptWitness) => ({ ...x, pair: { ...x.pair, enabled: false } })],
  ["auditor child mismatch", (x: HardInterruptWitness) => ({ ...x, auditorSessionID: SessionID.make("ses_other_auditor") })],
  ["no durable decision", (x: HardInterruptWitness) => ({ ...x, receipt: null })],
  ["already reserved", (x: HardInterruptWitness) => ({ ...x, receipt: { ...decisionReceipt(), disposition: "admitted" } })],
  ["differently stored decision", (x: HardInterruptWitness) => ({
    ...x, receipt: { ...decisionReceipt(), decision: { ...decision, id: Supervision.DecisionID.make("csd_other") } },
  })],
  ["partial evidence", (x: HardInterruptWitness) => ({ ...x, completeEvidence: false })],
  ["buffer gap", (x: HardInterruptWitness) => ({ ...x, gap: true })],
  ["stale observation", (x: HardInterruptWitness) => ({ ...x, producedThrough: 11 })],
  ["foreign evidence reference", (x: HardInterruptWitness) => ({ ...x, evidenceRefs: ["csm_ev_other"] })],
  ["Goal focused", (x: HardInterruptWitness) => ({ ...x, goalFocused: true })],
  ["user Stop", (x: HardInterruptWitness) => ({ ...x, userState: "stop_requested" as const })],
  ["user paused", (x: HardInterruptWitness) => ({ ...x, userState: "paused" as const })],
  ["effect running", (x: HardInterruptWitness) => ({ ...x, toolState: "active" as const })],
  ["unknown effect", (x: HardInterruptWitness) => ({ ...x, toolState: "unknown" as const })],
  ["future timestamp", (x: HardInterruptWitness) => ({ ...x, now: 999 })],
  ["expired observation", (x: HardInterruptWitness) => ({ ...x, now: 10_000 })],
] satisfies readonly (readonly [string, (x: HardInterruptWitness) => HardInterruptWitness])[]
function decisionReceipt(): Supervision.Receipt { return original.receipt! }

describe("CSM T09 host-only high-impact interrupt admission", () => {
  test("the happy-path witness is internally consistent but grants nothing to a model alone", () => {
    expect(preflightHardInterrupt(decision, original)).toEqual({ ok: true })
    expect(preflightHardInterrupt({ ...decision, confidence: "medium" }, original))
      .toEqual({ ok: false, reason: "invalid_decision" })
  })

  for (const [label, mutate] of hostile) {
    test("fail-closed: " + label, () => {
      const current = change(mutate)
      const preflight = preflightHardInterrupt(decision, current)
      expect(preflight.ok).toBe(false)
    })
  }

  test("durable reservation is one-shot, and a validated host signal is not claimed applied until teardown", async () => {
    let reserved = false
    let signals = 0
    let settles = 0
    const admit = () => applyHardInterrupt({
      decision,
      readCurrent: () => Effect.sync(() => ({
        ...original, receipt: reserved
          ? { ...decisionReceipt(), detail: INTERRUPT_RESERVED_DETAIL }
          : original.receipt,
      })),
      reserve: () => Effect.sync(() => {
        if (reserved) return false
        reserved = true
        return true
      }),
      signalExactAttempt: (identity) => Effect.sync(() => {
        expect(identity).toEqual(attempt)
        signals++
        return "requested" as const
      }),
      recordSignalReceipt: () => Effect.sync(() => { settles++; return true }),
    })
    const results = await Effect.runPromise(Effect.all([admit(), admit()], { concurrency: "unbounded" }))
    expect(results.filter(x => x.kind === "signaled")).toHaveLength(1)
    expect(results.filter(x => x.kind !== "signaled")).toHaveLength(1)
    expect(signals).toBe(1)
    expect(settles).toBe(1)
  })

  test("a changed objective AFTER durable reservation but BEFORE stop forbids the signal", async () => {
    let reads = 0
    let signals = 0
    let settled = 0
    const result = await Effect.runPromise(applyHardInterrupt({
      decision,
      readCurrent: () => Effect.sync(() => (++reads === 1
        ? original : { ...original, pair: { ...pair, objectiveRevision: 5 },
          receipt: { ...decisionReceipt(), detail: INTERRUPT_RESERVED_DETAIL } })),
      reserve: () => Effect.succeed(true),
      signalExactAttempt: () => Effect.sync(() => { signals++; return "requested" as const }),
      recordSignalReceipt: () => Effect.sync(() => { settled++; return true }),
    }))
    expect(result.kind).toBe("superseded")
    expect(signals).toBe(0)
    expect(settled).toBe(0)
  })

  test("host signal failure/unknown outcome never retries or fabricates successful cancellation", async () => {
    let signals = 0
    let reads = 0
    const result = await Effect.runPromise(applyHardInterrupt({
      decision,
      readCurrent: () => Effect.sync(() => ++reads === 1 ? original
        : { ...original, receipt: { ...decisionReceipt(), detail: INTERRUPT_RESERVED_DETAIL } }),
      reserve: () => Effect.succeed(true),
      signalExactAttempt: () => Effect.sync(() => {
        signals++
        throw Error("transport status unknown")
      }),
      recordSignalReceipt: () => Effect.succeed(true),
    }))
    expect(result.kind).toBe("unknown")
    expect(signals).toBe(1)
  })

  test("a live owner that becomes unsafe at signal time cannot be stopped by stale preflight", async () => {
    let signals = 0
    let reads = 0
    const result = await Effect.runPromise(applyHardInterrupt({
      decision,
      readCurrent: () => Effect.sync(() => ++reads === 1 ? original
        : { ...original, receipt: { ...decisionReceipt(), detail: INTERRUPT_RESERVED_DETAIL } }),
      reserve: () => Effect.succeed(true),
      signalExactAttempt: () => Effect.sync(() => {
        signals++
        return "unsafe" as const
      }),
      recordSignalReceipt: () => Effect.succeed(true),
    }))
    expect(result.kind).toBe("unsafe")
    expect(signals).toBe(1)
  })
})
