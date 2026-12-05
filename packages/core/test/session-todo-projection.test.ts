import { describe, expect } from "bun:test"
import { DateTime, Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { makeRunnerHistoryProjection } from "@opencode-ai/core/session/runner/history-projection"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionTodoProjection } from "@opencode-ai/core/session/todo-projection"
import { SessionTodoRepository, type BoundedTodo } from "@opencode-ai/core/session/todo-repository"
import { SessionTurnProvenance } from "@opencode-ai/core/session/turn-provenance"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionTodoProjection.node]),
  ),
)

const sessionID = SessionSchema.ID.make("ses_todo_projection")
const directory = AbsolutePath.make("/todo/projection")

const setup = Effect.gen(function* () {
  const database = yield* Database.Service
  yield* database.db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* database.db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: sessionID,
      directory,
      title: "Todo projection",
      version: "test",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  return database
})

const todo = (content: string, status = "pending", priority = "medium"): BoundedTodo => ({
  content,
  status,
  priority,
  contentTruncated: false,
  attributeTruncated: false,
})

describe("SessionTodoProjection", () => {
  it.effect("publishes replaceable host state and never writes privileged System context", () =>
    Effect.gen(function* () {
      const { db, readDb } = yield* setup
      const events = yield* EventV2.Service
      const projection = yield* SessionTodoProjection.Service
      const history = yield* makeRunnerHistoryProjection({ events, readDb, sessionID })
      const reconcile = Effect.fnUntraced(function* () {
        return yield* projection.reconcile({ sessionID, effective: yield* history.stateProjections(-1) })
      })

      expect((yield* reconcile()).published).toBe(0)

      yield* SessionTodoRepository.replace(db, {
        sessionID,
        todos: [
          { content: '<script>alert("plan")</script>', status: "in_progress", priority: "high" },
          { content: "second step", status: "pending", priority: "low" },
        ],
      })
      expect((yield* reconcile()).published).toBe(1)
      let state = yield* history.stateProjections(-1)
      const initial = state.messages.get(SessionTurnProvenance.Source.SessionTodoState)!
      expect(initial.type).toBe("synthetic")
      expect(initial.provenance).toMatchObject({ owner: "host", source: "session.todo" })
      expect(initial.text).toContain('state="current"')
      expect(initial.text).toContain("&lt;script&gt;")
      expect(initial.text).not.toContain("<script>")
      expect(initial.text).toContain("second step")
      expect((yield* reconcile()).published).toBe(0)

      yield* SessionTodoRepository.replace(db, {
        sessionID,
        todos: [{ content: "revised step", status: "completed", priority: "medium" }],
      })
      expect((yield* reconcile()).published).toBe(1)
      state = yield* history.stateProjections(-1)
      const revised = state.messages.get(SessionTurnProvenance.Source.SessionTodoState)!
      expect(revised.id).not.toBe(initial.id)
      expect(revised.text).toContain("revised step")

      yield* SessionTodoRepository.replace(db, { sessionID, todos: [] })
      expect((yield* reconcile()).published).toBe(1)
      state = yield* history.stateProjections(-1)
      expect(state.messages.get(SessionTurnProvenance.Source.SessionTodoState)?.text).toContain('state="none"')
      expect((yield* reconcile()).published).toBe(0)
      yield* history.close
    }),
  )

  it.effect("republishes explicit current truth after compaction even when the plan is empty", () =>
    Effect.gen(function* () {
      const { db, readDb } = yield* setup
      const events = yield* EventV2.Service
      const projection = yield* SessionTodoProjection.Service
      yield* SessionTodoRepository.replace(db, { sessionID, todos: [todo("work")] })
      const history = yield* makeRunnerHistoryProjection({ events, readDb, sessionID })
      const reconcile = Effect.fnUntraced(function* () {
        return yield* projection.reconcile({ sessionID, effective: yield* history.stateProjections(-1) })
      })
      expect((yield* reconcile()).published).toBe(1)
      yield* SessionTodoRepository.replace(db, { sessionID, todos: [] })
      expect((yield* reconcile()).published).toBe(1)

      yield* events.publish(SessionEvent.Compaction.Ended, {
        sessionID,
        messageID: SessionMessage.ID.make("msg_todo_projection_compaction"),
        timestamp: DateTime.makeUnsafe(100),
        reason: "manual",
        text: "summary may mention an older todo plan",
        recent: "recent work",
      })
      const reset = yield* history.stateProjections(-1)
      expect(reset.resetBoundary).toBe(SessionMessage.ID.make("msg_todo_projection_compaction"))
      expect(reset.messages.size).toBe(0)
      expect((yield* reconcile()).published).toBe(1)
      const after = yield* history.stateProjections(-1)
      expect(after.messages.get(SessionTurnProvenance.Source.SessionTodoState)?.text).toContain('state="none"')
      expect((yield* reconcile()).published).toBe(0)
      yield* history.close
    }),
  )

  it.effect("marks oversized plans partial and forbids unsafe whole-list replacement", () =>
    Effect.gen(function* () {
      const { db, readDb } = yield* setup
      const events = yield* EventV2.Service
      const projection = yield* SessionTodoProjection.Service
      yield* SessionTodoRepository.replace(db, {
        sessionID,
        todos: Array.from({ length: 60 }, (_, index) => ({
          content: `<script>${index}</script>${"&".repeat(700)}`,
          status: "in_progress",
          priority: "high",
        })),
      })
      const history = yield* makeRunnerHistoryProjection({ events, readDb, sessionID })
      expect(
        (yield* projection.reconcile({ sessionID, effective: yield* history.stateProjections(-1) })).published,
      ).toBe(1)
      const text = (yield* history.stateProjections(-1)).messages.get(
        SessionTurnProvenance.Source.SessionTodoState,
      )!.text
      expect(text.length).toBeLessThanOrEqual(SessionTodoProjection.MAX_RENDER_CHARS)
      expect(text).toContain("PARTIAL")
      expect(text).toContain("Do NOT call todowrite")
      expect(text).toContain("omitted")
      expect(text).toContain("&lt;script&gt;")
      expect(text).not.toContain("<script>")
      expect(text.match(/<todo /g)?.length).toBe(text.match(/<\/todo>/g)?.length)
      yield* history.close
    }),
  )

  it.effect("splits unavailable, empty, and recovered plans without treating stale state as current", () =>
    Effect.gen(function* () {
      const unavailable = SessionTodoProjection.plan({ status: "unavailable" }, false, false)
      expect(unavailable).toBeUndefined()

      const unavailableWithPrior = SessionTodoProjection.plan({ status: "unavailable" }, true, false)!
      expect(unavailableWithPrior.text).toContain('state="unavailable"')
      expect(unavailableWithPrior.text).toContain("stale")
      expect(unavailableWithPrior.text).toContain("Do not assume the plan is empty")

      const emptyAfterCompaction = SessionTodoProjection.plan(
        { status: "available", todos: [], total: 0 },
        false,
        true,
      )!
      expect(emptyAfterCompaction.text).toContain('state="none"')

      const recovered = SessionTodoProjection.plan(
        { status: "available", todos: [todo("recovered")], total: 1 },
        true,
        false,
      )!
      expect(recovered.text).toContain('state="current"')
      expect(recovered.text).toContain("recovered")
      expect(recovered.ref).not.toBe(unavailableWithPrior.ref)
    }),
  )
})
