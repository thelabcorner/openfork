import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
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
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, Repository.node, Intervention.node])))
const project = ProjectID.make("csm-recovery-project")
const workspace = WorkspaceID.make("wrk_csm_recovery")
const worker = SessionID.make("ses_csm_recovery_worker")
const auditor = SessionID.make("ses_csm_recovery_auditor")
const directory = "/csm/recovery-fixture"
const scope: Supervision.Scope = { workerSessionID: worker, projectID: project, workspaceID: workspace, directory }
const policy: Supervision.Policy = {
  tier: "guidance", model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: false,
}
const request = { scope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } }
const fence = (pair: Supervision.Pair) => ({ scope, key: pair.key, expectedRevision: pair.revision })
const decision = (pair: Supervision.Pair): Supervision.Decision => ({
  id: Supervision.DecisionID.create(), kind: "steer", confidence: "medium",
  reason: "Recovery-path steer for restart durability.",
  evidenceRefs: ["csm_ev_2"], guidance: "Re-verify after recovery before continuing.",
  anchor: { ...pair.key, objectiveRevision: pair.objectiveRevision, workerRootMessageID: SessionMessage.ID.make("msg_recovery_root"),
    executionGeneration: 2, attemptID: "attempt-recovery", sequence: 3 },
})
const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({ id: project, worktree: AbsolutePath.make(directory), sandboxes: [] }).run()
  yield* db.insert(WorkspaceTable).values([{ id: workspace, type: "local", name: "csm", project_id: project, time_used: 1 }]).run()
  const base = { project_id: project, directory, version: "test", title: "fixture", slug: "fixture" }
  yield* db.insert(SessionTable).values([
    { ...base, id: worker, workspace_id: workspace, agent: "build" },
    { ...base, id: auditor, workspace_id: workspace, parent_id: worker, metadata: {
      specialAgent: "supervision_auditor", specialAgentOwnerKind: "session", specialAgentOwnerID: worker,
    } },
  ]).run()
})

/**
 * T08 recovery negatives (coordinator-owned, durable Core contracts only):
 * restart-safe receipts, disabled-epoch fencing, and strict concurrency
 * without fabricating review or duplicating host callbacks.
 */
describe("durable CSM recovery negatives", () => {
  it.effect("admitted receipt survives re-read with identical decision identity (restart-safe)", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const intervention = yield* Intervention.Service
    const pair = yield* repo.enable(request)
    yield* repo.bindAuditor({ ...fence(pair), auditorSessionID: auditor })
    const d = decision((yield* repo.current(scope))!)
    let calls = 0
    const applied = yield* intervention.apply({
      scope, decision: d,
      admit: () => Effect.sync(() => { calls++ }).pipe(Effect.as({ sessionID: worker })),
    })
    expect(applied.receipt.disposition).toBe("admitted")
    const reread = yield* repo.receipt(scope, d.id)
    expect(reread?.disposition).toBe("admitted")
    expect(reread?.decision.id).toBe(d.id)
    expect(calls).toBe(1)
  }))

  it.effect("concurrent duplicate enables never fork identities and replays cannot double-record", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const [a, b] = yield* Effect.all([repo.enable(request), repo.enable(request)], { concurrency: 2 })
    expect(a.key.supervisionID).toBe(b.key.supervisionID)
    const pair = yield* repo.current(scope)
    if (!pair) throw new Error("pair missing after concurrent enable")
    const first = { ...decision(pair), id: decision(pair).id }
    yield* repo.recordDecision(scope, first)
    const duplicate = yield* repo.recordDecision(scope, first)
    expect(duplicate.decision.id).toBe(first.id)
    expect(duplicate.disposition).toBe("issued")
    const history = yield* repo.history(scope, 10)
    expect(history.filter((item) => item.decision.id === first.id)).toHaveLength(1)
  }))

  it.effect("unknown receipt after failed callback never auto-advances without a fresh reservation", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const intervention = yield* Intervention.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    const failed = yield* intervention.apply({
      scope, decision: d,
      admit: () => Effect.fail(new Error("injected host admission failure")),
    }).pipe(Effect.flip)
    expect(failed.code).toBe("storage_unknown")
    const stored = yield* repo.receipt(scope, d.id)
    expect(stored?.disposition).toBe("unknown")
    const direct = yield* repo.transition({
      scope, id: d.id, key: pair.key, expected: "unknown", next: "admitted", detail: "no fresh reservation",
    }).pipe(Effect.flip)
    expect(direct.code).toBe("invalid_transition")
    expect((yield* repo.receipt(scope, d.id))?.disposition).toBe("unknown")
  }))

  it.effect("disable then re-enable starts a new epoch; the old admitted row stays inspectable but inert", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const intervention = yield* Intervention.Service
    const pair = yield* repo.enable(request)
    yield* repo.bindAuditor({ scope, key: pair.key, expectedRevision: pair.revision, auditorSessionID: auditor })
    const d = decision((yield* repo.current(scope))!)
    const applied = yield* intervention.apply({
      scope, decision: d,
      admit: () => Effect.succeed({ sessionID: worker }),
    })
    expect(applied.receipt.disposition).toBe("admitted")
    const before = yield* repo.current(scope)
    if (!before) throw new Error("pair missing")
    const disabled = yield* repo.disable({ scope, key: before.key, expectedRevision: before.revision })
    expect(disabled.enabled).toBe(false)
    expect(disabled.key.epoch).toBe(pair.key.epoch + 1)
    const reenabled = yield* repo.enable({
      scope,
      policy, expectedRevision: disabled.revision,
      consent: { experimentalOptIn: true, dataSharing: true },
    })
    expect(reenabled.key.epoch).toBe(pair.key.epoch + 2)
    // The durable binding is preserved across the new epoch (only an
    // explicit bind of a different child conflicts); old receipts remain
    // readable but the stale key can no longer admit work.
    expect(reenabled.auditorSessionID).toBe(auditor)
    const old = yield* repo.receipt(scope, d.id)
    expect(old?.disposition).toBe("unknown")
    const replay = yield* intervention.apply({
      scope, decision: d,
      admit: () => Effect.succeed({ sessionID: worker }),
    }).pipe(Effect.flip)
    expect(replay.code).toBe("stale")
  }))
})
