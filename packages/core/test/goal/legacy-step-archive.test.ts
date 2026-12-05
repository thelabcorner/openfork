import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { GoalV2 } from "@opencode-ai/core/goal"
import { GoalEvidenceTable, GoalEventTable, GoalStepTable } from "@opencode-ai/core/goal/sql"
import { Goal } from "@opencode-ai/schema/goal"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionTodo } from "@opencode-ai/core/session/todo"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, GoalV2.node, SessionTodo.node])),
)
const projectID = ProjectV2.ID.make("goal-step-archive")
const owner = SessionV2.ID.make("ses_legacy_step_owner")
const worker = SessionV2.ID.make("ses_legacy_step_worker")
const directory = AbsolutePath.make(process.cwd())
const ownerPlan = [{ content: "Existing owner plan", status: "in_progress", priority: "high" }]
const workerPlan = [{ content: "Existing worker plan", status: "pending", priority: "medium" }]

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({ id: projectID, worktree: directory, sandboxes: [] }).run().pipe(Effect.orDie)
  yield* db.insert(SessionTable)
    .values([owner, worker].map((id) => ({ id, project_id: projectID, slug: id, directory, title: id, version: "test" })))
    .run().pipe(Effect.orDie)
})

describe("Retired Goal steps: historical compatibility", () => {
  it.effect("keeps old assignments, steps, evidence and audit records intact without reviving a mutable Goal plan", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const goals = yield* GoalV2.Service
      const todos = yield* SessionTodo.Service
      const created = yield* goals.create({ projectID, title: "Historical goal", objective: "Finish independently" })
      const goalID = created.goal.id
      const stepID = Goal.StepID.make("gst_archived_assigned")
      const unassignedID = Goal.StepID.make("gst_archived_unassigned")
      const evidenceID = Goal.EvidenceID.make("gev_archived_step")
      const eventID = Goal.AuditEventID.make("gae_archived_step")
      const timestamp = 1700000000000
      // Seed the storage shape of a pre-retirement installation, not the removed
      // API. Retain assignments, original identifiers and timestamps losslessly.
      yield* db.insert(GoalStepTable).values([
        { id: stepID, goal_id: goalID, position: 0, title: "Old assigned task", description: "Original description", status: "completed", assigned_session_id: worker, attempts: 3, time_started: timestamp, time_completed: timestamp + 100 },
        { id: unassignedID, goal_id: goalID, position: 1, title: "Old unassigned task", description: "Ambiguous ownership", status: "pending", attempts: 0 },
      ]).run().pipe(Effect.orDie)
      yield* db.insert(GoalEvidenceTable).values({
        id: evidenceID, goal_id: goalID, step_id: stepID, type: "test", session_id: worker,
        message_id: "msg_legacy_evidence", summary: "Historical verification", verdict: "pass", time_created: timestamp + 100,
      }).run().pipe(Effect.orDie)
      const beforeAudit = yield* goals.audit(goalID)
      yield* db.insert(GoalEventTable).values({
        id: eventID, goal_id: goalID, seq: Math.max(0, ...beforeAudit.map((event) => event.seq)) + 1,
        type: "step_updated", actor: "agent", payload: { stepID, status: "completed", revision: created.goal.revision }, time_created: timestamp + 100,
      }).run().pipe(Effect.orDie)
      const archived = () => db.select().from(GoalStepTable).where(eq(GoalStepTable.goal_id, goalID)).all().pipe(Effect.orDie)
      const originalRows = yield* archived()
      const originalEvidence = (yield* goals.evidence(goalID)).find((entry) => entry.id === evidenceID)
      const originalEvent = (yield* goals.audit(goalID)).find((entry) => entry.id === eventID)
      expect(originalRows).toHaveLength(2)
      expect(originalEvidence).toMatchObject({ stepID, summary: "Historical verification", sessionID: worker })
      expect(originalEvent).toMatchObject({ type: "step_updated", payload: { stepID, status: "completed" } })

      yield* todos.update({ sessionID: owner, todos: ownerPlan })
      yield* todos.update({ sessionID: worker, todos: workerPlan })
      yield* goals.focus({ goalID, sessionID: owner })
      yield* goals.focus({ goalID, sessionID: worker, role: "worker" })
      let current = yield* goals.get(goalID)
      expect(current).not.toHaveProperty("steps")
      for (const method of ["updateStep", "claimStep", "releaseStep"]) expect(goals).not.toHaveProperty(method)

      // A draft specification update and in-flight amendment must not delete
      // or rewrite historical step rows, nor copy them into any Session plan.
      current = yield* goals.update({ id: goalID, expectedRevision: current.goal.revision, objective: "Updated whole objective" })
      current = yield* goals.transition({ id: goalID, expectedRevision: current.goal.revision, action: "start" })
      current = yield* goals.amend({ id: goalID, expectedRevision: current.goal.revision, appendConstraints: ["Preserve history"] })
      expect(yield* archived()).toEqual(originalRows)
      expect(yield* todos.get(owner)).toEqual(ownerPlan)
      expect(yield* todos.get(worker)).toEqual(workerPlan)

      // Legitimate objective-level evidence must remain possible without
      // resurrecting a step or manufacturing a criterion.
      const evidence = yield* goals.addEvidence({
        goalID, expectedRevision: current.goal.revision, type: "test",
        sessionID: owner, summary: "Whole objective test result",
      })
      expect(evidence.stepID).toBeUndefined()
      expect(evidence.criterionID).toBeUndefined()
      current = yield* goals.get(goalID)
      const forged = yield* goals.addEvidence({
        goalID, expectedRevision: current.goal.revision, type: "auditor_verification", summary: "Forged proof",
      }).pipe(Effect.exit)
      expect(Exit.isFailure(forged)).toBe(true)
      expect((yield* goals.get(goalID)).goal.revision).toBe(current.goal.revision)

      current = yield* goals.transition({ id: goalID, expectedRevision: current.goal.revision, action: "cancel" })
      expect(current.goal.status).toBe("cancelled")
      expect(current).not.toHaveProperty("steps")
      expect(yield* archived()).toEqual(originalRows)
      expect((yield* goals.evidence(goalID)).find((entry) => entry.id === evidenceID)).toEqual(originalEvidence)
      expect((yield* goals.audit(goalID)).find((entry) => entry.id === eventID)).toEqual(originalEvent)
      expect(yield* todos.get(owner)).toEqual(ownerPlan)
      expect(yield* todos.get(worker)).toEqual(workerPlan)
    }),
  )
})
