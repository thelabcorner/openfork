import { describe, expect } from "bun:test"
import { Effect } from "effect"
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
const project = ProjectID.make("csm-recovery-honesty")
const workspace = WorkspaceID.make("wrk_csm_recovery_honesty")
const worker = SessionID.make("ses_csm_recovery_honesty_worker")
const auditor = SessionID.make("ses_csm_recovery_honesty_auditor")
const directory = "/csm/recovery-honesty-fixture"
const scope: Supervision.Scope = { workerSessionID: worker, projectID: project, workspaceID: workspace, directory }
const policy: Supervision.Policy = {
  tier: "guidance", model: Model.Ref.make({ id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") }), allowCrossRoute: false,
}
const request = { scope, policy, expectedRevision: 0, consent: { experimentalOptIn: true, dataSharing: true } }
const fence = (pair: Supervision.Pair) => ({ scope, key: pair.key, expectedRevision: pair.revision })
const decision = (pair: Supervision.Pair): Supervision.Decision => ({
  id: Supervision.DecisionID.create(), kind: "steer", confidence: "medium",
  reason: "Honesty probe steer.",
  evidenceRefs: ["csm_ev_2"], guidance: "Verify before finishing.",
  anchor: { ...pair.key, objectiveRevision: pair.objectiveRevision, workerRootMessageID: SessionMessage.ID.make("msg_honesty_root"),
    executionGeneration: 2, attemptID: "attempt-honesty", sequence: 3 },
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
 * Status/receipt honesty after restart-like loss of the live owner
 * (coordinator-owned, durable Core contracts only): a bound auditor without
 * a live attachment reports unknown/starting rather than observing; pending
 * issued decisions never imply admitted or applied delivery.
 */
describe("durable CSM status honesty on recovery", () => {
  it.effect("bound auditor without a live owner is never reported observing", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const bound = yield* repo.bindAuditor({ ...fence(pair), auditorSessionID: auditor })
    expect(bound.auditorSessionID).toBe(auditor)
    const status = yield* repo.status(scope)
    expect(status).toBeDefined()
    expect(status?.phase).not.toBe("observing")
    expect(status?.phase).not.toBe("reviewing")
    expect(status?.coverage).toBeNull()
    expect(status?.capabilities.observe).toBe(true)
  }))

  it.effect("issued-but-never-admitted receipts stay pending across re-reads, never applied", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    const d = decision(pair)
    yield* repo.recordDecision(scope, d)
    const first = yield* repo.receipt(scope, d.id)
    expect(first?.disposition).toBe("issued")
    const reread = yield* repo.receipt(scope, d.id)
    expect(reread?.disposition).toBe("issued")
    const status = yield* repo.status(scope)
    expect(status?.latestDisposition).toBe("issued")
    expect(status?.latestDecision?.id).toBe(d.id)
  }))

  it.effect("disabled pair with bound auditor reports disabled, never a live phase", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    yield* repo.bindAuditor({ ...fence(pair), auditorSessionID: auditor })
    const live = yield* repo.current(scope)
    if (!live) throw new Error("pair missing")
    const disabled = yield* repo.disable({ scope, key: live.key, expectedRevision: live.revision })
    expect(disabled.enabled).toBe(false)
    const status = yield* repo.status(scope)
    expect(status?.phase).toBe("disabled")
    expect(status?.coverage).toBeNull()
  }))

  it.effect("disabled pair never reports an observing phase (honest contract)", () => Effect.gen(function* () {
    yield* setup
    const repo = yield* Repository.Service
    const pair = yield* repo.enable(request)
    yield* repo.bindAuditor({ ...fence(pair), auditorSessionID: auditor })
    const live = yield* repo.current(scope)
    if (!live) throw new Error("pair missing")
    yield* repo.disable({ scope, key: live.key, expectedRevision: live.revision })
    const status = yield* repo.status(scope)
    // Honest Core contract (repository.ts:366): disabled -> "disabled".
    expect(status?.phase).toBe("disabled")
    expect(status?.phase).not.toBe("observing")
    expect(status?.phase).not.toBe("reviewing")
  }))
})
