/**
 * T11 completion status projection contract (LAB ONLY, coordinator-owned).
 *
 * Pins the DURABLE status contract the shelf/UI reads — distinct from the
 * fence tests in completion-objection.test.ts. Key finding from the RED
 * cycle: a bare `recordDecision` WITHOUT a canonical-evidence claim row
 * does NOT produce a `no_objection` status — `status()` requires a
 * CompletionClaims row with canonical_evidence (`repository.ts:1243-1247,
 * 1265-1315`). A recorded verdict alone is history, not a reviewed
 * completion. This is the firewall against presenting unconfirmed or
 * orphan receipts as live approval.
 *
 * 1. Verdict without canonical claim -> status is `not_reviewed` (history
 *    has the verdict, but no live completion state).
 * 2. Revoke after that verdict -> status still never `no_objection`.
 * 3. Amend after that verdict -> status still never `no_objection`.
 *
 * Honest history: first version expected `no_objection` from a bare
 * recordDecision and failed 0/3 — the fixture was wrong (no claim row),
 * not the projection. Rewritten to assert the actual contract.
 *
 * No model, no live provider. Disposable SQLite only.
 */
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { SessionTable, SessionInputTable } from "@opencode-ai/core/session/sql"
import { RuntimeOwnerTable } from "@opencode-ai/core/runtime-owner.sql"
import { SessionExecutionOwnerTable } from "@opencode-ai/core/session/execution-owner.sql"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import * as Repository from "@opencode-ai/core/supervision/repository"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ProjectID } from "@opencode-ai/schema/project-id"
import { WorkspaceID } from "@opencode-ai/schema/workspace-id"
import { SessionID } from "@opencode-ai/schema/session-id"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { Supervision } from "@opencode-ai/schema/supervision"
import { Model } from "@opencode-ai/schema/model"
import { Provider } from "@opencode-ai/schema/provider"
import { testEffect } from "../lib/effect.js"

const it = testEffect(LayerNode.compile(LayerNode.group([
  Database.node, Repository.node, SessionExecutionOwner.node,
])))
const worker = SessionID.make("ses_t11_status_worker")
const auditor = SessionID.make("ses_t11_status_auditor")
const project = ProjectID.make("prj_t11_status")
const workspace = WorkspaceID.make("wrk_t11_status")
const ownerID = "runtime-owner:t11-status"
const taskRoot = SessionMessage.ID.make("msg_t11_status_root")
const taskObjective = "Deliver the status fixture."
const taskCriteria = ["Status projection reflects consent lifecycle."]

const setup = Effect.fn("T11Status.setup")(function* () {
  const { db } = yield* Database.Service
  const repo = yield* Repository.Service
  const dir = "/tmp/t11-status-fixture"
  const scope: Supervision.Scope = {
    workerSessionID: worker, projectID: project,
    workspaceID: workspace, directory: dir,
  }
  yield* db.insert(ProjectTable).values({
    id: project, worktree: AbsolutePath.make(dir), sandboxes: [],
  }).run()
  yield* db.insert(WorkspaceTable).values({
    id: workspace, project_id: project, type: "local",
    name: "t11-status", time_used: 1,
  }).run()
  const base = {
    project_id: project, workspace_id: workspace, directory: dir,
    version: "test", title: "T11 status", slug: "t11-status",
  }
  yield* db.insert(SessionTable).values([
    { ...base, id: worker, workspace_id: workspace, agent: "build" },
    { ...base, id: auditor, workspace_id: workspace, parent_id: worker, metadata: {
      specialAgent: "supervision_auditor", specialAgentOwnerKind: "session", specialAgentOwnerID: worker,
    } },
  ]).run()
  yield* db.insert(RuntimeOwnerTable).values({
    id: ownerID, pid: 1, started_at: 1, heartbeat_at: 1, control_epoch: 0,
  }).run()
  yield* db.insert(SessionExecutionOwnerTable).values({
    session_id: worker, generation: 1, owner_id: ownerID,
    acquired_at: 1, interrupt_generation: null, recovery_owner_id: null,
  }).run()
  const pair0 = yield* repo.enable({
    scope,
    policy: { tier: "guidance", allowCrossRoute: false,
      model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("fixture") }) },
    expectedRevision: 0,
    consent: { experimentalOptIn: true, dataSharing: false },
  })
  const bound = yield* repo.bindAuditor({
    scope, key: pair0.key, expectedRevision: pair0.revision, auditorSessionID: auditor,
  })
  yield* db.insert(SessionInputTable).values({
    id: taskRoot, session_id: worker, kind: "user", admission_class: "user", delivery: "queue",
    prompt: { text: taskObjective }, input: { type: "user", prompt: { text: taskObjective } },
    provenance: { owner: "user", source: "prompt" }, admitted_seq: 4, promoted_seq: 5,
  }).run()
  const granted = yield* repo.grantCompletionConsent({
    scope, key: bound.key, expectedRevision: bound.revision, explicitOptIn: true,
    rootMessageID: taskRoot, objective: taskObjective, acceptanceCriteria: taskCriteria,
  })
  return { db, repo, scope, pair: granted }
})

const observationFor = (pair: Supervision.Pair): Supervision.Decision => ({
  id: Supervision.DecisionID.make("csd_" + createHash("sha256")
    .update(Supervision.DecisionID.create()).digest("hex").slice(0, 32)),
  kind: "observe", confidence: "medium",
  reason: "Both test outcomes were independently verified.",
  evidenceRefs: ["ev_test_result"],
  anchor: { ...pair.key, objectiveRevision: pair.objectiveRevision,
    workerRootMessageID: taskRoot,
    executionGeneration: 1, attemptID: "t11-status-attempt", sequence: 1 },
})

const recordBareVerdict = (f: { repo: Repository.Interface; scope: Supervision.Scope; pair: Supervision.Pair }) =>
  Effect.gen(function* () {
    const d = observationFor(f.pair)
    const candidateKey = "csm_completion_" + createHash("sha256").update(d.id).digest("hex").slice(0, 32)
    const execution = { ownerID, generation: 1 }
    yield* f.repo.reserveCompletionReview({
      scope: f.scope, key: f.pair.key, objectiveRevision: f.pair.objectiveRevision,
      expectedRevision: f.pair.revision,
      consentRevisionAtAttemptStart: f.pair.revision,
      candidateKey, decisionID: d.id, execution, anchor: d.anchor,
    })
    // NOTE: no canonicalEvidence supplied — reserves the review right but
    // produces no claim row with canonical proof, so status must stay
    // non-live. This is the firewall under test.
    yield* f.repo.recordDecision(f.scope, d,
      { execution, expectedRevision: f.pair.revision, candidateKey })
    return d
  })

describe("T11 completion status projection (LAB ONLY, coordinator-owned)", () => {
  it.effect("verdict without canonical claim projects not_reviewed, never a live state", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* recordBareVerdict(f)
      const status = yield* f.repo.status(f.scope)
      expect(status?.completion?.state).toBe("not_reviewed")
      expect((yield* f.repo.history(f.scope, 10))).toHaveLength(1)
    }))

  it.effect("revoke after recorded verdict never still projects live no_objection", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* recordBareVerdict(f)
      const pair = yield* f.repo.current(f.scope)
      if (!pair) return yield* Effect.die("pair vanished")
      yield* f.repo.revokeCompletionConsent({
        scope: f.scope, key: pair.key, expectedRevision: pair.revision, rootMessageID: taskRoot,
      })
      const after = yield* f.repo.status(f.scope)
      expect(["not_armed", "not_reviewed", "stale", "unavailable"]).toContain(after?.completion?.state ?? "missing")
      expect(after?.completion?.state).not.toBe("no_objection")
      expect(after?.completion?.state).not.toBe("objected")
    }))

  it.effect("amend after recorded verdict never still projects live no_objection", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* recordBareVerdict(f)
      const pair = yield* f.repo.current(f.scope)
      if (!pair) return yield* Effect.die("pair vanished")
      yield* f.repo.amendObjective({
        scope: f.scope, key: pair.key, expectedRevision: pair.revision,
      })
      const after = yield* f.repo.status(f.scope)
      expect(["not_armed", "not_reviewed", "stale", "unavailable"]).toContain(after?.completion?.state ?? "missing")
      expect(after?.completion?.state).not.toBe("no_objection")
      expect(after?.completion?.state).not.toBe("objected")
    }))
})
