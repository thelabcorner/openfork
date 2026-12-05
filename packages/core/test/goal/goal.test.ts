import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { DateTime, Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { GoalV2 } from "@opencode-ai/core/goal"
import { GoalAutomation } from "@opencode-ai/core/goal/automation"
import { GoalAgent } from "@opencode-ai/core/goal/agent"
import {
  GoalAutomationTable,
  GoalCriterionTable,
  GoalEvidenceTable,
  GoalEventTable,
  GoalFocusTable,
} from "@opencode-ai/core/goal/sql"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { Goal } from "@opencode-ai/schema/goal"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, GoalV2.node, GoalAutomation.node, GoalAgent.node]),
  ),
)

const projectA = ProjectV2.ID.make("goal-project-a")
const projectB = ProjectV2.ID.make("goal-project-b")
const workspaceA = WorkspaceV2.ID.make("wrk_goal_a")
const workspaceA2 = WorkspaceV2.ID.make("wrk_goal_a2")
const sessionA = SessionV2.ID.make("ses_goal_a")
const sessionA2 = SessionV2.ID.make("ses_goal_a2")
const sessionOtherWorkspace = SessionV2.ID.make("ses_goal_other_workspace")
const sessionB = SessionV2.ID.make("ses_goal_b")

const continueAudit = (
  criteria: ReadonlyArray<Goal.Criterion>,
  progressMade = false,
): Extract<GoalAutomation.AuditOutcome, { readonly ok: true }> => ({
  ok: true,
  verdict: {
    decision: "continue",
    rationale: "Concrete Goal work remains.",
    progressMade,
    criteria: criteria.map((criterion) => ({
      criterionID: criterion.id,
      status: "pending",
      evidence: "This acceptance criterion is not yet independently verified.",
    })),
    continuationPrompt: "Continue with the next concrete Goal task and verify it with evidence.",
  },
})

const blockedAudit = (
  criteria: ReadonlyArray<Goal.Criterion>,
  blocker = "A required external decision is unavailable",
): GoalAutomation.AuditOutcome => ({
  ok: true,
  verdict: {
    decision: "blocked",
    rationale: blocker,
    blocker,
    progressMade: false,
    criteria: criteria.map((criterion) => ({
      criterionID: criterion.id,
      status: "pending",
      evidence: "The suspected blocker prevents independent verification.",
    })),
  },
})

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values([
      { id: projectA, worktree: AbsolutePath.make("/goal/project-a"), sandboxes: [] },
      { id: projectB, worktree: AbsolutePath.make("/goal/project-b"), sandboxes: [] },
    ])
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(WorkspaceTable)
    .values([
      { id: workspaceA, type: "local", name: "A", project_id: projectA, time_used: 1 },
      { id: workspaceA2, type: "local", name: "A2", project_id: projectA, time_used: 1 },
    ])
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values([
      sessionRow(sessionA, projectA, workspaceA),
      sessionRow(sessionA2, projectA, workspaceA),
      sessionRow(sessionOtherWorkspace, projectA, workspaceA2),
      sessionRow(sessionB, projectB),
    ])
    .run()
    .pipe(Effect.orDie)
})

function sessionRow(id: SessionV2.ID, projectID: ProjectV2.ID, workspaceID?: WorkspaceV2.ID) {
  return {
    id,
    project_id: projectID,
    workspace_id: workspaceID,
    slug: id,
    directory: projectID === projectA ? "/goal/project-a" : "/goal/project-b",
    title: id,
    version: "test",
  }
}

function createGoal(overrides: Partial<GoalV2.CreateInput> = {}) {
  return GoalV2.Service.use((goals) =>
    goals.create({
      projectID: projectA,
      title: "Ship Goal Mode",
      objective: "Implement Goal Mode without a second runner.",
      constraints: ["Preserve existing Session semantics"],
      criteria: ["Goal state persists", "Lifecycle is verified"],
      ...overrides,
    }),
  )
}

describe("Goal", () => {
  it.effect("creates a Goal from a delegated OXP supervisor instruction and focuses it", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const result = yield* agent.execute(
        sessionA,
        { action: "create", objective: "Ship the OXP-managed release", criteria: ["The release ships"] },
        {
          userMessageID: "oxp-supervisor:ses_goal_a",
          userText: "Ship the OXP-managed release",
          delegated: {
            source: { kind: "oxp.supervisor", actorRef: "oxp:conn_1" },
            instructionText: "Ship the OXP-managed release",
          },
        },
      )
      expect(result.goal.goal.id.startsWith("gol_")).toBe(true)
      expect(result.goal.goal.status).toBe("active")
      expect((yield* goals.focused(sessionA))?.detail.goal.id).toBe(result.goal.goal.id)
      const created = (yield* goals.audit(result.goal.goal.id)).find((item) => item.type === "created")
      // Provenance is the delegated actor, never a fabricated human message.
      expect(created?.payload.sourceMessageID).toBe("oxp:conn_1")
    }),
  )

  it.effect("resumes a blocked focused Goal only for a scoped authenticated supervisor", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const delegated = {
        userMessageID: "oxp-supervisor:ses_goal_a",
        userText: "Resume the focused Goal",
        delegated: {
          source: { kind: "oxp.supervisor" as const, actorRef: "oxp:conn_1" },
          instructionText: "Resume the focused Goal",
        },
      }
      const created = yield* agent.execute(
        sessionA,
        { action: "create", objective: "Test explicit Goal resume" },
        delegated,
      )
      const blocked = yield* goals.transition({
        id: created.goal.goal.id,
        expectedRevision: created.goal.goal.revision,
        action: "block",
        blocker: "Obsolete authorization requirement",
      })
      expect(blocked.goal.status).toBe("blocked")

      const untrusted = yield* agent
        .execute(sessionA, { action: "resume", expectedRevision: blocked.goal.revision })
        .pipe(Effect.exit)
      expect(untrusted._tag).toBe("Failure")
      expect((yield* goals.get(blocked.goal.id)).goal.status).toBe("blocked")

      const resumed = yield* agent.execute(
        sessionA,
        { action: "resume", expectedRevision: blocked.goal.revision },
        delegated,
      )
      expect(resumed.goal.goal.status).toBe("active")
      expect(resumed.goal.goal.blocker).toBeUndefined()
      expect(resumed.goal.goal.objective).toBe("Test explicit Goal resume")

      const stale = yield* agent
        .execute(sessionA, { action: "resume", expectedRevision: blocked.goal.revision }, delegated)
        .pipe(Effect.exit)
      expect(stale._tag).toBe("Failure")
      expect((yield* goals.get(blocked.goal.id)).goal.status).toBe("active")
    }),
  )

  it.effect("creates a Goal from a trusted agent-originated instruction", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const result = yield* agent.execute(
        sessionA,
        { action: "create", objective: "Implement the agent-directed plan" },
        {
          userMessageID: "msg_agent_goal_instruction",
          userText: "Create a Goal to implement the agent-directed plan",
          delegated: {
            source: { kind: "agent", actorRef: "ses_parent_peer", instructionMessageID: "msg_agent_goal_instruction" },
            instructionText: "Create a Goal to implement the agent-directed plan",
          },
        },
      )
      expect(result.goal.goal.id.startsWith("gol_")).toBe(true)
      expect(result.goal.goal.status).toBe("active")
      expect((yield* goals.focused(sessionA))?.detail.goal.id).toBe(result.goal.goal.id)
    }),
  )

  it.effect("rejects delegated Goal creation on a child session (cross-session scoping)", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const child = SessionV2.ID.make("ses_goal_child")
      yield* db
        .insert(SessionTable)
        .values({ ...sessionRow(child, projectA, workspaceA), parent_id: sessionA })
        .run()
        .pipe(Effect.orDie)
      const agent = yield* GoalAgent.Service
      const exit = yield* agent
        .execute(
          child,
          { action: "create", objective: "Child-owned Goal must fail" },
          {
            userMessageID: "oxp-supervisor:ses_goal_child",
            userText: "Child-owned Goal must fail",
            delegated: {
              source: { kind: "oxp.supervisor", actorRef: "oxp:conn_1" },
              instructionText: "Child-owned Goal must fail",
            },
          },
        )
        .pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")
      expect(yield* goals.focused(child)).toBeUndefined()
    }),
  )

  it.effect("rejects a delegated decline and a missing delegated authority", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const declined = yield* agent
        .execute(
          sessionA,
          { action: "create", objective: "Declined delegated Goal" },
          {
            userMessageID: "msg_declined",
            userText: "Do not create a goal",
            delegated: {
              source: { kind: "agent", actorRef: "ses_parent", instructionMessageID: "msg_declined" },
              instructionText: "Do not create a goal",
            },
          },
        )
        .pipe(Effect.exit)
      expect(declined._tag).toBe("Failure")
      expect(yield* (yield* GoalV2.Service).focused(sessionA)).toBeUndefined()
    }),
  )

  it.effect("submits objective-only Goals without model-authored titles or criterion IDs", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const first = yield* agent.submit(
        sessionA,
        { objective: "  Ship the stable renderer  " },
        { userMessageID: "msg_objective_only", userText: "Create a Goal for the stable renderer." },
      )
      expect(first.goal.goal.objective).toBe("Ship the stable renderer")
      expect(first.goal.goal.status).toBe("active")

      const replay = yield* agent.submit(
        sessionA,
        { objective: "Ship the stable renderer" },
        { userMessageID: "msg_objective_retry", userText: "Continue." },
      )
      expect(replay.goal.goal.id).toBe(first.goal.goal.id)

      const unauthorized = yield* agent
        .submit(
          sessionA,
          { objective: "Quietly replace the objective" },
          { userMessageID: "msg_not_update", userText: "Continue working." },
        )
        .pipe(Effect.exit)
      expect(unauthorized._tag).toBe("Failure")

      const updated = yield* agent.submit(
        sessionA,
        { objective: "Ship the stable renderer with verified browser parity" },
        { userMessageID: "msg_objective_update", userText: "Update this Goal to include browser parity." },
      )
      expect(updated.action).toBe("update")
      expect(updated.goal.goal.id).toBe(first.goal.goal.id)
      expect(updated.goal.goal.objective).toBe("Ship the stable renderer with verified browser parity")
    }),
  )

  it.effect("lets the agent create, focus, and start a Goal in response to a user request", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service

      const result = yield* agent.execute(
        sessionA,
        {
          action: "create",
          objective: "Ship agent-assisted Goal setup.",
          criteria: ["The Goal is created from the user's request", "The Goal is focused and active"],
          constraints: ["Do not replace an unrelated focused Goal"],
        },
        {
          userMessageID: "msg_goal_agent_create",
          userText: "Please create a goal for agent-assisted Goal setup and start it.",
        },
      )

      expect(result.goal.goal.projectID).toBe(projectA)
      expect(result.goal.goal.workspaceID).toBe(workspaceA)
      expect(result.goal.goal.status).toBe("active")
      expect(result.goal.criteria).toHaveLength(2)
      expect((yield* goals.focused(sessionA))?.focus.role).toBe("owner")
      const created = (yield* goals.audit(result.goal.goal.id)).find((item) => item.type === "created")
      expect(created?.actor).toBe("agent")
      expect(created?.payload.sourceMessageID).toBe("msg_goal_agent_create")
    }),
  )

  it.effect("creates a Goal from a human @goal mention directive", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const result = yield* agent.execute(
        sessionA,
        {
          action: "create",
          objective: "Implement the plan end to end",
          criteria: ["The plan is implemented end to end"],
        },
        {
          userMessageID: "msg_goal_mention",
          userText: "create a @goal and start working on implementing the plan e2e.",
        },
      )

      expect(result.goal.goal.status).toBe("active")
      const created = (yield* goals.audit(result.goal.goal.id)).find((item) => item.type === "created")
      expect(created?.payload.sourceMessageID).toBe("msg_goal_mention")
    }),
  )

  it.effect("creates and starts a naturally requested Goal without a prewritten criteria list", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const created = yield* agent.execute(
        sessionA,
        { action: "create", title: "Stabilize the renderer" },
        {
          userMessageID: "msg_natural_goal",
          userText: "How about making this a goal? Stabilize the renderer.",
        },
      )

      expect(created.goal.goal.status).toBe("active")
      expect(created.goal.goal.objective).toBe("Stabilize the renderer")
      expect(created.goal.criteria).toEqual([])
      expect((yield* goals.audit(created.goal.goal.id)).find((item) => item.type === "created")?.payload.sourceMessageID)
        .toBe("msg_natural_goal")
    }),
  )

  it.effect("still rejects empty Goal specifications despite human authorization", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const rejected = yield* agent
        .execute(sessionA, { action: "create" }, {
          userMessageID: "msg_goal_without_subject",
          userText: "Create a goal.",
        })
        .pipe(Effect.exit)
      expect(rejected._tag).toBe("Failure")
      expect(yield* (yield* GoalV2.Service).focused(sessionA)).toBeUndefined()
    }),
  )

  it.effect("persists and starts an agent-initiated Goal without explicit user authorization", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const result = yield* agent.submit(sessionA, { objective: "Fix the failing test and verify the repair" },
        { userMessageID: "msg_normal", userText: "Please fix the failing test." }, "msg_agent_tool")
      expect(result.goal.goal.status).toBe("active")
      expect((yield* goals.focused(sessionA))?.detail.goal.id).toBe(result.goal.goal.id)
      expect((yield* goals.audit(result.goal.goal.id)).find((event) => event.type === "created")?.payload.sourceMessageID).toBe("msg_agent_tool")
    }),
  )

  it.effect("creates a real Goal even when the agent has no human provenance", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const result = yield* agent.submit(sessionA, { objective: "Complete the assigned E2E work" }, undefined, "msg_autonomous_agent")
      expect(result.goal.goal.status).toBe("active")
      expect((yield* goals.focused(sessionA))?.detail.goal.id).toBe(result.goal.goal.id)
      expect((yield* goals.audit(result.goal.goal.id)).find((event) => event.type === "created")?.payload.sourceMessageID).toBe("msg_autonomous_agent")
    }),
  )

  it.effect("preserves explicit refusal and draft intent", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const rejected = yield* agent.submit(sessionA, { objective: "Do the work" }, {
        userMessageID: "msg_no_goal", userText: "Do not create a Goal for this.",
      }).pipe(Effect.exit)
      expect(rejected._tag).toBe("Failure")
      expect(yield* goals.focused(sessionA)).toBeUndefined()
      const result = yield* agent.submit(sessionA, { objective: "Do the work" }, {
        userMessageID: "msg_draft", userText: "Create a Goal but don't start it yet.",
      })
      expect(result.goal.goal.status).toBe("draft")
    }),
  )

  it.effect("does not mistake a task about a draft or an unrelated launch for a Goal draft request", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const first = yield* agent.submit(sessionA, { objective: "Prepare and verify the migration draft" }, {
        userMessageID: "msg_draft_document", userText: "Draft the migration plan. Do not start the production server.",
      }, "msg_agent_creation")
      expect(first.goal.goal.status).toBe("active")
    }),
  )

  it.effect("honors explicit draft requests from a trusted agent instruction", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const instruction = "Create a Goal draft for the migration, but don't start it yet."
      const result = yield* agent.submit(sessionA, { objective: "Finish the migration" }, {
        userMessageID: "msg_agent_draft", userText: instruction,
        delegated: {
          source: { kind: "agent", actorRef: "ses_parent", instructionMessageID: "msg_agent_draft" },
          instructionText: instruction,
        },
      })
      expect(result.goal.goal.status).toBe("draft")
    }),
  )

  it.effect("accepts a user confirmation after the agent proposes creating a Goal", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const result = yield* agent.execute(
        sessionA,
        { action: "create", objective: "Stabilize the release", criteria: ["Release checks pass"] },
        {
          userMessageID: "msg_yes",
          userText: "Yes, go ahead.",
          previousAssistantText: "This is multi-step work. Should I create a Goal for the release and start it?",
        },
      )
      expect(result.goal.goal.status).toBe("active")
    }),
  )

  it.effect("reserves auditor_verification evidence for host-owned independent reconciliation", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: created.goal.revision,
        action: "start",
      })

      const forged = yield* goals
        .addEvidence({
          goalID: active.goal.id,
          expectedRevision: active.goal.revision,
          criterionID: active.criteria[0]!.id,
          type: "auditor_verification",
          summary: "worker-authored text must never become independent verification",
          verdict: "passed",
          actor: "agent",
        })
        .pipe(Effect.flip)

      expect(forged._tag).toBe("Goal.ValidationError")
      if (forged._tag === "Goal.ValidationError") expect(forged.reason).toContain("host-owned evidence")
      expect(yield* goals.evidence(active.goal.id)).toHaveLength(0)
    }),
  )

  it.effect("lets an explicit user directive strengthen an active Goal without replacing progress or evidence", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const created = yield* agent.execute(
        sessionA,
        {
          action: "create",
          objective: "Render documents with deterministic visual parity.",
          constraints: ["Keep rendering deterministic"],
          criteria: ["Baseline rendering parity is verified"],
        },
        { userMessageID: "msg_goal_visual_create", userText: "Create a goal for visual rendering parity." },
      )

      const originalCriterion = created.goal.criteria[0]!
      const evidence = yield* goals.addEvidence({
        goalID: created.goal.goal.id,
        expectedRevision: created.goal.goal.revision,
        criterionID: originalCriterion.id,
        type: "visual-regression",
        summary: "Baseline corpus matched.",
        verdict: "passed",
        actor: "agent",
      })
      const afterEvidence = yield* goals.get(created.goal.goal.id)
      const passed = yield* goals.updateCriterion({
        goalID: created.goal.goal.id,
        criterionID: originalCriterion.id,
        expectedRevision: afterEvidence.goal.revision,
        status: "passed",
        actor: "agent",
      })

      const updated = yield* agent.execute(
        sessionA,
        {
          action: "update",
          expectedRevision: passed.goal.revision,
          constraints: ["Keep rendering deterministic", "Exercise multiple independent stress corpuses"],
          criteria: [
            "Baseline rendering parity is verified",
            "Stress-test corpuses cover difficult rendering combinations",
            "Rendered output maintains 1:1 bitmap parity",
          ],
        },
        {
          userMessageID: "msg_goal_visual_update",
          userText:
            "Update the goal and make sure you are doing a bunch of stress-test-corpuses and ensuring 1:1 bitmap parity.",
        },
      )

      expect(updated.goal.criteria.map((item) => item.description)).toEqual([
        "Baseline rendering parity is verified",
        "Stress-test corpuses cover difficult rendering combinations",
        "Rendered output maintains 1:1 bitmap parity",
      ])
      expect(updated.goal.criteria[0]).toMatchObject({ id: originalCriterion.id, status: "passed" })
      expect(updated.goal.goal.constraints).toEqual([
        "Keep rendering deterministic",
        "Exercise multiple independent stress corpuses",
      ])
      expect((yield* goals.evidence(updated.goal.goal.id)).find((item) => item.id === evidence.id)).toMatchObject({
        criterionID: originalCriterion.id,
      })

      const audit = (yield* goals.audit(updated.goal.goal.id))
        .filter((item) => item.type === "specification_updated")
        .at(-1)
      expect(audit).toMatchObject({
        actor: "agent",
        payload: {
          mode: "amend",
          sourceMessageID: "msg_goal_visual_update",
          addedConstraints: 1,
          addedCriteria: 2,
        },
      })

      const retry = yield* agent.execute(
        sessionA,
        {
          action: "update",
          expectedRevision: updated.goal.goal.revision,
          constraints: ["Exercise multiple independent stress corpuses"],
          criteria: ["Rendered output maintains 1:1 bitmap parity"],
        },
        { userMessageID: "msg_goal_visual_update", userText: "Update the goal with those exact requirements." },
      )
      expect(retry.goal.goal.revision).toBe(updated.goal.goal.revision)
      expect(retry.goal.criteria.map((item) => item.id)).toEqual(updated.goal.criteria.map((item) => item.id))
    }),
  )

  it.effect("rejects agent Goal specification edits without a current explicit human update directive", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const created = yield* agent.execute(
        sessionA,
        { action: "create", objective: "Keep the release stable", criteria: ["Release remains stable"] },
        { userMessageID: "msg_goal_stable_create", userText: "Create a goal for release stability." },
      )
      const exit = yield* agent
        .execute(
          sessionA,
          { action: "update", criteria: ["Agent-invented acceptance criterion"] },
          {
            userMessageID: "msg_goal_stable_continue",
            userText: "Continue with the implementation.",
            priorUserTurns: [{ userMessageID: "msg_old_update", userText: "Update the goal if needed." }],
          },
        )
        .pipe(Effect.exit)

      expect(exit._tag).toBe("Failure")
      expect(
        (yield* (yield* GoalV2.Service).get(created.goal.goal.id)).criteria.map((item) => item.description),
      ).toEqual(["Release remains stable"])
    }),
  )

  it.effect("creates from an earlier unrevoked user Goal request and preserves that request as provenance", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const result = yield* agent.execute(
        sessionA,
        { action: "create", objective: "Finish the historical-request refactor", criteria: ["Refactor is complete"] },
        {
          userMessageID: "msg_neutral_followup",
          userText: "Continue.",
          priorUserTurns: [
            {
              userMessageID: "msg_historical_goal_request",
              userText: "Set a Goal for this refactor and keep working until it is done.",
            },
          ],
        },
      )

      expect(result.goal.goal.status).toBe("active")
      const created = (yield* goals.audit(result.goal.goal.id)).find((item) => item.type === "created")
      expect(created?.payload.sourceMessageID).toBe("msg_historical_goal_request")
    }),
  )

  it.effect("keeps an agent-created Goal as a draft when the user explicitly says not to start it", () =>
    Effect.gen(function* () {
      yield* setup
      const result = yield* (yield* GoalAgent.Service).execute(
        sessionA,
        {
          action: "create",
          objective: "Prepare the migration plan",
          criteria: ["The migration plan is complete"],
          // Even a mistaken model-supplied true cannot override the user's no-start instruction.
          start: true,
        },
        {
          userMessageID: "msg_goal_draft",
          userText: "Create a Goal draft for the migration plan, but don't start it yet.",
        },
      )
      expect(result.goal.goal.status).toBe("draft")
      expect((yield* (yield* GoalV2.Service).focused(sessionA))?.detail.goal.id).toBe(result.goal.goal.id)
    }),
  )

  it.effect("does not replace a different focused Goal implicitly and keeps same-objective creation idempotent", () =>
    Effect.gen(function* () {
      yield* setup
      const agent = yield* GoalAgent.Service
      const provenance = {
        userMessageID: "msg_goal_retry",
        userText: "Create a goal for shipping the release.",
      }
      const first = yield* agent.execute(
        sessionA,
        { action: "create", objective: "Ship the release", criteria: ["Release shipped"] },
        provenance,
      )
      const retry = yield* agent.execute(
        sessionA,
        { action: "create", objective: "Ship the release", criteria: ["Release shipped"] },
        provenance,
      )
      expect(retry.goal.goal.id).toBe(first.goal.goal.id)

      const rejected = yield* agent
        .execute(
          sessionA,
          { action: "create", objective: "Different Goal", criteria: ["Different work complete"] },
          { userMessageID: "msg_goal_different", userText: "Create a goal for different work." },
        )
        .pipe(Effect.exit)
      expect(rejected._tag).toBe("Failure")
      expect((yield* (yield* GoalV2.Service).focused(sessionA))?.detail.goal.id).toBe(first.goal.goal.id)
    }),
  )

  it.effect("creates durable normalized Goal state and emits a creation event", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const events = yield* EventV2.Service
      const published: EventV2.Payload[] = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type === GoalV2.Event.Created.type) published.push(event)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)

      const created = yield* goals.create({
        projectID: projectA,
        workspaceID: workspaceA,
        title: "  Goal title  ",
        objective: "  Durable objective  ",
        constraints: ["  No runner fork  "],
        criteria: ["  Tests pass  ", " State survives restart "],
      })

      expect(created.goal).toMatchObject({
        projectID: projectA,
        workspaceID: workspaceA,
        title: "Goal title",
        objective: "Durable objective",
        constraints: ["No runner fork"],
        status: "draft",
        revision: 0,
      })
      expect(created.criteria.map((item) => item.description)).toEqual(["Tests pass", "State survives restart"])
      expect((yield* goals.get(created.goal.id)).goal.id).toBe(created.goal.id)
      expect((yield* goals.list({ projectID: projectA })).map((item) => item.id)).toContain(created.goal.id)
      expect(published).toHaveLength(1)
      expect(published[0]?.data).toMatchObject({ goalID: created.goal.id })
      expect((yield* goals.audit(created.goal.id)).map((event) => [event.seq, event.type])).toEqual([[0, "created"]])
    }),
  )

  it.effect("starts a Goal with no acceptance criteria", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal({ criteria: [] })
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      expect(active.goal.status).toBe("active")
      expect(active.criteria).toEqual([])
      expect((yield* goals.get(created.goal.id)).goal).toMatchObject({ status: "active", revision: 1 })
      expect(yield* goals.audit(created.goal.id)).toHaveLength(2)
    }),
  )

  it.effect("independently completes objective-only Goals without criterion IDs", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal({ criteria: [] })
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      const reviewed = yield* goals.reconcileAuditorVerdict({
        goalID: active.goal.id,
        expectedRevision: active.goal.revision,
        verdict: {
          decision: "complete",
          rationale: "The complete objective has independent evidence from host-observed execution.",
          progressMade: true,
        },
      })
      expect(reviewed.completed).toBe(true)
      expect(reviewed.detail.goal.status).toBe("completed")
      expect(reviewed.detail.criteria).toEqual([])
      expect((yield* goals.audit(active.goal.id)).find((entry) => entry.type === "audited")?.actor).toBe("auditor")
    }),
  )

  it.effect("completes legacy Goals without fabricating criterion passes or IDs", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      expect(created.criteria).toHaveLength(2)
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      const reviewed = yield* goals.reconcileAuditorVerdict({
        goalID: active.goal.id,
        expectedRevision: active.goal.revision,
        verdict: {
          decision: "complete",
          rationale: "Host-verified completed objective.",
          progressMade: true,
        },
      })
      expect(reviewed.completed).toBe(true)
      expect(reviewed.detail.goal.status).toBe("completed")
      expect(reviewed.detail.criteria.map((criterion) => criterion.status)).toEqual(["pending", "pending"])
      expect(yield* goals.evidence(created.goal.id)).toHaveLength(0)
      const audit = yield* goals.audit(created.goal.id)
      const verdict = audit.find((entry) => entry.type === "audited")
      expect(verdict?.payload).toMatchObject({ decision: "complete", rationale: "Host-verified completed objective." })
      expect(verdict?.payload.criteria).toBeUndefined()
    }),
  )

  it.effect("uses SQL CAS revisions to reject stale writers", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const updated = yield* goals.update({ id: created.goal.id, expectedRevision: 0, title: "Writer one" })
      expect(updated.goal).toMatchObject({ title: "Writer one", revision: 1 })

      const stale = yield* goals
        .update({ id: created.goal.id, expectedRevision: 0, title: "Writer two" })
        .pipe(Effect.flip)
      expect(stale).toMatchObject({
        _tag: "Goal.StaleRevisionError",
        goalID: created.goal.id,
        expectedRevision: 0,
        actualRevision: 1,
      })
      expect((yield* goals.get(created.goal.id)).goal.title).toBe("Writer one")
    }),
  )

  it.effect("cannot complete without verification and passed criteria", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      expect(active.goal.status).toBe("active")

      const illegal = yield* goals
        .transition({ id: created.goal.id, expectedRevision: 1, action: "verification_pass" })
        .pipe(Effect.flip)
      expect(illegal._tag).toBe("Goal.InvalidTransitionError")

      const verifying = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: 1,
        action: "request_verification",
      })
      expect(verifying.goal.status).toBe("verifying")
      const incomplete = yield* goals
        .transition({ id: created.goal.id, expectedRevision: 2, action: "verification_pass" })
        .pipe(Effect.flip)
      expect(incomplete._tag).toBe("Goal.ValidationError")
      expect((yield* goals.get(created.goal.id)).goal).toMatchObject({ status: "verifying", revision: 2 })

      yield* db
        .update(GoalCriterionTable)
        .set({ status: "passed" })
        .where(eq(GoalCriterionTable.goal_id, created.goal.id))
        .run()
        .pipe(Effect.orDie)

      const noEvidence = yield* goals
        .transition({
          id: created.goal.id,
          expectedRevision: 2,
          action: "verification_pass",
          actor: "system",
        })
        .pipe(Effect.flip)
      expect(noEvidence._tag).toBe("Goal.ValidationError")

      let revision = 2
      for (const criterion of created.criteria) {
        yield* goals.addEvidence({
          goalID: created.goal.id,
          expectedRevision: revision,
          criterionID: criterion.id,
          type: "test",
          summary: `Verified ${criterion.description}`,
          verdict: "passed",
          actor: "system",
        })
        revision++
      }
      const completed = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: revision,
        action: "verification_pass",
        actor: "system",
      })
      expect(completed.goal.status).toBe("completed")
      expect(completed.goal.time.completed).toBeDefined()
      expect(
        (yield* goals
          .transition({ id: created.goal.id, expectedRevision: completed.goal.revision, action: "cancel" })
          .pipe(Effect.flip))._tag,
      ).toBe("Goal.InvalidTransitionError")
    }),
  )

  it.effect("revises a blocked Goal blocker without reactivating the release or losing its audit revision", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const agent = yield* GoalAgent.Service
      const created = yield* createGoal()
      yield* goals.focus({ goalID: created.goal.id, sessionID: sessionA })
      const active = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: created.goal.revision,
        action: "start",
      })
      const blocked = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: active.goal.revision,
        action: "block",
        blocker: "Original outdated blocker",
      })
      const unversioned = yield* agent.execute(sessionA, {
        action: "block",
        blocker: "Unversioned blocker correction must be refused",
      }).pipe(Effect.flip)
      expect(unversioned._tag).toBe("Goal.ValidationError")
      expect((yield* goals.get(created.goal.id)).goal).toMatchObject({
        status: "blocked",
        blocker: "Original outdated blocker",
        revision: blocked.goal.revision,
      })
      const corrected = (yield* agent.execute(sessionA, {
        action: "block",
        expectedRevision: blocked.goal.revision,
        blocker: "Updated release owner decision still outstanding",
      })).goal
      expect(corrected.goal).toMatchObject({
        status: "blocked",
        blocker: "Updated release owner decision still outstanding",
        revision: blocked.goal.revision + 1,
      })
      expect((yield* goals.get(created.goal.id)).goal.status).toBe("blocked")
      const audit = yield* goals.audit(created.goal.id)
      expect(audit.at(-1)).toMatchObject({
        type: "transitioned",
        payload: {
          from: "blocked",
          to: "blocked",
          action: "block",
          revision: corrected.goal.revision,
        },
      })

      // An old revision may not overwrite a newer correction or cause a
      // blocked -> active transition. Never assume a lost reply means rollback.
      const stale = yield* agent.execute(sessionA, {
        action: "block",
        expectedRevision: blocked.goal.revision,
        blocker: "Stale blocker that must not be persisted",
      }).pipe(Effect.flip)
      expect(stale._tag).toBe("Goal.StaleRevisionError")
      expect((yield* goals.get(created.goal.id)).goal.blocker)
        .toBe("Updated release owner decision still outstanding")
      expect((yield* goals.audit(created.goal.id))).toHaveLength(audit.length)
    }),
  )

  it.effect("external Goal.block rejects a rehomed native Session after preflight while preserving blocked revision and audit", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      yield* goals.focus({ goalID: created.goal.id, sessionID: sessionA })
      const active = yield* goals.transition({
        id: created.goal.id, expectedRevision: created.goal.revision, action: "start",
      })
      const blocked = yield* goals.transition({
        id: created.goal.id, expectedRevision: active.goal.revision,
        action: "block", blocker: "Requires external operator approval",
      })
      const nativeSession = yield* db.select().from(SessionTable)
        .where(eq(SessionTable.id, sessionA)).get().pipe(Effect.orDie)
      expect(nativeSession).toBeDefined()
      const owner = {
        sessionID: sessionA,
        projectID: nativeSession!.project_id,
        directory: nativeSession!.directory,
        workspaceID: nativeSession!.workspace_id ?? undefined,
        parentID: nativeSession!.parent_id ?? undefined,
        createdAt: nativeSession!.time_created,
      }
      const beforeAudit = yield* goals.audit(created.goal.id)
      // This is the exact gap between an earlier OXP Session commitGuard()
      // and the native Goal.transition BEGIN IMMEDIATE SQL callback. A live
      // approved root grant from before the rehome is no longer valid
      // authorization for writes addressed by this Session.
      yield* db.update(SessionTable).set({ directory: "/goal/foreign-rehome" })
        .where(eq(SessionTable.id, sessionA)).run().pipe(Effect.orDie)
      const outcome = yield* Effect.exit(goals.transition({
        id: created.goal.id,
        expectedRevision: blocked.goal.revision,
        action: "block",
        blocker: "UNAUTHORIZED release blocker overwrite",
        expectedOwner: owner,
      }))
      expect(Exit.isFailure(outcome)).toBe(true)
      if (Exit.isFailure(outcome)) {
        expect(outcome.cause.toString()).toContain("Goal.OwnerChangedError")
      }
      expect((yield* goals.get(created.goal.id)).goal).toMatchObject({
        revision: blocked.goal.revision,
        blocker: "Requires external operator approval",
        status: "blocked",
      })
      expect(yield* goals.audit(created.goal.id)).toEqual(beforeAudit)
    }),
  )

  it.effect("authenticated delegated GoalAgent.block carries external owner to the native writer instead of trusting a stale preflight", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const agent = yield* GoalAgent.Service
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      yield* goals.focus({ goalID: created.goal.id, sessionID: sessionA })
      const active = yield* goals.transition({
        id: created.goal.id, expectedRevision: created.goal.revision, action: "start",
      })
      const blocked = yield* goals.transition({
        id: created.goal.id, expectedRevision: active.goal.revision,
        action: "block", blocker: "Release remains awaiting approval",
      })
      const original = yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionA)).get().pipe(Effect.orDie)
      const expectedOwner: GoalV2.TransitionOwner = {
        sessionID: sessionA, projectID: original!.project_id, directory: original!.directory,
        workspaceID: original!.workspace_id ?? undefined, parentID: original!.parent_id ?? undefined,
        createdAt: original!.time_created,
      }
      const auditBefore = yield* goals.audit(created.goal.id)
      // OXP commitGuard may have succeeded on the original directory. Native
      // GoalAgent must not simply discard the attested owner identity.
      yield* db.update(SessionTable).set({ time_created: original!.time_created + 1 })
        .where(eq(SessionTable.id, sessionA)).run().pipe(Effect.orDie)
      const result = yield* Effect.exit(agent.execute(
        sessionA,
        { action: "block", expectedRevision: blocked.goal.revision, blocker: "Must be denied" },
        undefined, undefined, expectedOwner,
      ))
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(result.cause.toString()).toContain("Goal.OwnerChangedError")
      expect((yield* goals.get(created.goal.id)).goal).toMatchObject({
        status: "blocked", blocker: "Release remains awaiting approval",
        revision: blocked.goal.revision,
      })
      expect(yield* goals.audit(created.goal.id)).toEqual(auditBefore)
    }),
  )

  it.effect("native Goal writer accepts a matching owner then refuses the same revision after Goal focus is replaced", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const first = yield* createGoal()
      yield* goals.focus({ goalID: first.goal.id, sessionID: sessionA })
      const active = yield* goals.transition({
        id: first.goal.id, expectedRevision: first.goal.revision, action: "start",
      })
      const blocked = yield* goals.transition({
        id: first.goal.id, expectedRevision: active.goal.revision,
        action: "block", blocker: "Original signed release block",
      })
      const session = yield* db.select().from(SessionTable)
        .where(eq(SessionTable.id, sessionA)).get().pipe(Effect.orDie)
      const owner: GoalV2.TransitionOwner = {
        sessionID: sessionA, projectID: session!.project_id, directory: session!.directory,
        workspaceID: session!.workspace_id ?? undefined,
        parentID: session!.parent_id ?? undefined, createdAt: session!.time_created,
      }
      const corrected = yield* goals.transition({
        id: first.goal.id, expectedRevision: blocked.goal.revision,
        action: "block", blocker: "Corrected: signed release still blocked",
        expectedOwner: owner,
      })
      expect(corrected.goal).toMatchObject({
        status: "blocked", revision: blocked.goal.revision + 1,
        blocker: "Corrected: signed release still blocked",
      })
      const auditBefore = yield* goals.audit(first.goal.id)
      const second = yield* createGoal({
        objective: "Another focused Goal now owns this Session",
      })
      yield* goals.focus({ goalID: second.goal.id, sessionID: sessionA })
      // Rebinding the Session legitimately appends an "unfocused" audit row
      // to the old Goal. Compare only against the resulting durable baseline:
      // the later rejected stale mutation must append NOTHING.
      const auditAfterFocus = yield* goals.audit(first.goal.id)
      expect(auditAfterFocus).toHaveLength(auditBefore.length + 1)
      const denied = yield* Effect.exit(goals.transition({
        id: first.goal.id, expectedRevision: corrected.goal.revision,
        action: "block", blocker: "Stale focus must not mutate release",
        expectedOwner: owner,
      }))
      expect(Exit.isFailure(denied)).toBe(true)
      if (Exit.isFailure(denied)) expect(denied.cause.toString()).toContain("Goal.OwnerChangedError")
      expect((yield* goals.get(first.goal.id)).goal).toMatchObject({
        status: "blocked", revision: corrected.goal.revision,
        blocker: "Corrected: signed release still blocked",
      })
      expect(yield* goals.audit(first.goal.id)).toEqual(auditAfterFocus)
    }),
  )

  it.effect("12 concurrent owner-fenced Goal corrections admit one CAS winner and reject all writes after native rehome", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      yield* goals.focus({ goalID: created.goal.id, sessionID: sessionA })
      const active = yield* goals.transition({
        id: created.goal.id, expectedRevision: created.goal.revision, action: "start",
      })
      const blocked = yield* goals.transition({
        id: created.goal.id, expectedRevision: active.goal.revision,
        action: "block", blocker: "Operator approval still absent",
      })
      const row = yield* db.select().from(SessionTable)
        .where(eq(SessionTable.id, sessionA)).get().pipe(Effect.orDie)
      const expectedOwner: GoalV2.TransitionOwner = {
        sessionID: sessionA, projectID: row!.project_id, directory: row!.directory,
        workspaceID: row!.workspace_id ?? undefined,
        parentID: row!.parent_id ?? undefined, createdAt: row!.time_created,
      }
      const before = yield* Effect.all(Array.from({ length: 12 }, (_, index) =>
        Effect.exit(goals.transition({
          id: created.goal.id,
          expectedRevision: blocked.goal.revision,
          action: "block",
          blocker: `Concurrent revision winner candidate ${index}`,
          expectedOwner,
        }))), { concurrency: 12 })
      expect(before.filter(Exit.isSuccess)).toHaveLength(1)
      const rejected = before.filter(Exit.isFailure)
      expect(rejected).toHaveLength(11)
      expect(rejected.every((x) => x.cause.toString().includes("Goal.StaleRevisionError"))).toBe(true)
      const committed = (yield* goals.get(created.goal.id)).goal
      expect(committed).toMatchObject({
        status: "blocked", revision: blocked.goal.revision + 1,
      })
      const audit = yield* goals.audit(created.goal.id)
      expect(audit.at(-1)).toMatchObject({
        type: "transitioned", payload: { action: "block", revision: committed.revision },
      })
      // The previously bound Session owner moves after all twelve source
      // preflight claims. The next twelve stale-owner requests MUST NOT
      // obtain a new release or audit entry even if their Goal CAS is current.
      yield* db.update(SessionTable).set({ directory: "/goal/rehome-after-preflight" })
        .where(eq(SessionTable.id, sessionA)).run().pipe(Effect.orDie)
      const after = yield* Effect.all(Array.from({ length: 12 }, (_, index) =>
        Effect.exit(goals.transition({
          id: created.goal.id,
          expectedRevision: committed.revision,
          action: "block",
          blocker: `Unauthorized correction ${index}`,
          expectedOwner,
        }))), { concurrency: 12 })
      expect(after.filter(Exit.isFailure)).toHaveLength(12)
      expect(after.every((x) => Exit.isFailure(x) &&
        x.cause.toString().includes("Goal.OwnerChangedError"))).toBe(true)
      expect((yield* goals.get(created.goal.id)).goal).toMatchObject({
        status: "blocked", revision: committed.revision, blocker: committed.blocker,
      })
      expect(yield* goals.audit(created.goal.id)).toEqual(audit)
    }),
  )

  it.effect("serializes 12 blocked blocker corrections with one revision winner and no release", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: created.goal.revision,
        action: "start",
      })
      const blocked = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: active.goal.revision,
        action: "block",
        blocker: "Outstanding release decision",
      })
      const results = yield* Effect.all(
        Array.from({ length: 12 }, (_, index) =>
          goals.transition({
            id: created.goal.id,
            expectedRevision: blocked.goal.revision,
            action: "block",
            blocker: `Corrected blocker candidate ${index}`,
          }).pipe(
            Effect.map(() => ({ kind: "committed" as const })),
            Effect.catch((error) => Effect.succeed({ kind: "rejected" as const, error })),
          )),
        { concurrency: 12 },
      )
      const winners = results.filter((result) => result.kind === "committed")
      const losers = results.filter((result) => result.kind === "rejected")
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(11)
      expect(losers.every((result) => result.kind === "rejected" && result.error._tag === "Goal.StaleRevisionError")).toBe(true)
      const finalGoal = (yield* goals.get(created.goal.id)).goal
      expect(finalGoal.status).toBe("blocked")
      expect(finalGoal.revision).toBe(blocked.goal.revision + 1)
      expect(finalGoal.blocker?.startsWith("Corrected blocker candidate ")).toBe(true)
      const audit = yield* goals.audit(created.goal.id)
      expect(audit).toHaveLength(4) // created, started, blocked, one correction
      expect(audit.at(-1)).toMatchObject({
        type: "transitioned",
        payload: { from: "blocked", to: "blocked", action: "block" },
      })
    }),
  )

  it.effect("blocks with an explicit reason, resumes cleanly, and retains cancellation history", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      const noReason = yield* goals
        .transition({ id: created.goal.id, expectedRevision: active.goal.revision, action: "block" })
        .pipe(Effect.flip)
      expect(noReason._tag).toBe("Goal.ValidationError")

      const blocked = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: active.goal.revision,
        action: "block",
        blocker: "Need a user decision",
      })
      expect(blocked.goal).toMatchObject({ status: "blocked", blocker: "Need a user decision" })
      const resumed = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: blocked.goal.revision,
        action: "resume",
      })
      expect(resumed.goal).toMatchObject({ status: "active", blocker: undefined })

      yield* db
        .insert(GoalEvidenceTable)
        .values({
          id: Goal.EvidenceID.create(),
          goal_id: created.goal.id,
          type: "test",
          summary: "Evidence before cancellation",
        })
        .run()
        .pipe(Effect.orDie)
      const cancelled = yield* goals.transition({
        id: created.goal.id,
        expectedRevision: resumed.goal.revision,
        action: "cancel",
      })
      expect(cancelled.goal.status).toBe("cancelled")
      expect(cancelled.criteria).toHaveLength(2)
      expect(
        yield* db
          .select()
          .from(GoalEvidenceTable)
          .where(eq(GoalEvidenceTable.goal_id, created.goal.id))
          .all()
          .pipe(Effect.orDie),
      ).toHaveLength(1)
      expect((yield* goals.audit(created.goal.id)).map((event) => event.type)).toEqual([
        "created",
        "transitioned",
        "transitioned",
        "transitioned",
        "transitioned",
      ])
    }),
  )

  it.effect("reactivates a focused blocked Goal on genuine user input semantics without touching paused Goals", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const blocked = yield* goals.transition({
        id: active.goal.id,
        expectedRevision: active.goal.revision,
        action: "block",
        blocker: "Need new user input",
      })

      expect(yield* goals.reactivateBlockedForSession(sessionA)).toBe(true)
      const reopened = yield* goals.get(created.goal.id)
      expect(reopened.goal).toMatchObject({ status: "active", blocker: undefined })
      expect(yield* goals.reactivateBlockedForSession(sessionA)).toBe(false)

      const paused = yield* goals.transition({
        id: reopened.goal.id,
        expectedRevision: reopened.goal.revision,
        action: "pause",
      })
      expect(yield* goals.reactivateBlockedForSession(sessionA)).toBe(false)
      expect((yield* goals.get(created.goal.id)).goal.status).toBe("paused")

      const audit = yield* goals.audit(created.goal.id)
      expect(audit.at(-2)?.payload).toMatchObject({
        from: "blocked",
        to: "active",
        action: "resume",
        source: "user_prompt",
      })
      expect(paused.goal.status).toBe("paused")
    }),
  )

  it.effect("enforces one focused Goal per Session while allowing one Goal across Sessions", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const first = yield* createGoal({ title: "First" })
      const second = yield* createGoal({ title: "Second" })

      yield* goals.focus({ goalID: first.goal.id, sessionID: sessionA })
      yield* goals.focus({ goalID: first.goal.id, sessionID: sessionA2, role: "worker" })
      expect((yield* goals.focuses(first.goal.id)).map((focus) => focus.sessionID)).toEqual([sessionA, sessionA2])

      yield* goals.focus({ goalID: second.goal.id, sessionID: sessionA })
      expect((yield* goals.focused(sessionA))?.detail.goal.id).toBe(second.goal.id)
      expect((yield* goals.focuses(first.goal.id)).map((focus) => focus.sessionID)).toEqual([sessionA2])
      expect((yield* goals.audit(first.goal.id)).map((event) => event.type)).toContain("unfocused")
    }),
  )

  it.effect("treats repeated criterion bookkeeping as idempotent instead of fake progress", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      const criterion = active.criteria[0]!

      const sameCriterion = yield* goals.updateCriterion({
        goalID: active.goal.id,
        criterionID: criterion.id,
        expectedRevision: active.goal.revision,
        status: criterion.status,
        actor: "agent",
      })
      expect(sameCriterion.goal.revision).toBe(active.goal.revision)
      expect((yield* goals.audit(active.goal.id)).filter((event) => event.type === "criterion_updated")).toHaveLength(
        0,
      )
    }),
  )

  it.effect("optimistic focus fences never overwrite or clear a concurrently changed Session focus", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const first = yield* createGoal({ title: "First" })
      const second = yield* createGoal({ title: "Second" })

      yield* goals.focus({
        goalID: first.goal.id,
        sessionID: sessionA,
        expectedCurrentGoalID: null,
      })
      expect((yield* goals.focused(sessionA))?.detail.goal.id).toBe(first.goal.id)

      const staleVacant = yield* goals
        .focus({
          goalID: second.goal.id,
          sessionID: sessionA,
          expectedCurrentGoalID: null,
        })
        .pipe(Effect.flip)
      expect(staleVacant).toMatchObject({ _tag: "Goal.ValidationError" })
      expect((yield* goals.focused(sessionA))?.detail.goal.id).toBe(first.goal.id)

      expect(
        yield* goals.unfocusExpected({
          sessionID: sessionA,
          goalID: second.goal.id,
        }),
      ).toBe(false)
      expect((yield* goals.focused(sessionA))?.detail.goal.id).toBe(first.goal.id)

      expect(
        yield* goals.unfocusExpected({
          sessionID: sessionA,
          goalID: first.goal.id,
        }),
      ).toBe(true)
      expect(yield* goals.focused(sessionA)).toBeUndefined()

      yield* goals.focus({
        goalID: second.goal.id,
        sessionID: sessionA,
        expectedCurrentGoalID: null,
      })
      const staleExpected = yield* goals
        .focus({
          goalID: first.goal.id,
          sessionID: sessionA,
          expectedCurrentGoalID: first.goal.id,
        })
        .pipe(Effect.flip)
      expect(staleExpected).toMatchObject({ _tag: "Goal.ValidationError" })
      expect((yield* goals.focused(sessionA))?.detail.goal.id).toBe(second.goal.id)
    }),
  )

  it.effect("rejects every protected special-agent Session from Goal focus roles", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const kinds = ["goal_auditor", "goal_revisor", "prompt_revisor", "session_title", "spad_auditor"] as const

      for (const [index, kind] of kinds.entries()) {
        const id = SessionV2.ID.make(`ses_goal_special_${index}`)
        yield* db
          .insert(SessionTable)
          .values({
            ...sessionRow(id, projectA, workspaceA),
            parent_id: sessionA,
            metadata: {
              specialAgent: kind,
              specialAgentOwnerKind: "session",
              specialAgentOwnerID: sessionA,
            },
          })
          .run()
          .pipe(Effect.orDie)

        for (const role of ["owner", "worker", "verifier"] as const) {
          const error = yield* goals.focus({ goalID: created.goal.id, sessionID: id, role }).pipe(Effect.flip)
          expect(error._tag).toBe("Goal.ValidationError")
          if (error._tag === "Goal.ValidationError") expect(error.reason).toContain("Special-agent Sessions")
        }
      }
    }),
  )

  it.effect("rejects cross-project and cross-workspace focus bindings", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const projectGoal = yield* createGoal()
      const workspaceGoal = yield* createGoal({ workspaceID: workspaceA })

      const crossProject = yield* goals.focus({ goalID: projectGoal.goal.id, sessionID: sessionB }).pipe(Effect.flip)
      expect(crossProject._tag).toBe("Goal.ValidationError")
      const crossWorkspace = yield* goals
        .focus({ goalID: workspaceGoal.goal.id, sessionID: sessionOtherWorkspace })
        .pipe(Effect.flip)
      expect(crossWorkspace._tag).toBe("Goal.ValidationError")
    }),
  )

  it.effect("survives Session deletion while focus and historical rows are cleaned safely", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      yield* goals.focus({ goalID: created.goal.id, sessionID: sessionA })

      yield* db.delete(SessionTable).where(eq(SessionTable.id, sessionA)).run().pipe(Effect.orDie)

      expect(yield* goals.focused(sessionA)).toBeUndefined()
      expect(
        yield* db.select().from(GoalFocusTable).where(eq(GoalFocusTable.session_id, sessionA)).get().pipe(Effect.orDie),
      ).toBeUndefined()
      expect((yield* goals.get(created.goal.id)).goal.id).toBe(created.goal.id)
    }),
  )
})

describe("Goal automation reservations", () => {
  it.effect("audits every focused runnable Goal", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service

      expect(yield* automation.shouldAudit(sessionA)).toBe(false)

      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      expect(yield* automation.shouldAudit(sessionA)).toBe(true)

      const verifying = yield* goals.transition({
        id: active.goal.id,
        expectedRevision: active.goal.revision,
        action: "request_verification",
      })
      expect(yield* automation.shouldAudit(sessionA)).toBe(true)

      const activeAgain = yield* goals.transition({
        id: verifying.goal.id,
        expectedRevision: verifying.goal.revision,
        action: "verification_fail",
      })
      yield* goals.transition({
        id: activeAgain.goal.id,
        expectedRevision: activeAgain.goal.revision,
        action: "block",
        blocker: "test blocker",
      })
      expect(yield* automation.shouldAudit(sessionA)).toBe(false)
    }),
  )

  it.effect("treats an explicit audit request as an immediate Goal Mode audit, not a separate mode", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service

      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      expect(yield* automation.shouldAudit(sessionA)).toBe(true)
      expect(yield* automation.requestAudit(sessionA)).toMatchObject({ phase: "audit_requested" })

      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const started = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })
      expect(started).toMatchObject({
        phase: "auditing",
        auditorSessionID,
      })
      if (started?.phase !== "auditing") return
      yield* automation.endAudit({
        sessionID: sessionA, auditorSessionID, auditStartedAt: DateTime.toEpochMillis(started.since),
      })

      const decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        audit: continueAudit(active.criteria, true),
      })
      expect(decision).toMatchObject({ continue: true, reason: "goal_mode" })
      expect(decision.reservation).toBeDefined()
      expect((yield* goals.get(active.goal.id)).goal).toMatchObject({ status: "active", auditorRuns: 1 })
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "continuation_pending" })
    }),
  )

  it.effect("settles Goal Mode immediately when the independent auditor proves a real blocker", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        audit: blockedAudit(active.criteria, "Need a user-provided credential"),
      })

      expect(decision).toMatchObject({ continue: false, reason: "auditor_blocked" })
      expect(decision.reservation).toBeUndefined()
      expect((yield* goals.get(created.goal.id)).goal).toMatchObject({
        status: "blocked",
        blocker: "Need a user-provided credential",
      })
      expect(yield* automation.runtime(sessionA)).toBeUndefined()
    }),
  )

  it.effect("keeps AUDIT ERROR visible and durably retryable when an explicit Goal Mode audit fails", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const requested = yield* automation.requestAudit(sessionA)
      expect(requested?.phase).toBe("audit_requested")
      yield* automation.failAudit({ sessionID: sessionA, error: "provider timeout" })

      expect(yield* automation.runtime(sessionA)).toMatchObject({
        phase: "audit_error",
        error: "provider timeout",
      })
      const pending = yield* automation.runtime(sessionA)
      if (pending?.phase === "audit_error") expect(pending.retryAt).toBeDefined()
      expect((yield* goals.get(active.goal.id)).goal).toMatchObject({ status: "active" })
    }),
  )

  it.effect("repeated manual audit retries preserve a completed worker reservation and its User frontier", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const first = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        sourceMessageID: "msg_completed_worker_before_retry",
        audit: continueAudit(active.criteria, true),
      })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed?.id).toBe(first.reservation?.id)
      if (!claimed) return
      const auditorSessionID = yield* goals.auditorSession({
        parentSessionID: sessionA, goalID: active.goal.id,
      })
      let running = yield* automation.beginAudit({
        sessionID: sessionA, auditorSessionID, reservationID: claimed.id,
      })
      expect(running?.phase).toBe("auditing")
      if (running?.phase !== "auditing") return

      for (let attempt = 0; attempt < 2; attempt++) {
        expect(yield* automation.afterTurn({
          sessionID: sessionA,
          origin: "automatic",
          reservationID: claimed.id,
          requireAuditCursor: true,
          audit: {
            ok: false,
            error: "Invalid audit_verdict payload: missing continuationPrompt",
            retryable: true,
            auditorSessionID,
            auditStartedAt: DateTime.toEpochMillis(running.since),
          },
        })).toMatchObject({ continue: false, reason: "audit_retry_scheduled" })
        expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "audit_error" })

        // Both the first Retry click and a repeated click must be safe.
        expect(yield* automation.requestAudit(sessionA)).toMatchObject({ phase: "audit_requested" })
        expect(yield* automation.requestAudit(sessionA)).toMatchObject({ phase: "audit_requested" })
        const row = yield* db.select().from(GoalAutomationTable)
          .where(eq(GoalAutomationTable.session_id, sessionA)).get()
        expect(row?.reservation_id).toBe(claimed.id)
        expect(row?.continuation_source_message_id).toBe("msg_completed_worker_before_retry")
        expect(row?.reservation_owner).toBeNull()
        expect(row?.audit_retry_count).toBe(0)
        expect(yield* automation.pendingSessions()).not.toContain(sessionA)
        const recovery = yield* automation.claimAuditRecovery(sessionA)
        expect(recovery?.reservation?.id).toBe(claimed.id)
        running = yield* automation.beginAudit({
          sessionID: sessionA, auditorSessionID, reservationID: claimed.id,
        })
        expect(running?.phase).toBe("auditing")
        if (running?.phase !== "auditing") return
      }
      expect((yield* goals.get(active.goal.id)).goal.status).toBe("active")
    }),
  )

  it.effect("a user audit request supersedes a pending continuation and is startup-recoverable", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        audit: continueAudit(active.criteria, true),
      })
      expect(decision.reservation).toBeDefined()

      expect(yield* automation.requestAudit(sessionA)).toMatchObject({ phase: "audit_requested" })
      expect(yield* automation.claim(sessionA)).toBeUndefined()
      expect(yield* automation.orphanedAuditSessions()).toContainEqual({
        sessionID: sessionA,
        directory: "/goal/project-a",
        workspaceID: workspaceA,
      })
    }),
  )

  it.effect("continues indefinitely across repeated no-progress audits while the Goal remains runnable", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      let decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        audit: continueAudit(active.criteria, false),
      })
      for (let index = 0; index < 10; index++) {
        const claimed = yield* automation.claim(sessionA)
        expect(claimed?.id).toBe(decision.reservation?.id)
        decision = yield* automation.afterTurn({
          sessionID: sessionA,
          origin: "automatic",
          reservationID: claimed!.id,
          audit: continueAudit(active.criteria, false),
        })
        expect(decision.continue).toBe(true)
      }

      const durable = yield* goals.get(created.goal.id)
      expect(durable.goal).toMatchObject({ status: "active", blocker: undefined })
      expect(durable.goal.auditorRuns).toBeGreaterThan(8)
    }),
  )

  it.effect("finds only automatic verifying Goals with no runtime cursor for startup audit recovery", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service

      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const verifying = yield* goals.transition({
        id: active.goal.id,
        expectedRevision: active.goal.revision,
        action: "request_verification",
      })

      expect(verifying.goal.status).toBe("verifying")
      expect(yield* automation.runtime(sessionA)).toBeUndefined()
      expect(yield* automation.orphanedAuditSessions()).toContainEqual({
        sessionID: sessionA,
        directory: "/goal/project-a",
        workspaceID: workspaceA,
      })

      // An error does not immediately spin at startup: the persisted retry
      // deadline bounds provider pressure while keeping the Goal live.
      yield* automation.failAudit({ sessionID: sessionA, error: "provider unavailable" })
      expect((yield* automation.runtime(sessionA))?.phase).toBe("audit_error")
      expect((yield* automation.orphanedAuditSessions()).some((item) => item.sessionID === sessionA)).toBe(false)
    }),
  )

  it.effect("persists a lifetime auditor run count on the Goal independently of automation cursor state", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })

      expect(active.goal.auditorRuns).toBe(0)
      const assessments = active.criteria.map((criterion) => ({
        criterionID: criterion.id,
        status: "pending" as const,
        evidence: "Not verified yet.",
      }))
      const first = yield* goals.reconcileAuditorVerdict({
        goalID: active.goal.id,
        expectedRevision: active.goal.revision,
        verdict: {
          decision: "continue",
          rationale: "More work remains.",
          progressMade: false,
          criteria: assessments,
          continuationPrompt: "Continue the next concrete step.",
        },
      })
      expect(first.changed).toBe(false)
      expect(first.detail.goal.revision).toBe(active.goal.revision)
      expect(first.detail.goal.auditorRuns).toBe(1)

      const second = yield* goals.reconcileAuditorVerdict({
        goalID: active.goal.id,
        expectedRevision: active.goal.revision,
        verdict: {
          decision: "continue",
          rationale: "Still not verified.",
          progressMade: false,
          criteria: assessments.map((assessment) => ({ ...assessment, evidence: "Still pending." })),
          continuationPrompt: "Continue once more.",
        },
      })
      expect(second.changed).toBe(false)
      expect(second.detail.goal.revision).toBe(active.goal.revision)
      expect(second.detail.goal.auditorRuns).toBe(2)

      yield* goals.recordAuditorVerdict({
        goalID: active.goal.id,
        verdict: {
          decision: "continue",
          rationale: "Recorded through the lower-level durable audit seam.",
          progressMade: false,
          criteria: assessments,
          continuationPrompt: "Continue after the recorded audit.",
        },
      })
      const recorded = yield* goals.get(active.goal.id)
      expect(recorded.goal.revision).toBe(active.goal.revision)
      expect(recorded.goal.auditorRuns).toBe(3)
    }),
  )

  it.effect("allows the independent auditor to downgrade an agent-reported provisional pass", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      const criterionID = active.criteria[0]!.id

      yield* goals.addEvidence({
        goalID: active.goal.id,
        expectedRevision: active.goal.revision,
        criterionID,
        type: "worker_report",
        summary: "Worker claims this criterion is done.",
        verdict: "passed",
        actor: "agent",
      })
      const withEvidence = yield* goals.get(active.goal.id)
      const provisionallyPassed = yield* goals.updateCriterion({
        goalID: active.goal.id,
        criterionID,
        expectedRevision: withEvidence.goal.revision,
        status: "passed",
        actor: "agent",
      })
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })

      const reconciled = yield* goals.reconcileAuditorVerdict({
        goalID: active.goal.id,
        expectedRevision: provisionallyPassed.goal.revision,
        sessionID: auditorSessionID,
        verdict: {
          decision: "continue",
          rationale: "The worker report is not independently sufficient.",
          progressMade: false,
          continuationPrompt: "Collect independent evidence for the provisional criterion.",
          criteria: provisionallyPassed.criteria.map((criterion) => ({
            criterionID: criterion.id,
            status: "pending" as const,
            evidence:
              criterion.id === criterionID
                ? "No host-owned independent verification exists yet."
                : "Unrelated criterion remains unsettled.",
          })),
        },
      })

      expect(reconciled.detail.criteria[0]?.status).toBe("pending")
      expect(reconciled.changed).toBe(true)
    }),
  )

  it.effect(
    "keeps independently passed criteria sticky across later auditor uncertainty while allowing concrete invalidation",
    () =>
      Effect.gen(function* () {
        yield* setup
        const goals = yield* GoalV2.Service
        const created = yield* createGoal()
        const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
        const criterionID = active.criteria[0]!.id
        const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
        const assessments = (status: "pending" | "passed" | "failed", evidence: string) =>
          active.criteria.map((criterion) =>
            criterion.id === criterionID
              ? { criterionID: criterion.id, status, evidence }
              : {
                  criterionID: criterion.id,
                  status: "pending" as const,
                  evidence: "Unrelated criterion remains unsettled.",
                },
          )

        const passed = yield* goals.reconcileAuditorVerdict({
          goalID: active.goal.id,
          expectedRevision: active.goal.revision,
          sessionID: auditorSessionID,
          verdict: {
            decision: "continue",
            rationale: "The criterion is independently verified.",
            progressMade: true,
            continuationPrompt: "Continue remaining work.",
            criteria: assessments("passed", "Verified on the authoritative execution surface."),
          },
        })
        expect(passed.detail.criteria[0]?.status).toBe("passed")

        const uncertain = yield* goals.reconcileAuditorVerdict({
          goalID: active.goal.id,
          expectedRevision: passed.detail.goal.revision,
          sessionID: auditorSessionID,
          verdict: {
            decision: "continue",
            rationale: "The current auditor cannot reach the original execution surface.",
            progressMade: false,
            continuationPrompt: "Continue only genuinely unsettled work.",
            criteria: assessments("pending", "Current inspection scope cannot re-open the remote artifact."),
          },
        })
        expect(uncertain.detail.criteria[0]?.status).toBe("passed")
        expect(uncertain.changed).toBe(false)

        const invalidated = yield* goals.reconcileAuditorVerdict({
          goalID: active.goal.id,
          expectedRevision: uncertain.detail.goal.revision,
          sessionID: auditorSessionID,
          verdict: {
            decision: "continue",
            rationale: "New contradictory evidence invalidates the prior pass.",
            progressMade: true,
            continuationPrompt: "Repair the newly demonstrated regression.",
            criteria: assessments("failed", "A newer authoritative check demonstrates the criterion no longer holds."),
          },
        })
        expect(invalidated.detail.criteria[0]?.status).toBe("failed")
        expect(invalidated.changed).toBe(true)
      }),
  )

  it.effect("continues autonomously when a criterion currently fails but repair work remains", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        sourceMessageID: "msg_conclusive_negative_result",
        audit: {
          ok: true,
          verdict: {
            decision: "continue",
            rationale: "A required criterion currently fails, so the next worker cycle must repair it.",
            progressMade: false,
            continuationPrompt: "Repair the failing acceptance criterion and rerun the exact verification.",
            criteria: active.criteria.map((criterion, index) => ({
              criterionID: criterion.id,
              status: index === 0 ? ("failed" as const) : ("passed" as const),
              evidence:
                index === 0
                  ? "The held-out verification currently fails this criterion."
                  : "This criterion is independently verified.",
            })),
          },
        },
      })

      expect(decision.continue).toBe(true)
      expect(decision.reason).toBe("goal_mode")
      expect(decision.reservation?.prompt).toContain("Repair the failing acceptance criterion")
      expect(decision.goal?.goal.status).toBe("active")
      expect(decision.goal?.criteria.map((criterion) => criterion.status)).toEqual(["failed", "passed"])
      expect((yield* automation.runtime(sessionA))?.phase).toBe("continuation_pending")

      const durable = yield* goals.get(active.goal.id)
      expect(durable.goal.status).toBe("active")
    }),
  )

  it.effect("claims each continuation exactly once, preserves its causal root, and can release it for recovery", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        sourceMessageID: "msg_goal_worker_root",
        audit: continueAudit(active.criteria, true),
      })
      expect(decision.continue).toBe(true)
      expect(decision.reservation?.id).toBeString()
      expect(decision.reservation?.sourceMessageID).toBe("msg_goal_worker_root")
      expect(decision.reservation?.prompt).toContain(
        "Continue with the next concrete Goal task and verify it with evidence.",
      )
      expect(decision.reservation?.prompt).toContain("<auditor-continuation>")

      const first = yield* automation.claim(sessionA)
      expect(first?.id).toBe(decision.reservation?.id)
      expect(first?.sourceMessageID).toBe("msg_goal_worker_root")
      expect(first?.prompt).toBe(decision.reservation?.prompt)
      expect(yield* automation.claim(sessionA)).toBeUndefined()

      yield* automation.release({ sessionID: sessionA, reservationID: first!.id })
      expect(yield* automation.pendingSessions()).toContain(sessionA)
      const recovered = yield* automation.claim(sessionA)
      expect(recovered?.id).toBe(first?.id)
      expect(recovered?.sourceMessageID).toBe("msg_goal_worker_root")
      expect(recovered?.prompt).toBe(first?.prompt)

      const continued = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "automatic",
        reservationID: recovered!.id,
        audit: continueAudit(active.criteria, true),
      })
      expect(continued.reservation?.sourceMessageID).toBe("msg_goal_worker_root")
    }),
  )

  it.effect(
    "requeues a same-process claimed continuation after runner interruption without changing its identity",
    () =>
      Effect.gen(function* () {
        yield* setup
        const goals = yield* GoalV2.Service
        const automation = yield* GoalAutomation.Service
        const created = yield* createGoal()
        const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
        yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

        const decision = yield* automation.afterTurn({
          sessionID: sessionA,
          origin: "user",
          sourceMessageID: "msg_goal_worker_root",
          audit: continueAudit(active.criteria, true),
        })
        const claimed = yield* automation.claim(sessionA)
        expect(claimed?.id).toBe(decision.reservation?.id)
        expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "working" })

        expect(yield* automation.requeueClaim(sessionA)).toBe(true)
        expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "continuation_pending" })
        expect(yield* automation.pendingSessions()).toContain(sessionA)
        expect(yield* automation.requeueClaim(sessionA)).toBe(false)

        const recovered = yield* automation.claim(sessionA)
        expect(recovered).toMatchObject({
          id: claimed!.id,
          sourceMessageID: "msg_goal_worker_root",
          prompt: claimed!.prompt,
        })
      }),
  )

  it.effect("defers an interrupted autonomous audit and reclaims it for audit without rerunning the worker", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        sourceMessageID: "msg_goal_worker_root",
        audit: continueAudit(active.criteria, true),
      })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed?.id).toBe(decision.reservation?.id)

      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const interrupted = yield* automation.beginAudit({
        sessionID: sessionA,
        auditorSessionID,
        reservationID: claimed!.id,
      })
      expect(interrupted).toMatchObject({ phase: "auditing", auditorSessionID })
      if (interrupted?.phase !== "auditing") return
      expect(yield* automation.deferAudit(sessionA, {
        auditorSessionID, auditStartedAt: DateTime.toEpochMillis(interrupted.since),
      })).toBe(true)
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "audit_requested" })
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)
      expect(yield* automation.claim(sessionA)).toBeUndefined()

      const recovery = yield* automation.claimAuditRecovery(sessionA)
      expect(recovery?.reservation).toMatchObject({
        id: claimed!.id,
        sourceMessageID: "msg_goal_worker_root",
        prompt: claimed!.prompt,
      })
      const resumedLease = yield* automation.beginAudit({
        sessionID: sessionA,
        auditorSessionID,
        reservationID: recovery!.reservation!.id,
      })
      expect(resumedLease).toMatchObject({ phase: "auditing", auditorSessionID })
      if (resumedLease?.phase !== "auditing") return
      yield* automation.endAudit({
        sessionID: sessionA, auditorSessionID, auditStartedAt: DateTime.toEpochMillis(resumedLease.since),
      })
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "working" })
      yield* automation.release({ sessionID: sessionA, reservationID: claimed!.id })
    }),
  )

  it.effect("releases an audit recovery claim without making completed worker tools runnable again", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const first = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", sourceMessageID: "msg_complete_worker",
        audit: continueAudit(active.criteria),
      })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed?.id).toBe(first.reservation?.id)
      if (!claimed) return
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const started = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID, reservationID: claimed.id })
      expect(started?.phase).toBe("auditing")
      if (started?.phase !== "auditing") return
      yield* automation.deferAudit(sessionA, {
        auditorSessionID, auditStartedAt: DateTime.toEpochMillis(started.since),
      })
      const firstRecovery = yield* automation.claimAuditRecovery(sessionA)
      expect(firstRecovery?.reservation?.id).toBe(claimed.id)
      expect(yield* automation.claimAuditRecovery(sessionA)).toBeUndefined()

      yield* automation.releaseAuditRecovery({ sessionID: sessionA, reservationID: claimed.id })
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "audit_requested" })
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)
      expect(yield* automation.claim(sessionA)).toBeUndefined()
      const secondRecovery = yield* automation.claimAuditRecovery(sessionA)
      expect(secondRecovery?.reservation).toMatchObject({
        id: claimed.id, sourceMessageID: "msg_complete_worker", prompt: claimed.prompt,
      })

      const liveLease = yield* automation.beginAudit({
        sessionID: sessionA, auditorSessionID, reservationID: claimed.id,
      })
      expect(liveLease?.phase).toBe("auditing")
      yield* automation.releaseAuditRecovery({ sessionID: sessionA, reservationID: claimed.id })
      // An obsolete finalizer must never clear the currently executing audit.
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "auditing", auditorSessionID })
    }),
  )

  it.effect("host audit failure preserves a completed worker reservation and retries after a durable deadline", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const first = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", sourceMessageID: "msg_finished_worker",
        audit: continueAudit(active.criteria),
      })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed?.id).toBe(first.reservation?.id)
      if (!claimed) return
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const lease = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID, reservationID: claimed.id })
      expect(lease?.phase).toBe("auditing")
      if (lease?.phase !== "auditing") return

      // A late route-level failure must never usurp a currently running
      // auditor. Its own finalizer owns the live lease.
      yield* automation.failAudit({ sessionID: sessionA, error: "late route failure" })
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "auditing", auditorSessionID })

      yield* automation.deferAudit(sessionA, {
        auditorSessionID, auditStartedAt: DateTime.toEpochMillis(lease.since),
      })
      const recovery = yield* automation.claimAuditRecovery(sessionA)
      expect(recovery?.reservation?.id).toBe(claimed.id)
      yield* automation.failAudit({ sessionID: sessionA, error: "audit bootstrap unavailable" })

      const row = yield* db.select().from(GoalAutomationTable)
        .where(eq(GoalAutomationTable.session_id, sessionA)).get()
      expect(row?.reservation_id).toBe(claimed.id)
      expect(row?.continuation_source_message_id).toBe("msg_finished_worker")
      expect(row?.reservation_owner).toBeNull()
      expect(row?.audit_requested_at).toBeGreaterThan(Date.now() + 40_000)
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)
      expect(yield* automation.claimAuditRecovery(sessionA)).toBeUndefined()
      expect((yield* goals.get(active.goal.id)).goal.status).toBe("active")
    }),
  )

  it.effect("user supersession deletes a claimed reservation so stale output cannot recreate it", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      yield* automation.afterTurn({ sessionID: sessionA, origin: "user", audit: continueAudit(active.criteria, true) })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed).toBeDefined()

      yield* automation.cancel(sessionA)
      const stale = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "automatic",
        reservationID: claimed!.id,
      })
      expect(stale).toMatchObject({ continue: false, reason: "reservation_superseded" })
      expect(
        yield* db
          .select()
          .from(GoalAutomationTable)
          .where(eq(GoalAutomationTable.session_id, sessionA))
          .get()
          .pipe(Effect.orDie),
      ).toBeUndefined()
    }),
  )

  it.effect("does not let a late auditor verdict recreate automation after its runtime cursor was cancelled", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      expect(yield* automation.requestAudit(sessionA)).toMatchObject({ phase: "audit_requested" })
      yield* automation.cancel(sessionA)

      const late = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        requireAuditCursor: true,
        audit: continueAudit(active.criteria, true),
      })
      expect(late).toMatchObject({ continue: false, reason: "audit_superseded" })
      expect(yield* automation.runtime(sessionA)).toBeUndefined()
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)

      // Without a concurrent cancellation the same production fence permits a
      // normal audited cycle to reserve its next continuation.
       expect(yield* automation.requestAudit(sessionA)).toMatchObject({ phase: "audit_requested" })
       const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
       const lease = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })
       expect(lease?.phase).toBe("auditing")
       if (lease?.phase !== "auditing") return
       const current = yield* goals.get(created.goal.id)
       const settled = yield* automation.afterTurn({
         sessionID: sessionA,
         origin: "user",
         requireAuditCursor: true,
         audit: {
           ...continueAudit(current.criteria, true),
           auditorSessionID,
           auditStartedAt: DateTime.toEpochMillis(lease.since),
         },
       })
       expect(settled.continue).toBe(true)
      expect(settled.reservation).toBeDefined()
    }),
  )

  it.effect("moves an auditor-complete Goal into formal verification without completing it", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        audit: {
          ok: true,
          verdict: {
            decision: "complete",
            rationale: "The worker result satisfies the objective and is ready for verification.",
            progressMade: true,
            criteria: active.criteria.map((criterion) => ({
              criterionID: criterion.id,
              status: "passed",
              evidence: `Auditor independently verified: ${criterion.description}`,
            })),
          },
        },
      })

      expect(decision).toMatchObject({ continue: false, reason: "auditor_complete_verified" })
      const verified = yield* goals.get(created.goal.id)
      expect(verified.goal.status).toBe("completed")
      expect(verified.criteria.every((criterion) => criterion.status === "passed")).toBe(true)
      const auditorEvidence = yield* goals.evidence(created.goal.id)
      expect(auditorEvidence.filter((item) => item.type === "auditor_verification")).toHaveLength(
        active.criteria.length,
      )
    }),
  )

  it.effect("settles a genuine auditor blocker immediately and does not reserve another worker cycle", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        audit: blockedAudit(active.criteria, "Need a user-provided deployment credential"),
      })
      expect(decision).toMatchObject({ continue: false, reason: "auditor_blocked" })
      expect(decision.reservation).toBeUndefined()
      expect((yield* goals.get(created.goal.id)).goal).toMatchObject({
        status: "blocked",
        blocker: "Need a user-provided deployment credential",
      })
      expect(yield* automation.runtime(sessionA)).toBeUndefined()
    }),
  )

  it.effect("retries auditor failure without manufacturing a Goal blocker or overruling a live lease", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })

      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const auditing = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })
      expect(auditing?.phase).toBe("auditing")
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "auditing", auditorSessionID })
      // Lease acquisition is a DB CAS, not a caller-side check. A racing Retry
      // must not admit a second auditor after both callers observed idle state.
      expect(yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })).toBeUndefined()
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "auditing", auditorSessionID })

      if (auditing?.phase !== "auditing") return

      const decision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        requireAuditCursor: true,
        audit: {
          ok: false, error: "provider timeout",
          auditorSessionID,
          auditStartedAt: DateTime.toEpochMillis(auditing.since),
        },
      })
      expect(decision.continue).toBe(false)
      expect(decision.reason).toBe("audit_retry_scheduled")
      expect((yield* goals.get(created.goal.id)).goal).toMatchObject({
        status: "active",
      })
      expect((yield* goals.get(created.goal.id)).goal.blocker).toBeUndefined()
       expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "audit_error", error: "provider timeout" })
     }),
   )

  it.effect("turn interruption retains the auditor handoff and never replays the worker reservation", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const previous = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", sourceMessageID: "msg_goal_original",
        audit: continueAudit(active.criteria, true),
      })
      const claim = yield* automation.claim(sessionA)
      expect(claim?.id).toBe(previous.reservation?.id)
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      expect(yield* automation.beginAudit({
        sessionID: sessionA, auditorSessionID, reservationID: claim!.id,
      })).toMatchObject({ phase: "auditing" })
      expect(yield* automation.requeueClaim(sessionA)).toBe(true)
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "audit_requested" })
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)
      const recovery = yield* automation.claimAuditRecovery(sessionA)
      expect(recovery?.reservation).toMatchObject({ id: claim!.id, sourceMessageID: "msg_goal_original" })
      expect(yield* automation.beginAudit({
        sessionID: sessionA, auditorSessionID, reservationID: claim!.id,
      })).toMatchObject({ phase: "auditing" })
    }),
  )

  it.effect("a racing auditor without the exact lease generation cannot erase the running auditor", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const owner = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })
      expect(owner?.phase).toBe("auditing")
      if (owner?.phase !== "auditing") return
      expect(yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })).toBeUndefined()

      const unresolved = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user",
        audit: { ok: false, retryable: true, error: "model catalog offline" },
      })
      expect(unresolved.reason).toBe("audit_superseded")
      expect(yield* automation.runtime(sessionA)).toMatchObject({
        phase: "auditing", auditorSessionID, since: owner.since,
      })

      // The losing evaluator knows the reused child Session ID but never
      // acquired the lease. Neither its failure nor its retry may touch the
      // live owner's cursor, even if it races while that owner is thinking.
      const noLease = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", requireAuditCursor: true,
        audit: { ok: false, error: "could not acquire audit lease", auditorSessionID },
      })
      expect(noLease.reason).toBe("audit_superseded")
      expect(yield* automation.runtime(sessionA)).toMatchObject({
        phase: "auditing", auditorSessionID, since: owner.since,
      })
      const wrongGeneration = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", requireAuditCursor: true,
        audit: {
          ok: false, error: "late retry", retryable: true, auditorSessionID,
          auditStartedAt: DateTime.toEpochMillis(owner.since) - 1,
        },
      })
      expect(wrongGeneration.reason).toBe("audit_superseded")
      expect(yield* automation.runtime(sessionA)).toMatchObject({
        phase: "auditing", auditorSessionID, since: owner.since,
      })
      const settled = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", requireAuditCursor: true,
        audit: {
          ...continueAudit(active.criteria), auditorSessionID,
          auditStartedAt: DateTime.toEpochMillis(owner.since),
        },
      })
      expect(settled).toMatchObject({ continue: true, reason: "goal_mode" })
    }),
  )

  it.effect("a late auditor cannot settle or clear a newer lease for the reused auditor child Session", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const first = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })
      expect(first?.phase).toBe("auditing")
      if (first?.phase !== "auditing") return
      const oldEpoch = DateTime.toEpochMillis(first.since)
      expect(yield* automation.deferAudit(sessionA, { auditorSessionID, auditStartedAt: oldEpoch })).toBe(true)
      const second = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })
      expect(second?.phase).toBe("auditing")
      if (second?.phase !== "auditing") return
      const newEpoch = DateTime.toEpochMillis(second.since)
      expect(newEpoch).toBeGreaterThan(oldEpoch)
      yield* automation.endAudit({ sessionID: sessionA, auditorSessionID, auditStartedAt: oldEpoch })
      expect(yield* automation.runtime(sessionA)).toMatchObject({
        phase: "auditing", auditorSessionID, since: second.since,
      })
      const stale = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", requireAuditCursor: true,
        audit: { ...continueAudit(active.criteria, true), auditorSessionID, auditStartedAt: oldEpoch },
      })
      expect(stale).toMatchObject({ continue: false, reason: "audit_superseded" })
      expect(yield* automation.deferAudit(sessionA, { auditorSessionID, auditStartedAt: oldEpoch })).toBe(false)
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "auditing" })
      const fresh = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", requireAuditCursor: true,
        audit: { ...continueAudit(active.criteria, true), auditorSessionID, auditStartedAt: newEpoch },
      })
      expect(fresh).toMatchObject({ continue: true, reason: "goal_mode" })
       expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "continuation_pending" })
     }),
   )

  it.effect("re-audits a changed Goal instead of losing its active loop to a stale verdict", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const lease = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })
      expect(lease?.phase).toBe("auditing")
      if (lease?.phase !== "auditing") return
      const changed = yield* goals.update({
        id: active.goal.id, expectedRevision: active.goal.revision, title: "Ship revised Goal Mode",
      })
      const stale = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", requireAuditCursor: true,
        audit: {
          ...continueAudit(active.criteria), goalRevision: active.goal.revision,
          auditorSessionID, auditStartedAt: DateTime.toEpochMillis(lease.since),
        },
      })
      expect(stale.reason).toBe("auditor_reconciliation_reaudit")
      expect((yield* goals.get(created.goal.id)).goal.revision).toBe(changed.goal.revision)
      expect((yield* goals.get(created.goal.id)).goal.status).toBe("active")
      expect(yield* automation.runtime(sessionA)).toMatchObject({ phase: "audit_requested" })
      expect((yield* automation.orphanedAuditSessions()).map((item) => item.sessionID)).toContain(sessionA)
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)
      expect(yield* automation.claimAuditRecovery(sessionA)).toEqual({})
      const nextLease = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })
      expect(nextLease?.phase).toBe("auditing")
      if (nextLease?.phase !== "auditing") return
      const resumed = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", requireAuditCursor: true,
        audit: {
          ...continueAudit(changed.criteria), goalRevision: changed.goal.revision,
          auditorSessionID, auditStartedAt: DateTime.toEpochMillis(nextLease.since),
        },
      })
      expect(resumed).toMatchObject({ continue: true, reason: "goal_mode" })
    }),
  )

  it.effect("keeps the completed worker reservation across a stale-revision re-audit", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const initial = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", sourceMessageID: "msg_original_work",
        audit: continueAudit(active.criteria),
      })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed?.id).toBe(initial.reservation?.id)
      if (!claimed) return
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const lease = yield* automation.beginAudit({
        sessionID: sessionA, auditorSessionID, reservationID: claimed.id,
      })
      expect(lease?.phase).toBe("auditing")
      if (lease?.phase !== "auditing") return
      yield* goals.update({ id: active.goal.id, expectedRevision: initial.goal!.goal.revision, title: "Revised scope" })
      const decision = yield* automation.afterTurn({
        sessionID: sessionA, origin: "automatic", reservationID: claimed.id,
        requireAuditCursor: true,
        audit: {
          ...continueAudit(active.criteria), goalRevision: active.goal.revision,
          auditorSessionID, auditStartedAt: DateTime.toEpochMillis(lease.since),
        },
      })
      expect(decision.reason).toBe("auditor_reconciliation_reaudit")
      expect((yield* automation.orphanedAuditSessions()).map((item) => item.sessionID)).toContain(sessionA)
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)
      const recovery = yield* automation.claimAuditRecovery(sessionA)
      expect(recovery?.reservation).toMatchObject({
        id: claimed.id, sourceMessageID: "msg_original_work", prompt: claimed.prompt,
      })
    }),
  )

  it.effect("backs off a rejected audit payload without losing the completed worker reservation", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const first = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", sourceMessageID: "msg_original_cycle",
        audit: continueAudit(active.criteria),
      })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed?.id).toBe(first.reservation?.id)
      if (!claimed) return
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const lease = yield* automation.beginAudit({
        sessionID: sessionA, auditorSessionID, reservationID: claimed.id,
      })
      expect(lease?.phase).toBe("auditing")
      if (lease?.phase !== "auditing") return
      const current = yield* goals.get(active.goal.id)
      const rejected = yield* automation.afterTurn({
        sessionID: sessionA, origin: "automatic", reservationID: claimed.id,
        requireAuditCursor: true,
        audit: {
          ...continueAudit([]), goalRevision: current.goal.revision,
          auditorSessionID, auditStartedAt: DateTime.toEpochMillis(lease.since),
        },
      })
      expect(rejected.reason).toBe("audit_retry_scheduled")
      expect((yield* goals.get(created.goal.id)).goal.status).toBe("active")
      const runtime = yield* automation.runtime(sessionA)
      expect(runtime?.phase).toBe("audit_error")
      if (runtime?.phase === "audit_error") expect(runtime.retryAt).toBeDefined()
      const row = yield* db.select().from(GoalAutomationTable)
        .where(eq(GoalAutomationTable.session_id, sessionA)).get()
      expect(row?.reservation_id).toBe(claimed.id)
      expect(row?.continuation_source_message_id).toBe("msg_original_cycle")
      expect(row?.audit_retry_count).toBe(1)
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)
    }),
  )

  it.effect("retains a completed worker reservation across durably scheduled auditor infrastructure retries", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const firstDecision = yield* automation.afterTurn({
        sessionID: sessionA,
        origin: "user",
        sourceMessageID: "msg_goal_original_completed_worker",
        audit: continueAudit(active.criteria, true),
      })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed?.id).toBe(firstDecision.reservation?.id)
      if (!claimed) return

      const auditorSessionID = yield* goals.auditorSession({
        parentSessionID: sessionA, goalID: active.goal.id,
      })
      const running = yield* automation.beginAudit({
        sessionID: sessionA, auditorSessionID, reservationID: claimed.id,
      })
      expect(running?.phase).toBe("auditing")
      if (running?.phase !== "auditing") return
      const firstEpoch = DateTime.toEpochMillis(running.since)
      const beforeRetry = Date.now()
      const outcome = yield* automation.afterTurn({
        sessionID: sessionA, origin: "automatic", reservationID: claimed.id,
        requireAuditCursor: true,
        audit: {
          ok: false, error: "Temporary model endpoint unavailable", retryable: true,
          auditorSessionID, auditStartedAt: firstEpoch,
        },
      })
      expect(outcome).toMatchObject({ continue: false, reason: "audit_retry_scheduled" })
      const retained = yield* db.select().from(GoalAutomationTable)
        .where(eq(GoalAutomationTable.session_id, sessionA)).get()
      expect(retained?.reservation_id).toBe(claimed.id)
      expect(retained?.continuation_source_message_id).toBe("msg_goal_original_completed_worker")
      expect(retained?.reservation_owner).toBeNull()
      expect(retained?.audit_retry_count).toBe(1)
      expect(retained?.audit_requested_at).toBeGreaterThan(beforeRetry + 40_000)
      expect(retained?.audit_requested_at).toBeLessThan(beforeRetry + 90_000)
      expect(yield* automation.runtime(sessionA)).toMatchObject({
        phase: "audit_error", error: "Temporary model endpoint unavailable",
      })
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)
      expect(yield* automation.claimAuditRecovery(sessionA)).toBeUndefined()
      expect((yield* automation.orphanedAuditSessions()).map((item) => item.sessionID)).not.toContain(sessionA)

      // Simulate the persisted due time passing without waiting a minute.
      yield* db.update(GoalAutomationTable)
        .set({ audit_requested_at: Date.now() - 1 })
        .where(eq(GoalAutomationTable.session_id, sessionA)).run()
      expect((yield* automation.orphanedAuditSessions()).map((item) => item.sessionID)).toContain(sessionA)
      const recovery = yield* automation.claimAuditRecovery(sessionA)
      expect(recovery?.reservation).toMatchObject({
        id: claimed.id, sourceMessageID: "msg_goal_original_completed_worker",
      })
      const resumed = yield* automation.beginAudit({
        sessionID: sessionA, auditorSessionID, reservationID: claimed.id,
      })
      expect(resumed?.phase).toBe("auditing")
      if (resumed?.phase !== "auditing") return
      const second = yield* automation.afterTurn({
        sessionID: sessionA, origin: "automatic", reservationID: claimed.id,
        requireAuditCursor: true,
        audit: {
          ok: false, error: "Temporary model endpoint still unavailable", retryable: true,
          auditorSessionID, auditStartedAt: DateTime.toEpochMillis(resumed.since),
        },
      })
      expect(second.reason).toBe("audit_retry_scheduled")
      const further = yield* db.select().from(GoalAutomationTable)
        .where(eq(GoalAutomationTable.session_id, sessionA)).get()
      expect(further?.audit_retry_count).toBe(2)
      expect(further?.reservation_id).toBe(claimed.id)
      expect(further?.audit_requested_at).toBeGreaterThan(Date.now() + 85_000)
    }),
  )

  it.effect("schedules a retryable first-cycle audit error without claiming an unexecuted worker", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const result = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user",
        audit: { ok: false, retryable: true, error: "Transient provider connection reset" },
      })
      expect(result.reason).toBe("audit_retry_scheduled")
      const runtime = yield* automation.runtime(sessionA)
      expect(runtime?.phase).toBe("audit_error")
      if (runtime?.phase !== "audit_error") return
      expect(runtime.retryAt).toBeDefined()
      expect((yield* goals.get(created.goal.id)).goal.status).toBe("active")
      expect(yield* automation.pendingSessions()).not.toContain(sessionA)
    }),
  )

  it.effect("does not retry a worker cycle superseded by newer human input", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const decision = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", supersededByUser: true,
        audit: { ok: false, retryable: true, error: "Temporary provider unavailable" },
      })
      expect(decision.reason).toBe("superseded_by_user")
      expect(yield* automation.runtime(sessionA)).toBeUndefined()
      expect((yield* goals.get(created.goal.id)).goal.status).toBe("active")
    }),
  )

  it.effect("recovers a staged accepted verdict without re-auditing or double-applying the same Goal event", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const first = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", sourceMessageID: "msg_worker_original",
        audit: continueAudit(active.criteria),
      })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed?.id).toBe(first.reservation?.id)
      if (!claimed) return
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const lease = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID, reservationID: claimed.id })
      expect(lease?.phase).toBe("auditing")
      if (lease?.phase !== "auditing") return
      const auditStartedAt = DateTime.toEpochMillis(lease.since)
      const attemptID = `${auditorSessionID}:${auditStartedAt}`
      const staged = {
        attemptID,
        auditorSessionID,
        goalRevision: active.goal.revision,
        verdict: continueAudit(active.criteria, true).verdict,
        origin: "automatic" as const,
        reservationID: claimed.id,
        sourceMessageID: "msg_worker_original",
      }
      expect(yield* automation.stageAudit({ sessionID: sessionA, auditorSessionID,
        auditStartedAt: auditStartedAt - 1, staged })).toBe(false)
      expect(yield* automation.stageAudit({ sessionID: sessionA, auditorSessionID,
        auditStartedAt, staged })).toBe(true)
      expect(yield* automation.deferAudit(sessionA, { auditorSessionID, auditStartedAt,
        failure: "Injected interruption after terminal tool acceptance" })).toBe(true)
      const deferred = yield* db.select().from(GoalAutomationTable)
        .where(eq(GoalAutomationTable.session_id, sessionA)).get()
      expect(deferred?.audit_retry_count).toBe(1)
      expect(deferred?.runtime_error).toContain("Injected interruption")
      expect(deferred?.reservation_id).toBe(claimed.id)
      expect(deferred?.staged_audit?.attemptID).toBe(attemptID)
      expect(deferred?.audit_requested_at).toBeGreaterThan(Date.now() + 50_000)
      expect(yield* automation.claim(sessionA)).toBeUndefined()
      expect(yield* automation.claimAuditRecovery(sessionA)).toBeUndefined()
      yield* db.update(GoalAutomationTable).set({ audit_requested_at: Date.now() - 1 })
        .where(eq(GoalAutomationTable.session_id, sessionA)).run()
      expect(yield* automation.stagedAudit(sessionA)).toMatchObject({ attemptID, reservationID: claimed.id })
      const recovery = yield* automation.claimAuditRecovery(sessionA)
      expect(recovery?.reservation?.id).toBe(claimed.id)
      const reclaimed = yield* automation.beginAudit({
        sessionID: sessionA, auditorSessionID, reservationID: claimed.id,
      })
      expect(reclaimed?.phase).toBe("auditing")
      if (reclaimed?.phase !== "auditing") return

      // Simulate a crash AFTER Goal reconciliation committed but BEFORE its
      // continuation reservation was persisted. The same attempt must not
      // increment auditor_runs again on recovery.
      yield* goals.reconcileAuditorVerdict({
        goalID: active.goal.id, expectedRevision: active.goal.revision,
        verdict: staged.verdict, sessionID: auditorSessionID, auditAttemptID: attemptID,
      })
      const result = yield* automation.afterTurn({
        sessionID: sessionA, origin: "automatic", reservationID: claimed.id,
        sourceMessageID: staged.sourceMessageID, requireAuditCursor: true,
        audit: {
          ok: true, verdict: staged.verdict, goalRevision: staged.goalRevision,
          auditorSessionID, auditStartedAt: DateTime.toEpochMillis(reclaimed.since),
          auditAttemptID: attemptID,
        },
      })
      expect(result.reason).toBe("goal_mode")
      expect(result.reservation?.id).not.toBe(claimed.id)
      const goal = yield* goals.get(active.goal.id)
      expect(goal.goal.auditorRuns).toBe(2)
      const events = yield* db.select().from(GoalEventTable)
        .where(eq(GoalEventTable.goal_id, active.goal.id)).all()
      expect(events.filter((item) => item.type === "audited" && item.payload.auditAttemptID === attemptID)).toHaveLength(1)
      const settled = yield* db.select().from(GoalAutomationTable)
        .where(eq(GoalAutomationTable.session_id, sessionA)).get()
      expect(settled?.staged_audit).toBeNull()
      expect(settled?.audit_retry_count).toBe(0)
      expect(yield* automation.pendingSessions()).toContain(sessionA)
    }),
  )

  it.effect("does not let an already reconciled attempt authorize a continuation after Goal revision changes", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      const lease = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID })
      expect(lease?.phase).toBe("auditing")
      if (lease?.phase !== "auditing") return
      const auditStartedAt = DateTime.toEpochMillis(lease.since)
      const attemptID = `${auditorSessionID}:${auditStartedAt}`
      const verdict = continueAudit(active.criteria, true).verdict
      expect(yield* automation.stageAudit({ sessionID: sessionA, auditorSessionID, auditStartedAt,
        staged: { attemptID, auditorSessionID, goalRevision: active.goal.revision,
          verdict, origin: "user", sourceMessageID: "msg_original_goal_request" },
      })).toBe(true)
      yield* goals.reconcileAuditorVerdict({ goalID: active.goal.id,
        expectedRevision: active.goal.revision, verdict, auditAttemptID: attemptID })
      const changed = yield* goals.update({ id: active.goal.id,
        expectedRevision: active.goal.revision, title: "Revised verified acceptance scope" })
      const settlement = yield* automation.afterTurn({
        sessionID: sessionA, origin: "user", sourceMessageID: "msg_original_goal_request",
        requireAuditCursor: true,
        audit: { ok: true, verdict, goalRevision: active.goal.revision,
          auditorSessionID, auditStartedAt, auditAttemptID: attemptID },
      })
      expect(settlement.reason).toBe("auditor_reconciliation_reaudit")
      expect(settlement.reservation).toBeUndefined()
      expect((yield* goals.get(active.goal.id)).goal.revision).toBe(changed.goal.revision)
      expect((yield* goals.get(active.goal.id)).goal.auditorRuns).toBe(1)
      const row = yield* db.select().from(GoalAutomationTable)
        .where(eq(GoalAutomationTable.session_id, sessionA)).get()
      expect(row?.staged_audit).toBeNull()
      expect(row?.audit_requested_at).toBeDefined()
    }),
  )

  it.effect("escalates abnormal deferral backoff without replaying completed worker operations", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const automation = yield* GoalAutomation.Service
      const created = yield* createGoal()
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: 0, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: sessionA })
      const first = yield* automation.afterTurn({ sessionID: sessionA, origin: "user",
        audit: continueAudit(active.criteria) })
      const claimed = yield* automation.claim(sessionA)
      expect(claimed?.id).toBe(first.reservation?.id)
      if (!claimed) return
      const auditorSessionID = yield* goals.auditorSession({ parentSessionID: sessionA, goalID: active.goal.id })
      for (let failureNumber = 1; failureNumber <= 3; failureNumber++) {
        const lease = yield* automation.beginAudit({ sessionID: sessionA, auditorSessionID,
          reservationID: claimed.id })
        expect(lease?.phase).toBe("auditing")
        if (lease?.phase !== "auditing") return
        const start = DateTime.toEpochMillis(lease.since)
        expect(yield* automation.deferAudit(sessionA, { auditorSessionID, auditStartedAt: start,
          failure: `Failure number ${failureNumber}` })).toBe(true)
        const row = yield* db.select().from(GoalAutomationTable)
          .where(eq(GoalAutomationTable.session_id, sessionA)).get()
        expect(row?.audit_retry_count).toBe(failureNumber)
        expect(row?.runtime_error).toBe(`Failure number ${failureNumber}`)
        expect(row?.audit_requested_at).toBeGreaterThan(Date.now() + 60_000 * 2 ** (failureNumber - 1) - 1_000)
        expect(row?.reservation_id).toBe(claimed.id)
        expect(yield* automation.pendingSessions()).not.toContain(sessionA)
        yield* db.update(GoalAutomationTable).set({ audit_requested_at: Date.now() - 1 })
          .where(eq(GoalAutomationTable.session_id, sessionA)).run()
        expect((yield* automation.claimAuditRecovery(sessionA))?.reservation?.id).toBe(claimed.id)
      }
    }),
  )

  it.effect("never treats auditor infrastructure backoff as a Goal lifetime limit", () =>
    Effect.sync(() => {
      expect(GoalAutomation.auditRetryBackoffMs(1)).toBe(60_000)
      expect(GoalAutomation.auditRetryBackoffMs(2)).toBe(120_000)
      expect(GoalAutomation.auditRetryBackoffMs(3)).toBe(240_000)
      expect(GoalAutomation.auditRetryBackoffMs(100)).toBe(6 * 60 * 60_000)
      expect(GoalAutomation.auditRetryBackoffMs(1_000_000)).toBe(6 * 60 * 60_000)
    }),
  )

 })
