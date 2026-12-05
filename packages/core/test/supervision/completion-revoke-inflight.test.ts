/**
 * T11 revoke-during-review fence (LAB ONLY, coordinator-owned).
 *
 * Gap under test: `revokeCompletionConsent` between claim reservation and
 * `recordDecision` settlement. The durable consent check inside the record
 * transaction must fail the settlement even though the reviewer already
 * returned a verdict. If the outcome is `reviewed` instead of a blocked
 * failure, the post-review re-read has a genuine hole (not merely "the
 * in-flight call isn't aborted" — the CALL may complete, but the RECEIPT
 * must not).
 *
 * Expected: blocked (`completion_consent_missing_or_stale` or
 * `completion_superseded_during_review`), zero receipts, claim present but
 * unsettled. No model, no live provider. Disposable SQLite only.
 */
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { SessionTable, SessionInputTable } from "@opencode-ai/core/session/sql"
import { RuntimeOwnerTable } from "@opencode-ai/core/runtime-owner.sql"
import { SessionExecutionOwnerTable } from "@opencode-ai/core/session/execution-owner.sql"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import * as Repository from "@opencode-ai/core/supervision/repository"
import { reviewCompletionCandidate, type HostCompletionCandidate } from "@opencode-ai/core/supervision/completion-review"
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
const worker = SessionID.make("ses_t11_revoke_inflight_worker")
const auditor = SessionID.make("ses_t11_revoke_inflight_auditor")
const project = ProjectID.make("prj_t11_revoke_inflight")
const workspace = WorkspaceID.make("wrk_t11_revoke_inflight")
const ownerID = "runtime-owner:t11-revoke-inflight"
const taskRoot = SessionMessage.ID.make("msg_t11_revoke_inflight_root")
const taskObjective = "Deliver the reviewed fixture."
const taskCriteria = ["Reviewer verdict recorded with evidence."]

const setup = Effect.fn("T11RevokeInflight.setup")(function* () {
  const { db } = yield* Database.Service
  const repo = yield* Repository.Service
  const dir = "/tmp/t11-revoke-inflight-fixture"
  const scope: Supervision.Scope = {
    workerSessionID: worker, projectID: project,
    workspaceID: workspace, directory: dir,
  }
  yield* db.insert(ProjectTable).values({
    id: project, worktree: AbsolutePath.make(dir), sandboxes: [],
  }).run()
  yield* db.insert(WorkspaceTable).values({
    id: workspace, project_id: project, type: "local",
    name: "t11-revoke-inflight", time_used: 1,
  }).run()
  const base = {
    project_id: project, workspace_id: workspace, directory: dir,
    version: "test", title: "T11 revoke inflight", slug: "t11-revoke-inflight",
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

const witness = (consentRevision: number): HostCompletionCandidate => ({
  explicitReviewOptIn: true,
  objective: taskObjective,
  acceptanceCriteria: taskCriteria,
  userState: "running",
  goalFocus: "clear",
  goalAuditReserved: false,
  epochAtAttemptStart: 1,
  objectiveRevisionAtAttemptStart: 1,
  consentRevisionAtAttemptStart: consentRevision,
  workerRootMessageID: taskRoot,
  assistantMessageID: "msg_t11_revoke_inflight_final",
  attemptID: "physical-t11-revoke-inflight",
  execution: { ownerID, generation: 1 },
  sequence: 7,
  expectedLatestHumanSeq: 4,
  finishReason: "stop",
  processorResult: "continue",
  hasError: false,
  hasPendingHostToolCalls: false,
  finalContentDigest: "b".repeat(64),
  evidenceRefs: ["ev_completed_text"],
  completeEvidence: true,
})

const objection = {
  kind: "object_completion" as const,
  confidence: "high" as const,
  reason: "Second required test result is missing.",
  guidance: "Run and verify the second test, then report both outcomes.",
  evidenceRefs: ["ev_completed_text"],
}

describe("T11 revoke-during-review fence (LAB ONLY, coordinator-owned)", () => {
  it.effect("revoke after claim reservation but before settlement blocks the receipt", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(witness(f.pair.revision)),
        review: () => Effect.gen(function* () {
          calls++
          // Revoke lands MID-REVIEW: after reserve, before recordDecision.
           const revoked = yield* f.repo.revokeCompletionConsent({
            scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision, rootMessageID: taskRoot,
          })
           expect(revoked.revision).toBe(f.pair.revision + 1)
           expect(yield* f.repo.currentCompletionConsent(f.scope, taskRoot)).toBeUndefined()
          return objection
        }),
      })
      // Revoke lands after the claim but before settlement: the post-review
      // current() re-check must fail closed WITHOUT reaching recordDecision.
      expect(result).toEqual({ kind: "blocked", reason: "completion_superseded_during_review" })
      expect(calls).toBe(1)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))
})
