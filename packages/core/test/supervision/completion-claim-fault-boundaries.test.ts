/**
 * T11 LAB fault injection: real SQLite claim/receipt transactions, simulated
 * transport/host failures, no hosted model requests or product activation.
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
const worker = SessionID.make("ses_t11_claim_fault_worker")
const auditor = SessionID.make("ses_t11_claim_fault_auditor")
const project = ProjectID.make("prj_t11_claim_fault")
const workspace = WorkspaceID.make("wrk_t11_claim_fault")
const ownerID = "runtime-owner:t11-claim-fault"
const taskRoot = SessionMessage.ID.make("msg_t11_claim_fault_root")
const taskObjective = "Return independently verified evidence."
const taskCriteria = ["The required test has a verified result."]

const setup = Effect.fn("T11ClaimFault.setup")(function* () {
  const { db } = yield* Database.Service
  const repo = yield* Repository.Service
  const dir = "/tmp/t11-claim-fault-fixture"
  const scope: Supervision.Scope = {
    workerSessionID: worker, projectID: project, workspaceID: workspace, directory: dir,
  }
  yield* db.insert(ProjectTable).values({
    id: project, worktree: AbsolutePath.make(dir), sandboxes: [],
  }).run()
  yield* db.insert(WorkspaceTable).values({
    id: workspace, project_id: project, type: "local", name: "t11-claim-fault", time_used: 1,
  }).run()
  const base = {
    project_id: project, workspace_id: workspace, directory: dir,
    version: "test", title: "T11 claim fault", slug: "t11-claim-fault",
  }
  yield* db.insert(SessionTable).values([
    { ...base, id: worker, agent: "build" },
    { ...base, id: auditor, parent_id: worker, metadata: {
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
  const pair = yield* repo.enable({
    scope,
    policy: { tier: "guidance", allowCrossRoute: false,
      model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("fixture") }) },
    expectedRevision: 0,
    consent: { experimentalOptIn: true, dataSharing: false },
  })
  const bound = yield* repo.bindAuditor({ scope, key: pair.key, expectedRevision: pair.revision, auditorSessionID: auditor })
  yield* db.insert(SessionInputTable).values({
    id: taskRoot, session_id: worker, kind: "user", admission_class: "user", delivery: "queue",
    prompt: { text: taskObjective }, input: { type: "user", prompt: { text: taskObjective } },
    provenance: { owner: "user", source: "prompt" }, admitted_seq: 4, promoted_seq: 5,
  }).run()
  yield* repo.grantCompletionConsent({
    scope, key: bound.key, expectedRevision: bound.revision, explicitOptIn: true,
    rootMessageID: taskRoot, objective: taskObjective, acceptanceCriteria: taskCriteria,
  })
  return { repo, scope }
})

const terminalWitness = (changes: Partial<HostCompletionCandidate> = {}): HostCompletionCandidate => ({
  explicitReviewOptIn: true,
  objective: taskObjective,
  acceptanceCriteria: taskCriteria,
  userState: "running",
  goalFocus: "clear",
  goalAuditReserved: false,
  epochAtAttemptStart: 1,
  objectiveRevisionAtAttemptStart: 1,
  consentRevisionAtAttemptStart: 3,
  workerRootMessageID: taskRoot,
  assistantMessageID: "msg_t11_claim_fault_final",
  attemptID: "physical-t11-claim-fault-attempt",
  execution: { ownerID, generation: 1 },
  sequence: 7,
  expectedLatestHumanSeq: 4,
  finishReason: "stop",
  processorResult: "continue",
  hasError: false,
  hasPendingHostToolCalls: false,
  finalContentDigest: "a".repeat(64),
  evidenceRefs: ["ev_claim_fault_test"],
  completeEvidence: true,
  ...changes,
})
const verdict = {
  kind: "observe" as const,
  confidence: "medium" as const,
  reason: "The supplied evidence supports the result.",
  evidenceRefs: ["ev_claim_fault_test"],
}
const unknown = () => new Repository.RepositoryError({ code: "storage_unknown" })

describe("T11 durable completion review fault boundaries (LAB ONLY)", () => {
  it.effect("lost reservation acknowledgement never grants inference or automatic replay", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const normal = {
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.sync(() => { calls++; return verdict }),
      }
      const lost = yield* reviewCompletionCandidate({
        ...normal,
        repository: {
          ...f.repo,
          reserveCompletionReview: (input) => f.repo.reserveCompletionReview(input).pipe(
            Effect.andThen(Effect.fail(unknown())),
          ),
        },
      })
      expect(lost.kind).toBe("unavailable")
      const replay = yield* reviewCompletionCandidate(normal)
      expect(replay.kind).toBe("unavailable")
      expect(calls).toBe(0)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("failed model request remains unknown and cannot be replayed as a fresh review", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const input = {
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.sync(() => { calls++ }).pipe(Effect.andThen(Effect.fail("provider_response_lost"))),
      }
      const first = yield* reviewCompletionCandidate(input)
      expect(first.kind).toBe("unavailable")
      const second = yield* reviewCompletionCandidate(input)
      expect(second.kind).toBe("unavailable")
      expect(calls).toBe(1)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("lost receipt acknowledgement recovers only the actually persisted verdict without replay", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const normal = {
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.sync(() => { calls++; return verdict }),
      }
      const lost = yield* reviewCompletionCandidate({
        ...normal,
        repository: {
          ...f.repo,
          recordDecision: (...args: Parameters<Repository.Interface["recordDecision"]>) =>
            f.repo.recordDecision(...args).pipe(Effect.andThen(Effect.fail(unknown()))),
        },
      })
      expect(lost.kind).toBe("unavailable")
      const receipts = yield* f.repo.history(f.scope, 10)
      expect(receipts).toHaveLength(1)
      const recovered = yield* reviewCompletionCandidate(normal)
      expect(recovered).toEqual({ kind: "already_reviewed", decisionID: receipts[0]?.decision.id })
      expect(calls).toBe(1)
    }))

  it.effect("consent revoked after durable claim but before inference suppresses the model callback", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      let witness = terminalWitness()
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, executionOwner: owner,
        repository: {
          ...f.repo,
          reserveCompletionReview: (input) => f.repo.reserveCompletionReview(input).pipe(
            Effect.tap(() => Effect.sync(() => { witness = terminalWitness({ explicitReviewOptIn: false }) })),
          ),
        },
        readHost: () => Effect.succeed(witness),
        review: () => Effect.sync(() => { calls++; return verdict }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_superseded_before_review" })
      expect(calls).toBe(0)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))
})
