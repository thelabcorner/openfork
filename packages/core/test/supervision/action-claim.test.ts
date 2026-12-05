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
const actionOf = (pair: Supervision.Pair): Supervision.ActionKey => ({
  ...pair.key, objectiveRevision: pair.objectiveRevision,
  workerRootMessageID: SessionMessage.ID.make("msg_original_root"),
  executionGeneration: execution.generation,
  attemptID: "physical-attempt-1", sequence: 3,
  callID: "real-call-1", leaf: "write", argsDigest: "a".repeat(64),
  proposalNonce: "host-minted-1",
})
const grantOf = (pair: Supervision.Pair, action: Supervision.ActionKey = actionOf(pair)): Supervision.Decision & { kind: "approve_action"; action: Supervision.ActionKey } => ({
  kind: "approve_action", id: Supervision.DecisionID.create(),
  anchor: {
    workerSessionID: action.workerSessionID, supervisionID: action.supervisionID,
    epoch: action.epoch, objectiveRevision: action.objectiveRevision,
    workerRootMessageID: action.workerRootMessageID,
    executionGeneration: action.executionGeneration,
    attemptID: action.attemptID, sequence: action.sequence,
  },
  action, expiresAt: Date.now() + 60_000,
  reason: "Exact proposed harmless host action", confidence: "high",
  evidenceRefs: ["csm_ev_3"],
})
const enforcedFixture = Effect.gen(function* () {
  yield* setup
  yield* setupInterruptOwner
  const repo = yield* Repository.Service
  const { db } = yield* Database.Service
  const pair = yield* repo.enable(request)
  yield* repo.bindAuditor({ scope, key: pair.key, expectedRevision: pair.revision, auditorSessionID: auditor })
  yield* db.update(SupervisionPairTable).set({ policy: { ...policy, tier: "enforced" } })
    .where(eq(SupervisionPairTable.worker_session_id, worker)).run()
  const active = yield* repo.current(scope)
  if (!active) return yield* Effect.die("fixture lost pair")
  return { repo, db, pair: active }
})

describe("CSM T10 authoritative call-scoped durable action admission", () => {
  it.effect("a normal guidance pair never records or reserves a model action approval", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const approval = grantOf(pair)
    expect((yield* repo.recordDecision(scope, approval).pipe(Effect.flip)).code).toBe("invalid_decision")
    expect((yield* repo.reserveAction({
      scope, key: pair.key, id: approval.id, action: approval.action, execution,
    }).pipe(Effect.flip)).code).toBe("unsupported_target")
    expect((yield* repo.status(scope))?.capabilities.enforce).toBe(false)
  }))

  it.effect("one genuine SQLite claim wins for an exact physical call, including reissued verdicts", () => Effect.gen(function* () {
    const { repo, pair } = yield* enforcedFixture
    const a = grantOf(pair)
    const b = grantOf(pair, { ...a.action, proposalNonce: "second-host-proposal", argsDigest: "b".repeat(64) })
    yield* repo.recordDecision(scope, a)
    yield* repo.recordDecision(scope, b)
    const claim = (d: typeof a) => repo.reserveAction({
      scope, key: pair.key, id: d.id, action: d.action, execution,
    })
    const [one, two] = yield* Effect.all([
      Effect.exit(claim(a)), Effect.exit(claim(b)),
    ], { concurrency: "unbounded" })
    const passed = [one, two].filter(Exit.isSuccess)
    const denied = [one, two].filter(Exit.isFailure)
    expect(passed).toHaveLength(1)
    expect(denied).toHaveLength(1)
    const winner = passed[0]!
    if (Exit.isSuccess(winner)) expect(winner.value.detail).toBe(Repository.ACTION_RESERVED_DETAIL)
    // A fresh proposed nonce or changed digest cannot create a second right
    // to invoke the very same physical callID in the same attempt.
    expect((yield* claim(a).pipe(Effect.flip)).code).toBe("conflict")
    expect((yield* claim(b).pipe(Effect.flip)).code).toBe("conflict")
  }))

  it.effect("different physical tool callIDs retain independent rights in one attempt", () => Effect.gen(function* () {
    const { repo, pair } = yield* enforcedFixture
    const a = grantOf(pair)
    const b = grantOf(pair, { ...a.action, callID: "different-physical-call", proposalNonce: "new-host-nonce" })
    yield* repo.recordDecision(scope, a)
    yield* repo.recordDecision(scope, b)
    expect((yield* repo.reserveAction({ scope, key: pair.key, id: a.id, action: a.action, execution })).detail)
      .toBe(Repository.ACTION_RESERVED_DETAIL)
    expect((yield* repo.reserveAction({ scope, key: pair.key, id: b.id, action: b.action, execution })).detail)
      .toBe(Repository.ACTION_RESERVED_DETAIL)
  }))

  it.effect("target substitution, user Stop, generation change and recovery each reject before claim", () => Effect.gen(function* () {
    const { repo, db, pair } = yield* enforcedFixture
    const d = grantOf(pair)
    yield* repo.recordDecision(scope, d)
    const reserve = (action: Supervision.ActionKey = d.action) => repo.reserveAction({
      scope, key: pair.key, id: d.id, action, execution,
    })
    expect((yield* reserve({ ...d.action, argsDigest: "b".repeat(64) }).pipe(Effect.flip)).code)
      .toBe("invalid_decision")
    expect((yield* reserve({ ...d.action, proposalNonce: "foreign" }).pipe(Effect.flip)).code)
      .toBe("invalid_decision")
    yield* db.update(SessionExecutionOwnerTable).set({ generation: 2 })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    expect((yield* reserve().pipe(Effect.flip)).code).toBe("stale")
    yield* db.update(SessionExecutionOwnerTable).set({ generation: 1, interrupt_generation: 1 })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    expect((yield* reserve().pipe(Effect.flip)).code).toBe("stale")
    yield* db.update(SessionExecutionOwnerTable).set({ interrupt_generation: null, recovery_owner_id: execution.ownerID })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    expect((yield* reserve().pipe(Effect.flip)).code).toBe("stale")
    expect((yield* repo.receipt(scope, d.id))?.detail).toBeNull()
  }))

  it.effect("durable acknowledgment requires exactly the reserved physical action and still-current owner", () => Effect.gen(function* () {
    const { repo, db, pair } = yield* enforcedFixture
    const d = grantOf(pair)
    yield* repo.recordDecision(scope, d)
    const ack = (action: Supervision.ActionKey = d.action) => repo.transition({
      scope, id: d.id, key: pair.key, execution, action,
      expected: "issued", next: "admitted",
      detail: "host permitted the actual leaf call; no effect committed yet",
    })
    expect((yield* ack().pipe(Effect.flip)).code).toBe("invalid_transition")
    yield* repo.reserveAction({ scope, key: pair.key, id: d.id, action: d.action, execution })
    expect((yield* ack({ ...d.action, callID: "wrong-call" }).pipe(Effect.flip)).code).toBe("invalid_transition")
    yield* db.update(SessionExecutionOwnerTable).set({ generation: 2 })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    expect((yield* ack().pipe(Effect.flip)).code).toBe("stale")
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("issued")
    yield* db.update(SessionExecutionOwnerTable).set({ generation: 1 })
      .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
    const accepted = yield* ack()
    expect(accepted.disposition).toBe("admitted")
    expect((yield* repo.transition({
      scope, key: pair.key, id: d.id, expected: "admitted", next: "applied",
      action: d.action, execution,
      detail: "actual leaf success receipt",
    })).disposition).toBe("applied")
  }))

  it.effect("disable turns unconfirmed action intent into unknown without reviving a second effect", () => Effect.gen(function* () {
    const { repo, pair } = yield* enforcedFixture
    const d = grantOf(pair)
    yield* repo.recordDecision(scope, d)
    yield* repo.reserveAction({ scope, key: pair.key, id: d.id, action: d.action, execution })
    expect((yield* repo.status(scope))?.blocked).toBe("action_leaf_outcome_unconfirmed")
    expect((yield* repo.status(scope))?.latestDisposition).toBe("unknown")
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("issued")
    yield* repo.disable(fence(pair))
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("unknown")
    expect((yield* repo.reserveAction({ scope, key: pair.key, id: d.id, action: d.action, execution }).pipe(Effect.flip)).code)
      .toBe("disabled")
  }))
})


