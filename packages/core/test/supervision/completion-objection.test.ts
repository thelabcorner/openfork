/**
 * T11 LAB-only persistence and owner-fenced completion-review contract.
 * These tests exercise an explicitly opted-in, model-free, synthetic worker
 * candidate through real SQLite. There is NO active SessionPrompt completion
 * hook or production finalization capability; public completionReview=false.
 * Host-minted object_completion reports require the exact execution owner,
 * expected pair revision, and an auditor child; Stop/recovery must fail closed.
 * A durable objection is an inspectable report, never authority to re-run
 * worker tools, alter Goal state or declare independent task completion.
 */
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { eq } from "drizzle-orm"
import { createHash } from "node:crypto"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { GoalTable, GoalFocusTable, GoalAutomationTable } from "@opencode-ai/core/goal/sql"
import { Goal } from "@opencode-ai/schema/goal"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { SessionTable, SessionInputTable } from "@opencode-ai/core/session/sql"
import { RuntimeOwnerTable } from "@opencode-ai/core/runtime-owner.sql"
import { SessionExecutionOwnerTable } from "@opencode-ai/core/session/execution-owner.sql"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SupervisionCompletionReviewClaimTable } from "@opencode-ai/core/supervision/sql"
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
const worker = SessionID.make("ses_t11_completion_worker")
const auditor = SessionID.make("ses_t11_completion_auditor")
const project = ProjectID.make("prj_t11_completion")
const workspace = WorkspaceID.make("wrk_t11_completion")
const ownerID = "runtime-owner:t11-completion"
const taskRoot = SessionMessage.ID.make("msg_t11_completion_root")
const taskObjective = "Deliver two independently verified acceptance tests."
const taskCriteria = ["Both required tests pass with recorded evidence."]
const createGoal = (f: { db: Database.DatabaseShape }) =>
  Effect.gen(function* () {
    const id = Goal.ID.make("gol_t11_competing")
    yield* f.db.insert(GoalTable).values({
      id, project_id: project, workspace_id: workspace,
      title: "Independent Goal", objective: "Separate user-owned work",
    }).run()
    return id
  })

const setup = Effect.fn("T11Completion.setup")(function* (grantConsent = true) {
  const { db } = yield* Database.Service
  const repo = yield* Repository.Service
  const dir = "/tmp/t11-completion-fixture"
  const scope: Supervision.Scope = {
    workerSessionID: worker, projectID: project,
    workspaceID: workspace, directory: dir,
  }
  yield* db.insert(ProjectTable).values({
    id: project, worktree: AbsolutePath.make(dir), sandboxes: [],
  }).run()
  yield* db.insert(WorkspaceTable).values({
    id: workspace, project_id: project, type: "local",
    name: "t11-completion", time_used: 1,
  }).run()
  const base = {
    project_id: project, workspace_id: workspace, directory: dir,
    version: "test", title: "T11 completion", slug: "t11-completion",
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
  if (grantConsent) yield* repo.grantCompletionConsent({
    scope, key: bound.key, expectedRevision: bound.revision, explicitOptIn: true,
    rootMessageID: taskRoot, objective: taskObjective, acceptanceCriteria: taskCriteria,
  })
  return { db, repo, scope, pair: (yield* repo.current(scope))! }
})

describe("T11 completion objection persistence contract (LAB ONLY; no live handshake)", () => {
  const candidate = (f: { pair: Supervision.Pair }): Supervision.Decision => ({
    id: Supervision.DecisionID.make("csd_" + createHash("sha256")
      .update(Supervision.DecisionID.create()).digest("hex").slice(0, 32)),
    kind: "object_completion", confidence: "high",
    reason: "Worker proposes objective complete; auditor review pending.",
    evidenceRefs: ["ev-complete"], guidance: "Review the final output against the objective.",
    anchor: { ...f.pair.key, objectiveRevision: f.pair.objectiveRevision,
      workerRootMessageID: taskRoot,
      executionGeneration: 1, attemptID: "t11-attempt", sequence: 1 },
  })
  const reservation = (f: { scope: Supervision.Scope; pair: Supervision.Pair; repo: Repository.Interface },
    d: Supervision.Decision, consentRevisionAtAttemptStart = f.pair.revision) => {
    const candidateKey = "csm_completion_" + createHash("sha256").update(d.id).digest("hex").slice(0, 32)
    const execution = { ownerID, generation: 1 }
    return {
      reserve: f.repo.reserveCompletionReview({
        scope: f.scope, key: f.pair.key, objectiveRevision: f.pair.objectiveRevision,
        expectedRevision: f.pair.revision, candidateKey, decisionID: d.id,
        consentRevisionAtAttemptStart,
        execution, anchor: d.anchor,
      }),
      fence: { execution, expectedRevision: f.pair.revision, candidateKey },
    }
  }
  const recordHostObjection = (f: { scope: Supervision.Scope; pair: Supervision.Pair; repo: Repository.Interface }) =>
    Effect.gen(function* () {
      const d = candidate(f)
      const x = reservation(f, d)
      yield* x.reserve
      return yield* f.repo.recordDecision(f.scope, d, x.fence)
    })

  it.effect("unfenced object_completion cannot be injected as an independently reviewed verdict", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const refused = yield* f.repo.recordDecision(f.scope, candidate(f)).pipe(Effect.flip)
      expect(refused.code).toBe("invalid_decision")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("a completion reservation excludes ordinary observe and known failure excludes late verdict settlement", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      const x = reservation(f, d)
      yield* x.reserve
      const forged = { kind: "observe" as const, id: d.id, anchor: d.anchor,
        reason: "No objection", confidence: "high" as const, evidenceRefs: d.evidenceRefs }
      const unfenced = yield* f.repo.recordDecision(f.scope, forged).pipe(Effect.flip)
      expect(unfenced.reason).toBe("completion_host_fence_required")
      const failure = { ...x.fence, scope: f.scope, decisionID: d.id, reason: "completion_auditor_unavailable" as const }
      yield* f.repo.recordCompletionFailure(failure)
      yield* f.repo.recordCompletionFailure(failure)
      expect((yield* f.repo.recordDecision(f.scope, forged, x.fence).pipe(Effect.flip)).reason).toBe("completion_review_not_reserved")
      expect((yield* f.repo.recordCompletionFailure({ ...failure, reason: "completion_superseded" }).pipe(Effect.flip)).reason).toBe("completion_already_settled")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
      expect((yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all())[0]?.failure_reason).toBe(failure.reason)
      expect((yield* f.repo.status(f.scope))?.completion?.state).toBe("not_reviewed")
    }))

  it.effect("ordinary observe occupying a decision ID cannot acquire a completion claim", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      yield* f.repo.recordDecision(f.scope, { kind: "observe", id: d.id, anchor: d.anchor,
        reason: "Ordinary observation", confidence: "high", evidenceRefs: [] })
      expect((yield* reservation(f, d).reserve.pipe(Effect.flip)).reason).toBe("completion_review_already_reserved")
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toEqual([])
    }))

  it.effect("a direct claim cannot bypass missing durable human consent", () =>
    Effect.gen(function* () {
      const f = yield* setup(false)
      const d = candidate(f)
      const refused = yield* Effect.result(reservation(f, d).reserve)
      expect(refused._tag).toBe("Failure")
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toEqual([])
    }))

  it.effect("a durable focused Goal bars a direct completion claim even with valid consent", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const goalID = yield* createGoal(f)
      yield* f.db.insert(GoalFocusTable).values({ session_id: worker, goal_id: goalID }).run()
      const result = yield* Effect.result(reservation(f, candidate(f)).reserve)
      expect(result._tag).toBe("Failure")
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toEqual([])
    }))

  it.effect("a durable Goal reservation without focus bars a direct completion claim", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const goalID = yield* createGoal(f)
      yield* f.db.insert(GoalAutomationTable).values({
        session_id: worker, goal_id: goalID, reservation_id: "goal-cycle-t11",
      }).run()
      const result = yield* Effect.result(reservation(f, candidate(f)).reserve)
      expect(result._tag).toBe("Failure")
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toEqual([])
    }))

  it.effect("Goal focus committed after review claim wins the verdict writer transaction", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      const x = reservation(f, d)
      yield* x.reserve
      const goalID = yield* createGoal(f)
      yield* f.db.insert(GoalFocusTable).values({ session_id: worker, goal_id: goalID }).run()
      const result = yield* Effect.result(f.repo.recordDecision(f.scope, d, x.fence))
      expect(result._tag).toBe("Failure")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("Goal audit cursor committed after claim also wins the verdict writer transaction", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      const x = reservation(f, d)
      yield* x.reserve
      const goalID = yield* createGoal(f)
      yield* f.db.insert(GoalAutomationTable).values({
        session_id: worker, goal_id: goalID, audit_requested_at: Date.now(),
      }).run()
      const result = yield* Effect.result(f.repo.recordDecision(f.scope, d, x.fence))
      expect(result._tag).toBe("Failure")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("a pending host steer means the worker is not yet terminal", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.db.insert(SessionInputTable).values({
        id: SessionMessage.ID.make("msg_t11_pending_steer"), session_id: worker,
        kind: "user", admission_class: "host", delivery: "steer",
        prompt: { text: "Pending correction" }, input: { type: "user", prompt: { text: "Pending correction" } },
        provenance: { owner: "host", source: "supervision.auditor" }, admitted_seq: 6,
      }).run()
      const result = yield* Effect.result(reservation(f, candidate(f)).reserve)
      expect(result._tag).toBe("Failure")
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toEqual([])
    }))

  it.effect("a committed pause after claim wins even before execution owner teardown", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      const x = reservation(f, d)
      yield* x.reserve
      yield* f.db.update(SessionTable).set({ paused_at: Date.now() }).where(eq(SessionTable.id, worker)).run()
      const result = yield* Effect.result(f.repo.recordDecision(f.scope, d, x.fence))
      expect(result._tag).toBe("Failure")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("a completion claim cannot be reused as an ordinary steer receipt", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      const x = reservation(f, d)
      yield* x.reserve
      const result = yield* Effect.result(f.repo.recordDecision(f.scope, { ...d, kind: "steer" }, x.fence))
      expect(result._tag).toBe("Failure")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("the claim transaction rejects an old grant even with a current pair revision", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const revoked = yield* f.repo.revokeCompletionConsent({
        scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision, rootMessageID: taskRoot,
      })
      const pair = yield* f.repo.grantCompletionConsent({
        scope: f.scope, key: revoked.key, expectedRevision: revoked.revision,
        explicitOptIn: true, rootMessageID: taskRoot, objective: taskObjective, acceptanceCriteria: taskCriteria,
      })
      const current = { ...f, pair }
      const d = candidate(current)
      const refused = yield* reservation(current, d, f.pair.revision).reserve.pipe(Effect.flip)
      expect(refused.code).toBe("stale")
      expect(refused.reason).toBe("completion_consent_revision_changed")
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toEqual([])
    }))

  it.effect("owner fence alone is NOT a completion review reservation", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      const x = reservation(f, d)
      const refused = yield* f.repo.recordDecision(f.scope, d, x.fence).pipe(Effect.flip)
      expect(refused.code).toBe("invalid_decision")
      expect(refused.reason).toBe("completion_review_not_reserved")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("reserved candidate cannot authorize an objection for another physical attempt", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      const x = reservation(f, d)
      yield* x.reserve
      const forged = { ...d, anchor: { ...d.anchor, attemptID: "different_physical_attempt" } }
      const refused = yield* f.repo.recordDecision(f.scope, forged, x.fence).pipe(Effect.flip)
      expect(refused.code).toBe("invalid_decision")
      expect(refused.reason).toBe("completion_review_not_reserved")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("operator Stop committed before review receipt wins the same SQLite writer fence", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      const x = reservation(f, d)
      yield* x.reserve
      yield* f.db.update(SessionExecutionOwnerTable)
        .set({ interrupt_generation: 1, interrupt_reason: "operator", interrupt_requested_at: Date.now() })
        .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
      const refused = yield* f.repo.recordDecision(f.scope, d, x.fence).pipe(Effect.flip)
      expect(refused.code).toBe("stale")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("generation takeover and stale pair revision cannot record a completion objection", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const d = candidate(f)
      const x = reservation(f, d)
      yield* x.reserve
      const oldRevision = yield* f.repo.recordDecision(f.scope, d, {
        ...x.fence, expectedRevision: f.pair.revision - 1,
      }).pipe(Effect.flip)
      expect(oldRevision.code).toBe("stale")
      yield* f.db.update(SessionExecutionOwnerTable)
        .set({ generation: 2 })
        .where(eq(SessionExecutionOwnerTable.session_id, worker)).run()
      const takeover = yield* f.repo.recordDecision(f.scope, d, x.fence).pipe(Effect.flip)
      expect(takeover.code).toBe("stale")
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("host-fenced auditor objection is persisted as issued, not applied", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      // Persistence records the auditor objection as issued; this does not
      // authorize a worker continuation or declare a completed review.
      const receipt = yield* recordHostObjection(f)
      expect(receipt.disposition).toBe("issued")
    }))

  it.effect("durable objection does not imply an independently reviewed completion", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const receipt = yield* recordHostObjection(f)
      // A persisted objection remains `issued` for inspection, while the
      // product accurately advertises NO active completion-review handshake.
      const status = yield* f.repo.status(f.scope)
      expect(status?.capabilities.completionReview).toBe(false)
      expect(status?.latestDisposition).toBe("issued")
      expect(receipt.disposition).toBe("issued")
    }))

  it.effect("user amendment during final review rejects the stale candidate", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* recordHostObjection(f)
      // Amending the objective supersedes the pending candidate via the
      // existing supersedePending fence; the stale result can never apply.
      const amended = yield* f.repo.amendObjective({
        scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision,
      })
      expect(amended.objectiveRevision).toBe(f.pair.objectiveRevision + 1)
      const status = yield* f.repo.status(f.scope)
      expect(status?.latestDisposition).toBe("superseded")
    }))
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
  assistantMessageID: "msg_t11_final_assistant",
  attemptID: "physical-t11-attempt",
  execution: { ownerID, generation: 1 },
  sequence: 7,
  expectedLatestHumanSeq: 4,
  finishReason: "stop",
  processorResult: "continue",
  hasError: false,
  hasPendingHostToolCalls: false,
  finalContentDigest: "a".repeat(64),
  evidenceRefs: ["ev_completed_text", "ev_test_result"],
  completeEvidence: true,
  ...changes,
})
const objection = {
  kind: "object_completion" as const,
  confidence: "high" as const,
  reason: "The second required test result is missing.",
  guidance: "Run and verify the second test, then report both outcomes.",
  evidenceRefs: ["ev_test_result"],
}
const observation = {
  kind: "observe" as const,
  confidence: "medium" as const,
  reason: "Both test outcomes were independently verified.",
  evidenceRefs: ["ev_test_result"],
}

describe("T11 strict opt-in finished-worker review arbitration (LAB ONLY)", () => {
  it.effect("revoking and regranting identical consent cannot authorize an already-started attempt", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      const witness = terminalWitness()
      const revoked = yield* f.repo.revokeCompletionConsent({
        scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision, rootMessageID: taskRoot,
      })
      const regranted = yield* f.repo.grantCompletionConsent({
        scope: f.scope, key: revoked.key, expectedRevision: revoked.revision,
        explicitOptIn: true, rootMessageID: taskRoot, objective: taskObjective, acceptanceCriteria: taskCriteria,
      })
      expect(regranted.key.epoch).toBe(f.pair.key.epoch)
      expect(regranted.objectiveRevision).toBe(f.pair.objectiveRevision)
      let calls = 0
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(witness),
        review: () => Effect.sync(() => { calls++; return objection }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_consent_revision_changed" })
      expect(calls).toBe(0)
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toEqual([])
      // Only a genuinely subsequent physical request captures the new grant.
      const fresh = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness({
          attemptID: "physical-t11-after-regrant",
          assistantMessageID: "msg_t11_after_regrant",
          consentRevisionAtAttemptStart: regranted.revision,
        })),
        review: () => Effect.sync(() => { calls++; return objection }),
      })
      expect(fresh.kind).toBe("reviewed")
      expect(calls).toBe(1)
      expect(yield* f.repo.history(f.scope, 10)).toHaveLength(1)
    }))

  it.effect("a host opt-in boolean cannot substitute for durable human consent", () =>
    Effect.gen(function* () {
      const f = yield* setup(false)
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.sync(() => { calls++; return objection }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_consent_missing_or_stale" })
      expect(calls).toBe(0)
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toEqual([])
    }))

  it.effect("durable consent must match the exact objective, criteria, and human admission sequence", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      for (const changes of [
        { objective: "Different task" }, { acceptanceCriteria: ["Different criterion"] },
        { expectedLatestHumanSeq: 5 },
      ]) {
        const result = yield* reviewCompletionCandidate({
          scope: f.scope, repository: f.repo, executionOwner: owner,
          readHost: () => Effect.succeed(terminalWitness(changes)),
          review: () => Effect.sync(() => { calls++; return objection }),
        })
        expect(result).toEqual({ kind: "blocked", reason: "completion_consent_witness_mismatch" })
      }
      expect(calls).toBe(0)
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toEqual([])
    }))

  it.effect("a newer queued human admission after claim fences even the auditor dispatch", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, executionOwner: owner,
        repository: {
          ...f.repo,
          reserveCompletionReview: (input) => f.repo.reserveCompletionReview(input).pipe(Effect.tap(() =>
            f.db.insert(SessionInputTable).values({
              id: SessionMessage.ID.make("msg_t11_new_queued"), session_id: worker,
              kind: "user", admission_class: "user", delivery: "queue",
              prompt: { text: "Amended task" }, input: { type: "user", prompt: { text: "Amended task" } },
              provenance: { owner: "user", source: "prompt" }, admitted_seq: 6,
            }).run().pipe(Effect.orDie))),
        },
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.sync(() => { calls++; return objection }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_superseded_before_review" })
      expect(calls).toBe(0)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("a queued human amendment between final read and verdict transaction prevents a late objection", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, executionOwner: owner,
        repository: {
          ...f.repo,
          recordDecision: (scope, decision, fence) => Effect.gen(function* () {
            yield* f.db.insert(SessionInputTable).values({
              id: SessionMessage.ID.make("msg_t11_new_queued_at_commit"), session_id: worker,
              kind: "user", admission_class: "user", delivery: "queue",
              prompt: { text: "Amended task" }, input: { type: "user", prompt: { text: "Amended task" } },
              provenance: { owner: "user", source: "prompt" }, admitted_seq: 6,
            }).run().pipe(Effect.orDie)
            return yield* f.repo.recordDecision(scope, decision, fence)
          }),
        },
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.succeed(objection),
      })
      expect(result).toEqual({ kind: "unavailable", reason: "completion_receipt_unknown" })
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("does not invoke a model for a casual or unconsented worker completion", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const witness = terminalWitness({ explicitReviewOptIn: false })
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(witness),
        review: () => Effect.sync(() => { calls++; return objection }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_review_not_opted_in" })
      expect(calls).toBe(0)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
      expect((yield* f.repo.status(f.scope))?.capabilities.completionReview).toBe(false)
    }))

  it.effect("records a single objective-evidenced objection without synthetic continuation or duplicate reviewer calls", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const witness = terminalWitness()
      const input = {
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(witness),
        review: () => Effect.sync(() => { calls++; return objection }),
      }
      const first = yield* reviewCompletionCandidate(input)
      expect(first.kind).toBe("reviewed")
      if (first.kind !== "reviewed") return
      expect(first.objection).toBe(true)
      expect(calls).toBe(1)
      const receipt = yield* f.repo.receipt(f.scope, first.decisionID)
      expect(receipt?.decision.kind).toBe("object_completion")
      expect(receipt?.disposition).toBe("issued")
      const again = yield* reviewCompletionCandidate(input)
      expect(again).toEqual({ kind: "already_reviewed", decisionID: first.decisionID })
      expect(calls).toBe(1)
      expect((yield* f.repo.history(f.scope, 10))).toHaveLength(1)
      // Without a separate trusted continuation admission, an objection is
      // an inspectable report, never authority to run another worker request.
      expect((yield* f.repo.status(f.scope))?.capabilities.completionReview).toBe(false)
    }))

  it.effect("two simultaneous identical candidates launch only ONE auditor review", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const input = {
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.gen(function* () {
          calls++
          return yield* Effect.promise(() => new Promise<typeof objection>((resolve) =>
            setTimeout(() => resolve(objection), 130)))
        }),
      }
      const [left, right] = yield* Effect.all([
        reviewCompletionCandidate(input), reviewCompletionCandidate(input),
      ], { concurrency: 2 })
      expect(calls).toBe(1)
      expect([left.kind, right.kind]).toContain("reviewed")
      expect([left.kind, right.kind]).toContain("unavailable")
      expect((yield* f.repo.history(f.scope, 10))).toHaveLength(1)
    }))

  it.effect("a crashed or unavailable auditor leaves one durable unconfirmed claim and never re-infers", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const input = {
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.gen(function* () {
          calls++
          return yield* Effect.fail(new Error("synthetic-reviewer-disconnect"))
        }),
      }
      const first = yield* reviewCompletionCandidate(input)
      expect(first).toEqual({ kind: "unavailable", reason: "completion_auditor_unavailable" })
      const rows = yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()
      expect(rows).toHaveLength(1)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
      const retry = yield* reviewCompletionCandidate(input)
      expect(retry).toEqual({ kind: "unavailable", reason: "completion_review_reserved_or_unknown" })
      expect(calls).toBe(1)
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toHaveLength(1)
    }))

  it.effect("Stop committed just after claim prevents even starting the auditor request", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const repository = {
        current: f.repo.current, receipt: f.repo.receipt,
        currentCompletionConsent: f.repo.currentCompletionConsent,
        recordDecision: f.repo.recordDecision,
        reserveCompletionReview: (input: Repository.CompletionReviewReservationInput) =>
          f.repo.reserveCompletionReview(input).pipe(Effect.tap(() =>
            f.db.update(SessionExecutionOwnerTable)
              .set({ interrupt_generation: 1, interrupt_reason: "operator", interrupt_requested_at: Date.now() })
              .where(eq(SessionExecutionOwnerTable.session_id, worker)).run().pipe(Effect.orDie),
          )),
      }
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.sync(() => { calls++; return objection }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_superseded_before_review" })
      expect(calls).toBe(0)
      expect(yield* f.db.select().from(SupervisionCompletionReviewClaimTable).all()).toHaveLength(1)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("Goal taking focus just after claim prevents a competing completion auditor request", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let focus: "clear" | "focused" = "clear"
      let calls = 0
      const repository = {
        current: f.repo.current, receipt: f.repo.receipt,
        currentCompletionConsent: f.repo.currentCompletionConsent,
        recordDecision: f.repo.recordDecision,
        reserveCompletionReview: (input: Repository.CompletionReviewReservationInput) =>
          f.repo.reserveCompletionReview(input).pipe(Effect.tap(() =>
            Effect.sync(() => { focus = "focused" as const }))),
      }
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository, executionOwner: owner,
        readHost: () => Effect.sync(() => terminalWitness({ goalFocus: focus })),
        review: () => Effect.sync(() => { calls++; return objection }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_superseded_before_review" })
      expect(calls).toBe(0)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("a completed answer from the old objective is never re-reviewed after user amendment", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      const oldCandidate = terminalWitness()
      yield* f.repo.amendObjective({
        scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision,
      })
      let calls = 0
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(oldCandidate),
        review: () => Effect.sync(() => { calls++; return observation }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_candidate_stale_epoch_or_objective" })
      expect(calls).toBe(0)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("new host evidence permits a fresh review while identical evidence cannot spin", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let witness = terminalWitness()
      let calls = 0
      const input = {
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(witness),
        review: () => Effect.sync(() => { calls++; return observation }),
      }
      const first = yield* reviewCompletionCandidate(input)
      expect(first.kind).toBe("reviewed")
      witness = terminalWitness({ evidenceRefs: ["ev_completed_text", "ev_test_result", "ev_new_independent_test"] })
      const second = yield* reviewCompletionCandidate(input)
      expect(second.kind).toBe("reviewed")
      if (first.kind !== "reviewed" || second.kind !== "reviewed") return
      expect(second.decisionID).not.toBe(first.decisionID)
      expect(calls).toBe(2)
      expect((yield* f.repo.history(f.scope, 10))).toHaveLength(2)
      const third = yield* reviewCompletionCandidate(input)
      expect(third).toEqual({ kind: "already_reviewed", decisionID: second.decisionID })
      expect(calls).toBe(2)
    }))

  it.effect("accepts a read-only observe verdict without calling it independently completed", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.succeed(observation),
      })
      expect(result.kind).toBe("reviewed")
      if (result.kind !== "reviewed") return
      expect(result.objection).toBe(false)
      expect((yield* f.repo.receipt(f.scope, result.decisionID))?.decision.kind).toBe("observe")
      expect((yield* f.repo.status(f.scope))?.capabilities.completionReview).toBe(false)
    }))

  it.effect("drops a review superseded by a human Stop without recording a stale objection", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let witness = terminalWitness()
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(witness),
        review: () => Effect.sync(() => {
          witness = terminalWitness({ userState: "stop_requested" })
          return objection
        }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_superseded_during_review" })
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("operator Stop between final read and SQLite admission cannot persist a late objection", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      const repository = {
        current: f.repo.current, receipt: f.repo.receipt,
        currentCompletionConsent: f.repo.currentCompletionConsent,
        reserveCompletionReview: f.repo.reserveCompletionReview,
        recordDecision: (scope: Supervision.Scope, decision: unknown, fence?: Repository.CompletionReviewFence) =>
          Effect.gen(function* () {
            // Deterministic race: final host read already passed; Stop now
            // wins the durable writer slot just before the record transaction.
            yield* f.db.update(SessionExecutionOwnerTable)
              .set({ interrupt_generation: 1, interrupt_reason: "operator", interrupt_requested_at: Date.now() })
              .where(eq(SessionExecutionOwnerTable.session_id, worker)).run().pipe(Effect.orDie)
            return yield* f.repo.recordDecision(scope, decision, fence)
          }),
      }
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.succeed(objection),
      })
      expect(result).toEqual({ kind: "unavailable", reason: "completion_receipt_unknown" })
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("drops objection when the durable objective revision changes during review", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => f.repo.amendObjective({
          scope: f.scope, key: f.pair.key, expectedRevision: f.pair.revision,
        }).pipe(Effect.as(objection)),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_superseded_during_review" })
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("drops objection when final canonical assistant bytes change during review", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let witness = terminalWitness()
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(witness),
        review: () => Effect.sync(() => {
          witness = terminalWitness({ finalContentDigest: "b".repeat(64) })
          return objection
        }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "completion_superseded_during_review" })
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("never treats an active focused Goal as a CSM completion candidate", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      let calls = 0
      const result = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness({ goalFocus: "focused" })),
        review: () => Effect.sync(() => { calls++; return objection }),
      })
      expect(result).toEqual({ kind: "blocked", reason: "focused_goal_owns_completion" })
      expect(calls).toBe(0)
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))

  it.effect("rejects incomplete evidence, pending host tool calls and untrusted verdict shape", () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const owner = yield* SessionExecutionOwner.Service
      for (const changes of [
        { completeEvidence: false }, { hasPendingHostToolCalls: true },
        { processorResult: "stop" as const }, { acceptanceCriteria: [] },
        { goalAuditReserved: true },
      ]) {
        const result = yield* reviewCompletionCandidate({
          scope: f.scope, repository: f.repo, executionOwner: owner,
          readHost: () => Effect.succeed(terminalWitness(changes)),
          review: () => Effect.die("review must not be called"),
        })
        expect(result.kind).toBe("blocked")
      }
      const forged = yield* reviewCompletionCandidate({
        scope: f.scope, repository: f.repo, executionOwner: owner,
        readHost: () => Effect.succeed(terminalWitness()),
        review: () => Effect.succeed({
          ...objection, anchor: { forged: true },
        }),
      })
      expect(forged).toEqual({ kind: "blocked", reason: "invalid_model_decision_shape" })
      expect(yield* f.repo.history(f.scope, 10)).toEqual([])
    }))
})

