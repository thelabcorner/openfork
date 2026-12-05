import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { Supervision } from "@opencode-ai/schema/supervision"
import * as Repository from "../../src/supervision/repository"
import * as Intervention from "../../src/supervision/intervention"
import { SupervisionPairTable } from "../../src/supervision/sql"
import { RuntimeOwnerTable } from "../../src/runtime-owner.sql"
import { SessionExecutionOwnerTable } from "../../src/session/execution-owner.sql"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, Repository.node, Intervention.node])))
const project = ProjectID.make("csm-project")
const workspace = WorkspaceID.make("wrk_csm")
const otherWorkspace = WorkspaceID.make("wrk_other")
const worker = SessionID.make("ses_csm_worker")
const auditor = SessionID.make("ses_csm_auditor")
const foreign = SessionID.make("ses_csm_foreign")
const directory = "/csm/fixture"
const scope: Supervision.Scope = { workerSessionID: worker, projectID: project, workspaceID: workspace, directory }
const wrongScope = { ...scope, workspaceID: otherWorkspace }
const policy: Supervision.Policy = {
  tier: "guidance", model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: false,
}
const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({ id: project, worktree: AbsolutePath.make(directory), sandboxes: [] }).run()
  yield* db.insert(WorkspaceTable).values([
    { id: workspace, type: "local", name: "csm", project_id: project, time_used: 1 },
    { id: otherWorkspace, type: "local", name: "other", project_id: project, time_used: 1 },
  ]).run()
  const base = { project_id: project, directory, version: "test", title: "fixture", slug: "fixture" }
  yield* db.insert(SessionTable).values([
    { ...base, id: worker, workspace_id: workspace, agent: "build" },
    { ...base, id: auditor, workspace_id: workspace, parent_id: worker, metadata: {
      specialAgent: "supervision_auditor", specialAgentOwnerKind: "session", specialAgentOwnerID: worker,
    } },
    { ...base, id: foreign, workspace_id: otherWorkspace, parent_id: worker },
  ]).run()
})
const request = { scope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } }
const fence = (pair: Supervision.Pair) => ({ scope, key: pair.key, expectedRevision: pair.revision })
const execution = { ownerID: "runtime-owner:csm-interrupt-test", generation: 1 }
const setupInterruptOwner = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(RuntimeOwnerTable).values({
    id: execution.ownerID, pid: 111, started_at: 1, heartbeat_at: 1, control_epoch: 0,
  }).run()
  yield* db.insert(SessionExecutionOwnerTable).values({
    session_id: worker, generation: execution.generation, owner_id: execution.ownerID,
    acquired_at: 1, interrupt_generation: null, recovery_owner_id: null,
  }).run()
})
const decision = (pair: Supervision.Pair): Supervision.Decision => ({
  id: Supervision.DecisionID.create(), kind: "steer", confidence: "medium",
  reason: "Known evidence", evidenceRefs: ["ev1"], guidance: "Use the established result.",
  anchor: { ...pair.key, objectiveRevision: pair.objectiveRevision, workerRootMessageID: SessionMessage.ID.make("msg_root"),
    executionGeneration: 1, attemptID: "attempt", sequence: 3 },
})

describe("durable CSM pair and decision owner", () => {
  it.effect("defaults absent; concurrent idempotent enable reserves one stable identity without claiming a live auditor", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    expect(yield* repo.current(scope)).toBeUndefined()
    const [a, b] = yield* Effect.all([repo.enable(request), repo.enable(request)], { concurrency: 2 })
    expect(a).toEqual(b)
    expect(a.auditorSessionID).toBeNull()
    expect(a.enabled).toBe(true)
    expect(a.key.epoch).toBe(1)
    expect(yield* repo.current(scope)).toEqual(a)
    const changedModel = Model.Ref.make({ id: Model.ID.make("different-model"), providerID: Provider.ID.make("test") })
    const different = yield* repo.enable({ ...request, policy: { ...policy, model: changedModel } }).pipe(Effect.flip)
    expect(different.code).toBe("conflict")
  }))
  it.effect("rejects enforced mode before a host execution gate is implemented", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const rejected = yield* repo.enable({ ...request, policy: { ...policy, tier: "enforced" } }).pipe(Effect.flip)
    expect(rejected.code).toBe("unsupported_target")
    expect(yield* repo.current(scope)).toBeUndefined()
  }))
  it.effect("intervention delivery failure does not fabricate an admitted receipt or retry the callback", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const intervention = yield* Intervention.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    let calls = 0
    const admit = () => Effect.sync(() => { calls++ }).pipe(
      Effect.andThen(Effect.fail(new Error("injected admission failure"))),
    )
    const first = yield* intervention.apply({ scope, decision: d, admit }).pipe(Effect.flip)
    expect(first.code).toBe("storage_unknown")
    const stored = yield* repo.receipt(scope, d.id)
    expect(stored?.disposition).toBe("unknown")
    const replay = yield* intervention.apply({ scope, decision: d, admit }).pipe(Effect.flip)
    expect(replay.code).toBe("conflict")
    expect(calls).toBe(1)
  }))
  it.effect("intervention receipt advances to admitted only after the callback succeeds", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const intervention = yield* Intervention.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    let dispositionDuringAdmission = ""
    const result = yield* intervention.apply({
      scope, decision: d,
      admit: () => Effect.gen(function* () {
        dispositionDuringAdmission = (yield* repo.receipt(scope, d.id))?.detail ?? "absent"
        return { sessionID: worker }
      }),
    })
    expect(dispositionDuringAdmission).toBe(Repository.ADMISSION_RESERVED_DETAIL)
    expect(result.receipt.disposition).toBe("admitted")
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("admitted")
  }))
  it.effect("concurrent intervention retries reserve only one host admission callback", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const intervention = yield* Intervention.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    let calls = 0
    const admit = () => Effect.sync(() => {
      calls++
      return { sessionID: worker }
    })
    const outcomes = yield* Effect.all([
      Effect.exit(intervention.apply({ scope, decision: d, admit })),
      Effect.exit(intervention.apply({ scope, decision: d, admit })),
    ], { concurrency: 2 })
    expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1)
    expect(outcomes.filter(Exit.isFailure)).toHaveLength(1)
    expect(calls).toBe(1)
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("admitted")
  }))
  it.effect("disabling a pair during host delivery retains an unknown outcome rather than false supersession", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const intervention = yield* Intervention.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    const started = yield* Deferred.make<void>()
    const unblock = yield* Deferred.make<void>()
    const running = yield* intervention.apply({
      scope, decision: d,
      admit: () => Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(unblock)
        return { sessionID: worker }
      }),
    }).pipe(Effect.exit, Effect.forkChild)
    yield* Deferred.await(started)
    expect((yield* repo.receipt(scope, d.id))?.detail).toBe(Repository.ADMISSION_RESERVED_DETAIL)
    yield* repo.disable(fence(pair))
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("unknown")
    yield* Deferred.succeed(unblock, undefined)
    const outcome = yield* Fiber.join(running)
    expect(Exit.isFailure(outcome)).toBe(true)
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("unknown")
  }))
  it.effect("binds only the exact host child and reuses identity across disable/re-enable, rejecting old generation", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const a = yield* repo.enable(request)
    expect((yield* repo.bindAuditor({ ...fence(a), auditorSessionID: foreign }).pipe(Effect.flip)).code).toBe("scope_mismatch")
    const bound = yield* repo.bindAuditor({ ...fence(a), auditorSessionID: auditor })
    expect(bound.auditorSessionID).toBe(auditor)
    expect(yield* repo.bindAuditor({ ...fence(a), auditorSessionID: auditor })).toEqual(bound)
    const disabled = yield* repo.disable(fence(bound))
    expect(disabled.enabled).toBe(false)
    expect(disabled.key.epoch).toBeGreaterThan(bound.key.epoch)
    expect(yield* repo.disable(fence(bound))).toEqual(disabled)
    const enabled = yield* repo.enable({ ...request, expectedRevision: disabled.revision })
    expect(enabled.key.supervisionID).toBe(a.key.supervisionID)
    expect(enabled.auditorSessionID).toBe(auditor)
    expect(enabled.key.epoch).toBeGreaterThan(disabled.key.epoch)
    expect((yield* repo.disable(fence(bound)).pipe(Effect.flip)).code).toBe("stale")
  }))
  it.effect("strict scope fence denies reads and writes from another workspace or child", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    yield* repo.recordDecision(scope, d)
    expect((yield* repo.current(wrongScope).pipe(Effect.flip)).code).toBe("scope_mismatch")
    expect((yield* repo.receipt(wrongScope, d.id).pipe(Effect.flip)).code).toBe("scope_mismatch")
    expect((yield* repo.history(wrongScope, 10).pipe(Effect.flip)).code).toBe("scope_mismatch")
    expect((yield* repo.enable({ ...request, scope: { ...scope, workerSessionID: auditor } }).pipe(Effect.flip)).code).toBe("unsupported_target")
  }))
  it.effect("durable decisions are idempotent, mismatched content conflicts, unknown is never implicitly applied", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    const [a, b] = yield* Effect.all([repo.recordDecision(scope, d), repo.recordDecision(scope, d)], { concurrency: 2 })
    expect(a).toEqual(b)
    expect(a.disposition).toBe("issued")
    expect((yield* repo.recordDecision(scope, { ...d, reason: "changed" }).pipe(Effect.flip)).code).toBe("conflict")
    const input = { scope, id: d.id, key: pair.key, expected: "issued", next: "admitted" } as const
    yield* repo.reserveAdmission({ scope, id: d.id, key: pair.key })
    const admitted = yield* repo.transition(input)
    expect(admitted.disposition).toBe("admitted")
    expect(yield* repo.transition(input)).toEqual(admitted)
    const unknown = yield* repo.transition({ ...input, expected: "admitted", next: "unknown", detail: "lost acknowledgment" })
    expect(unknown.disposition).toBe("unknown")
    expect((yield* repo.transition({ ...input, expected: "unknown", next: "applied" }).pipe(Effect.flip)).code).toBe("invalid_transition")
    expect(yield* repo.receipt(scope, d.id)).toEqual(unknown)
    const page = yield* repo.history(scope, 1)
    expect(page).toEqual([unknown])
    expect(yield* repo.history(scope, 1, { createdAt: unknown.createdAt, id: d.id })).toEqual([])
  }))
  it.effect("objective amendment supersedes pending decisions and stale epochs cannot admit work", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    yield* repo.recordDecision(scope, d)
    const amended = yield* repo.amendObjective(fence(pair))
    expect(amended.objectiveRevision).toBe(pair.objectiveRevision + 1)
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("superseded")
    expect((yield* repo.recordDecision(scope, decision(pair)).pipe(Effect.flip)).code).toBe("stale")
    expect((yield* repo.transition({ scope, id: d.id, key: pair.key, expected: "issued", next: "admitted" }).pipe(Effect.flip)).code).toBe("stale")
    const current = decision(amended)
    const admitted = decision(amended)
    yield* repo.recordDecision(scope, current)
    yield* repo.recordDecision(scope, admitted)
    yield* repo.reserveAdmission({ scope, id: admitted.id, key: amended.key })
    yield* repo.transition({ scope, id: admitted.id, key: amended.key, expected: "issued", next: "admitted" })
    const disabled = yield* repo.disable(fence(amended))
    expect((yield* repo.receipt(scope, current.id))?.disposition).toBe("superseded")
    // Admission may have crossed the host effect boundary before its durable
    // result was recorded. Disable must not claim definite non-application.
    expect((yield* repo.receipt(scope, admitted.id))?.disposition).toBe("unknown")
    expect((yield* repo.recordDecision(scope, decision(disabled)).pipe(Effect.flip)).code).toBe("disabled")
  }))
  it.effect("rejects malformed host decisions, wrong target and enforcement in guidance-only tier", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    expect((yield* repo.recordDecision(scope, { ...d, anchor: { ...d.anchor, workerSessionID: foreign } }).pipe(Effect.flip)).code).toBe("stale")
    expect((yield* repo.recordDecision(scope, { ...d, arbitraryAuthority: true }).pipe(Effect.flip)).code).toBe("invalid_decision")
    expect((yield* repo.recordDecision(scope, { ...d, kind: "interrupt", confidence: "high" }).pipe(Effect.flip)).code).toBe("invalid_decision")
    expect(yield* repo.history(scope, 10)).toEqual([])
  }))
  it.effect("rejects remote workspaces and preserves objective revision across unchanged-policy re-enable", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const { db } = yield* Database.Service
    const remoteWorkspace = WorkspaceID.make("wrk_csm_remote")
    yield* db.insert(WorkspaceTable).values([
      { id: remoteWorkspace, type: "remote", name: "remote", project_id: project, time_used: 1 },
    ]).run()
    const remoteWorker = SessionID.make("ses_csm_remote_worker")
    yield* db.insert(SessionTable).values([
      { project_id: project, directory, version: "test", title: "remote", slug: "remote", id: remoteWorker, workspace_id: remoteWorkspace, agent: "build" },
    ]).run()
    const remoteScope = { ...scope, workerSessionID: remoteWorker, workspaceID: remoteWorkspace }
    expect((yield* repo.enable({ scope: remoteScope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } }).pipe(Effect.flip)).code).toBe("unsupported_target")

    const enabled = yield* repo.enable(request)
    const disabled = yield* repo.disable(fence(enabled))
    const reenabled = yield* repo.enable({ ...request, expectedRevision: disabled.revision })
    expect(reenabled.key.epoch).toBeGreaterThan(disabled.key.epoch)
    expect(reenabled.objectiveRevision).toBe(disabled.objectiveRevision)
  }))
  it.effect("exposes supervision through the canonical schema root", () => Effect.gen(function* () {
    const root = yield* Effect.promise(() => import("@opencode-ai/schema"))
    expect(typeof root.Supervision).toBe("object")
    expect(root.Supervision.Coverage).toBeDefined()
  }))
  it.effect("projects durable status without claiming live ownership", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    expect(yield* repo.status(scope)).toBeUndefined()
    const pair = yield* repo.enable(request)
    const status = yield* repo.status(scope)
    expect(status?.phase).toBe("starting")
    expect(status?.capabilities.observe).toBe(true)
    expect(status?.capabilities.softSteer).toBe(true)
    expect(status?.latestDisposition).toBeNull()
    const bound = yield* repo.bindAuditor({ ...fence(pair), auditorSessionID: auditor })
    // Binding a durable auditor transcript is not evidence of a live reviewer.
    // Only a process-local runtime with a real attached provider attempt can
    // promote this into observing/reviewing; restart must not fabricate liveness.
    expect((yield* repo.status(scope))?.phase).toBe("unknown")
    const disabled = yield* repo.disable(fence(bound))
    expect((yield* repo.status(scope))?.phase).toBe("disabled")
    expect(disabled.enabled).toBe(false)
  }))
  it.effect("reconciles duplicate transitions and stale epochs without duplicating durable state", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    yield* repo.recordDecision(scope, d)
    const transition = { scope, id: d.id, key: pair.key, expected: "issued", next: "admitted" } as const
    yield* repo.reserveAdmission({ scope, id: d.id, key: pair.key })
    const first = yield* repo.transition(transition)
    expect(first.disposition).toBe("admitted")
    expect(yield* repo.transition(transition)).toEqual(first)
    expect(first.createdAt).toBe((yield* repo.receipt(scope, d.id))?.createdAt ?? -1)
  }))
  it.effect("restart leaves durable receipts inspectable and stale epochs inert", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const current = decision(pair)
    const admitted = decision(pair)
    yield* repo.recordDecision(scope, current)
    yield* repo.recordDecision(scope, admitted)
    yield* repo.reserveAdmission({ scope, id: admitted.id, key: pair.key })
    yield* repo.transition({ scope, id: admitted.id, key: pair.key, expected: "issued", next: "admitted" })
    const amended = yield* repo.amendObjective(fence(pair))
    expect((yield* repo.receipt(scope, current.id))?.disposition).toBe("superseded")
    expect((yield* repo.receipt(scope, admitted.id))?.disposition).toBe("unknown")
    expect((yield* repo.transition({ scope, id: admitted.id, key: pair.key, expected: "admitted", next: "applied" }).pipe(Effect.flip)).code).toBe("stale")
    expect(["superseded", "unknown"]).toContain((yield* repo.status(scope))?.latestDisposition ?? "none")
    expect(amended.objectiveRevision).toBe(pair.objectiveRevision + 1)
  }))
  it.effect("requires explicit experimental and cross-route consent before enabling", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const { db } = yield* Database.Service
    const consentWorkspace = WorkspaceID.make("wrk_csm_consent")
    yield* db.insert(WorkspaceTable).values([
      { id: consentWorkspace, type: "local", name: "consent", project_id: project, time_used: 1 },
    ]).run()
    const consentWorker = SessionID.make("ses_csm_consent_worker")
    const consentDirectory = "/csm/consent"
    yield* db.insert(SessionTable).values([
      { project_id: project, directory: consentDirectory, version: "test", title: "consent", slug: "consent", id: consentWorker, workspace_id: consentWorkspace, agent: "build" },
    ]).run()
    const consentScope = { workerSessionID: consentWorker, projectID: project, workspaceID: consentWorkspace, directory: consentDirectory }
    const enable = (consent?: { readonly experimentalOptIn: boolean; readonly dataSharing: boolean }, crossRoute = false) =>
      repo.enable({ scope: consentScope, policy: crossRoute ? { ...policy, allowCrossRoute: true } : policy, expectedRevision: 0, ...(consent ? { consent } : {}) })
    expect((yield* enable().pipe(Effect.flip)).code).toBe("feature_disabled")
    expect((yield* enable({ experimentalOptIn: false, dataSharing: true }).pipe(Effect.flip)).code).toBe("feature_disabled")
    expect((yield* enable({ experimentalOptIn: true, dataSharing: false }, true).pipe(Effect.flip)).code).toBe("consent_required")
    const sameRoute = yield* enable({ experimentalOptIn: true, dataSharing: false })
    expect(sameRoute.enabled).toBe(true)
  }))
  it.effect("cannot reserve a high-impact stop in any normally admitted guidance pair", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const high = { ...decision(pair), kind: "interrupt" as const, confidence: "high" as const }
    expect((yield* repo.recordDecision(scope, high).pipe(Effect.flip)).code).toBe("invalid_decision")
    const refused = yield* repo.reserveInterrupt({ scope, id: high.id, key: pair.key, execution }).pipe(Effect.flip)
    expect(refused.code).toBe("unsupported_target")
    expect((yield* repo.status(scope))?.capabilities.hardSteer).toBe(false)
  }))

  it.effect("a controlled synthetic enforced row allows exactly one durable host interrupt reservation", () => Effect.gen(function* () {
    yield* setup
    yield* setupInterruptOwner
    const repo = yield* Repository.Service
    const { db } = yield* Database.Service
    const pair = yield* repo.enable(request)
    // This is an intentionally injected LAB ROW. Core enable() must still
    // reject real enforced policy until the T10 authoritative leaf gate exists.
    yield* db.update(SupervisionPairTable).set({ policy: { ...policy, tier: "enforced" } })
      .where(eq(SupervisionPairTable.worker_session_id, worker)).run()
    const high = { ...decision(pair), kind: "interrupt" as const, confidence: "high" as const }
    yield* repo.recordDecision(scope, high)
    // A model verdict does NOT prove a signal was delivered, even for this
    // synthetic policy. issued->admitted needs the correct reserved right.
    const unreserved = yield* repo.transition({
      scope, id: high.id, key: pair.key, expected: "issued", next: "admitted",
    }).pipe(Effect.flip)
    expect(unreserved.code).toBe("invalid_transition")
    const first = yield* repo.reserveInterrupt({ scope, id: high.id, key: pair.key, execution })
    expect(first.disposition).toBe("issued")
    expect(first.detail).toBe(Repository.INTERRUPT_RESERVED_DETAIL)
    // A reserved intent may have physically signaled but lost its receipt.
    // The forensic row must remain exact, while the public status refuses to
    // advertise merely 'pending' after a process crash.
    const uncertain = yield* repo.status(scope)
    expect(uncertain?.latestDisposition).toBe("unknown")
    expect(uncertain?.blocked).toBe("interrupt_signal_outcome_unconfirmed")
    expect((yield* repo.receipt(scope, high.id))?.disposition).toBe("issued")
    const replay = yield* repo.reserveInterrupt({ scope, id: high.id, key: pair.key, execution }).pipe(Effect.flip)
    expect(replay.code).toBe("conflict")
    const cannotSoft = yield* repo.reserveAdmission({ scope, id: high.id, key: pair.key }).pipe(Effect.flip)
    expect(cannotSoft.code).toBe("conflict")
    const accepted = yield* repo.transition({
      scope, id: high.id, key: pair.key, expected: "issued", next: "admitted",
      execution,
      detail: "host stop signal accepted; provider disposal not yet observed",
    })
    expect(accepted.disposition).toBe("admitted")
    expect(yield* repo.receipt(scope, high.id)).toEqual(accepted)
    expect((yield* repo.status(scope))?.latestDisposition).toBe("admitted")
    expect((yield* repo.status(scope))?.blocked).toBeNull()
  }))

  it.effect("a reserved interrupt becomes unknown upon human disable, not safely replayable", () => Effect.gen(function* () {
    yield* setup
    yield* setupInterruptOwner
    const repo = yield* Repository.Service
    const { db } = yield* Database.Service
    const pair = yield* repo.enable(request)
    yield* db.update(SupervisionPairTable).set({ policy: { ...policy, tier: "enforced" } })
      .where(eq(SupervisionPairTable.worker_session_id, worker)).run()
    const high = { ...decision(pair), kind: "interrupt" as const, confidence: "high" as const }
    yield* repo.recordDecision(scope, high)
    yield* repo.reserveInterrupt({ scope, id: high.id, key: pair.key, execution })
    yield* repo.disable(fence(pair))
    expect((yield* repo.receipt(scope, high.id))?.disposition).toBe("unknown")
    expect((yield* repo.reserveInterrupt({ scope, id: high.id, key: pair.key, execution }).pipe(Effect.flip)).code).toBe("disabled")
    // The explicit disable advanced the epoch; a late transition is stale,
    // not an admitted cancellation and not a recoverable retry.
    expect((yield* repo.transition({
      scope, id: high.id, key: pair.key, expected: "issued", next: "admitted",
    }).pipe(Effect.flip)).code).toBe("stale")
  }))

  it.effect("exact generation and operator Stop are checked in the same SQLite reservation transaction", () => Effect.gen(function* () {
    yield* setup
    yield* setupInterruptOwner
    const repo = yield* Repository.Service
    const { db } = yield* Database.Service
    const pair = yield* repo.enable(request)
    yield* db.update(SupervisionPairTable).set({ policy: { ...policy, tier: "enforced" } })
      .where(eq(SupervisionPairTable.worker_session_id, worker)).run()
    const d = { ...decision(pair), kind: "interrupt" as const, confidence: "high" as const }
    yield* repo.recordDecision(scope, d)
    const base = { scope, id: d.id, key: pair.key, execution }
    yield* db.update(SessionExecutionOwnerTable).set({ generation: 2 })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    const stale = yield* repo.reserveInterrupt(base).pipe(Effect.flip)
    expect(stale.code).toBe("stale")
    expect((yield* repo.receipt(scope, d.id))?.detail).toBeNull()

    yield* db.update(SessionExecutionOwnerTable).set({ generation: 1, interrupt_generation: 1 })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    const stopped = yield* repo.reserveInterrupt(base).pipe(Effect.flip)
    expect(stopped.code).toBe("stale")
    expect((yield* repo.receipt(scope, d.id))?.detail).toBeNull()

    yield* db.update(SessionExecutionOwnerTable).set({ interrupt_generation: null, recovery_owner_id: execution.ownerID })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    const recovery = yield* repo.reserveInterrupt(base).pipe(Effect.flip)
    expect(recovery.code).toBe("stale")

    yield* db.update(SessionExecutionOwnerTable).set({ recovery_owner_id: null })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    yield* repo.reserveInterrupt(base)
    yield* db.update(SessionExecutionOwnerTable).set({ generation: 2 })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    const late = yield* repo.transition({
      scope, id: d.id, key: pair.key, execution,
      expected: "issued", next: "admitted", detail: "host stop accepted",
    }).pipe(Effect.flip)
    expect(late.code).toBe("stale")
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("issued")
    expect((yield* repo.receipt(scope, d.id))?.detail).toBe(Repository.INTERRUPT_RESERVED_DETAIL)
  }))

  it.effect("maps SQLite contention to storage failure rather than authorization", () => Effect.gen(function* () {
    expect(Repository.mapRepositoryError({ code: "SQLITE_BUSY" })).toMatchObject({ code: "storage_unavailable" })
    expect(Repository.mapRepositoryError({ errno: 5 })).toMatchObject({ code: "storage_unavailable" })
  }))
})