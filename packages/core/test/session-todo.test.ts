import { describe, expect } from "bun:test"
import { asc } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { EventV2 } from "@opencode-ai/core/event"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionTable, TodoTable } from "@opencode-ai/core/session/sql"
import { SessionTodo } from "@opencode-ai/core/session/todo"
import { SessionTodoRepository } from "@opencode-ai/core/session/todo-repository"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionTodo.node])))
const sessionID = SessionV2.ID.make("ses_todo_test")
const otherSessionID = SessionV2.ID.make("ses_todo_test_other")

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values([
      {
        id: sessionID,
        project_id: Project.ID.global,
        slug: "todo",
        directory: "/project",
        title: "todo",
        version: "test",
      },
      {
        id: otherSessionID,
        project_id: Project.ID.global,
        slug: "todo-other",
        directory: "/project",
        title: "todo-other",
        version: "test",
      },
    ])
    .run()
    .pipe(Effect.orDie)
})

describe("SessionTodo", () => {
  it.effect("replaces persisted todos in order and publishes updates", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const todos = yield* SessionTodo.Service
      const published = new Array<EventV2.Payload>()
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type === SessionTodo.Event.Updated.type) published.push(event)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)

      yield* todos.update({
        sessionID,
        todos: [
          { content: "second", status: "pending", priority: "low" },
          { content: "first", status: "in_progress", priority: "high" },
        ],
      })
      expect(yield* todos.get(sessionID)).toEqual([
        { content: "second", status: "pending", priority: "low" },
        { content: "first", status: "in_progress", priority: "high" },
      ])
      expect(
        (yield* db.select().from(TodoTable).orderBy(asc(TodoTable.position)).all().pipe(Effect.orDie)).map((row) => ({
          content: row.content,
          position: row.position,
        })),
      ).toEqual([
        { content: "second", position: 0 },
        { content: "first", position: 1 },
      ])

      yield* todos.update({ sessionID, todos: [{ content: "replacement", status: "completed", priority: "medium" }] })
      expect(yield* todos.get(sessionID)).toEqual([{ content: "replacement", status: "completed", priority: "medium" }])

      yield* todos.update({ sessionID, todos: [] })
      expect(yield* todos.get(sessionID)).toEqual([])
      expect(published.map((event) => event.data)).toEqual([
        {
          sessionID,
          todos: [
            { content: "second", status: "pending", priority: "low" },
            { content: "first", status: "in_progress", priority: "high" },
          ],
        },
        { sessionID, todos: [{ content: "replacement", status: "completed", priority: "medium" }] },
        { sessionID, todos: [] },
      ])
    }),
  )

  it.effect("isolates Sessions and bounds stored content for non-interactive readers", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const todos = yield* SessionTodo.Service

      yield* todos.update({
        sessionID,
        todos: [{ content: "first session", status: "pending", priority: "high" }],
      })
      yield* todos.update({
        sessionID: otherSessionID,
        todos: [{ content: "other session", status: "in_progress", priority: "low" }],
      })
      expect(yield* todos.get(sessionID)).toEqual([
        { content: "first session", status: "pending", priority: "high" },
      ])
      expect(yield* todos.get(otherSessionID)).toEqual([
        { content: "other session", status: "in_progress", priority: "low" },
      ])

      const long = "x".repeat(SessionTodoRepository.BOUNDED_CONTENT_CHARS + 25)
      yield* SessionTodoRepository.replace(db, {
        sessionID,
        todos: [{ content: long, status: "pending", priority: "medium" }],
      })
      const bounded = yield* SessionTodoRepository.readBounded(db, sessionID, 5)
      expect(bounded.total).toBe(1)
      expect(bounded.todos).toHaveLength(1)
      expect(bounded.todos[0]?.content.length).toBe(SessionTodoRepository.BOUNDED_CONTENT_CHARS)
      expect(bounded.todos[0]?.contentTruncated).toBe(true)
      expect(yield* todos.get(otherSessionID)).toEqual([
        { content: "other session", status: "in_progress", priority: "low" },
      ])
    }),
  )
})
