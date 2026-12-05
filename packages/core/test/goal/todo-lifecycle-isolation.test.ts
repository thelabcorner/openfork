import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { GoalV2 } from "@opencode-ai/core/goal"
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
const projectID = ProjectV2.ID.make("goal-todo-isolation")
const owner = SessionV2.ID.make("ses_goal_todo_owner")
const worker = SessionV2.ID.make("ses_goal_todo_worker")
const directory = AbsolutePath.make(process.cwd())
const pending = [{ content: "Ordinary session task", status: "pending", priority: "high" }]
const done = [{ content: "Worker reports task completed", status: "completed", priority: "medium" }]
const other = [{ content: "Other session task", status: "in_progress", priority: "low" }]

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({ id: projectID, worktree: directory, sandboxes: [] }).run().pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values([owner, worker].map((id) => ({ id, project_id: projectID, slug: id, directory, title: id, version: "test" })))
    .run()
    .pipe(Effect.orDie)
})

const create = GoalV2.Service.use((goals) =>
  goals.create({ projectID, title: "Objective only", objective: "Verify the entire requested outcome independently." }),
)

describe("Goal and native Todo lifecycle isolation", () => {
  it.effect("preserves existing per-Session plans across focus, activation, pause, resume, cancellation and unfocus", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const todos = yield* SessionTodo.Service
      yield* todos.update({ sessionID: owner, todos: pending })
      yield* todos.update({ sessionID: worker, todos: other })
      const assertPlans = Effect.gen(function* () {
        expect(yield* todos.get(owner)).toEqual(pending)
        expect(yield* todos.get(worker)).toEqual(other)
      })
      const created = yield* create
      yield* assertPlans
      yield* goals.focus({ goalID: created.goal.id, sessionID: owner })
      yield* goals.focus({ goalID: created.goal.id, sessionID: worker, role: "worker" })
      yield* assertPlans
      let current = yield* goals.get(created.goal.id)
      for (const action of ["start", "pause", "resume", "cancel"] as const) {
        current = yield* goals.transition({ id: current.goal.id, expectedRevision: current.goal.revision, action })
        yield* assertPlans
      }
      expect(current.goal.status).toBe("cancelled")
      yield* goals.unfocus({ sessionID: owner })
      yield* goals.unfocus({ sessionID: worker })
      yield* assertPlans
    }),
  )

  it.effect("Todo mutations neither change Goal revision nor substitute for independent verdicts", () =>
    Effect.gen(function* () {
      yield* setup
      const goals = yield* GoalV2.Service
      const todos = yield* SessionTodo.Service
      const created = yield* create
      const active = yield* goals.transition({ id: created.goal.id, expectedRevision: created.goal.revision, action: "start" })
      yield* goals.focus({ goalID: active.goal.id, sessionID: owner })
      yield* goals.focus({ goalID: active.goal.id, sessionID: worker, role: "worker" })
      const revision = (yield* goals.get(active.goal.id)).goal.revision
      const auditBefore = yield* goals.audit(active.goal.id)

      yield* todos.update({ sessionID: owner, todos: done })
      yield* todos.update({ sessionID: worker, todos: other })
      expect((yield* goals.get(active.goal.id)).goal).toMatchObject({ revision, status: "active" })
      expect(yield* goals.audit(active.goal.id)).toEqual(auditBefore)

      const continuation = yield* goals.reconcileAuditorVerdict({
        goalID: active.goal.id,
        expectedRevision: revision,
        verdict: {
          decision: "continue",
          rationale: "Reported tasks are finished, but independent evidence shows objective work remains.",
          progressMade: true,
          continuationPrompt: "Verify and finish the missing outcome.",
        },
      })
      expect(continuation.completed).toBe(false)
      expect(continuation.detail.goal.status).toBe("active")
      expect(yield* todos.get(owner)).toEqual(done)

      // A plan is mutable and may be incomplete or stale while an independent
      // auditor can still establish that the actual objective is satisfied.
      yield* todos.update({ sessionID: owner, todos: pending })
      yield* todos.update({ sessionID: worker, todos: [] })
      expect((yield* goals.get(active.goal.id)).goal.revision).toBe(continuation.detail.goal.revision)
      const complete = yield* goals.reconcileAuditorVerdict({
        goalID: active.goal.id,
        expectedRevision: continuation.detail.goal.revision,
        verdict: {
          decision: "complete",
          rationale: "Independent evidence establishes the full objective, regardless of remaining planning entries.",
          progressMade: true,
        },
      })
      expect(complete.completed).toBe(true)
      expect(complete.detail.goal.status).toBe("completed")
      expect(yield* todos.get(owner)).toEqual(pending)
      expect(yield* todos.get(worker)).toEqual([])
    }),
  )
})
