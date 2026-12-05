import { describe, expect } from "bun:test"
import { Effect, Exit } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionTodo } from "@opencode-ai/core/session/todo"
import { Todo } from "@/session/todo"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, Todo.node, SessionTodo.node])))
const directory = AbsolutePath.make(process.cwd())
const first = SessionSchema.ID.make("ses_shared_todo_v1")
const second = SessionSchema.ID.make("ses_shared_todo_v2")
const projectID = Project.ID.make("shared-todo-parity")
const initial = [
  { content: "first in storage order", status: "in_progress", priority: "low" },
  { content: "second in storage order", status: "pending", priority: "high" },
]
const other = [{ content: "other session plan", status: "pending", priority: "medium" }]
const replacement = [{ content: "replacement", status: "completed", priority: "high" }]

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({ id: projectID, worktree: directory, sandboxes: [] }).run().pipe(Effect.orDie)
  for (const id of [first, second]) {
    yield* db
      .insert(SessionTable)
      .values({ id, project_id: projectID, slug: id, directory, title: id, version: "test" })
      .run()
      .pipe(Effect.orDie)
  }
})

describe("native Todo runtime adapter parity", () => {
  it.effect("V1 and Core observe the same ordered, session-scoped plan and publish exactly one event per committed replacement", () =>
    Effect.gen(function* () {
      yield* setup
      const v1 = yield* Todo.Service
      const core = yield* SessionTodo.Service
      const events = yield* EventV2.Service
      const published: EventV2.Payload[] = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type === SessionTodo.Event.Updated.type) published.push(event)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)

      yield* v1.update({ sessionID: first, todos: initial })
      expect(yield* core.get(first)).toEqual(initial)
      yield* core.update({ sessionID: second, todos: other })
      expect(yield* v1.get(second)).toEqual(other)
      expect(yield* v1.get(first)).toEqual(initial)

      yield* core.update({ sessionID: first, todos: replacement })
      expect(yield* v1.get(first)).toEqual(replacement)

      // This deliberately violates a real NOT NULL constraint after the old
      // list has been deleted inside the replacement transaction. Neither
      // adapter may leave an empty/partial plan or emit a success event.
      const invalid = [
        { content: "must roll back too", status: "pending", priority: "medium" },
        { content: null as unknown as string, status: "pending", priority: "medium" },
      ]
      for (const adapter of [v1, core]) {
        const exit = yield* adapter.update({ sessionID: first, todos: invalid }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(yield* v1.get(first)).toEqual(replacement)
        expect(yield* core.get(first)).toEqual(replacement)
        expect(yield* core.get(second)).toEqual(other)
      }

      yield* v1.update({ sessionID: first, todos: [] })
      expect(yield* core.get(first)).toEqual([])
      expect(yield* v1.get(second)).toEqual(other)
      // The real native V1 service forwards an optional supervisor's exact
      // durable owner to the SQL transaction, but MUST NOT publish that
      // authority snapshot through the public todo.updated event grammar.
      const { db } = yield* Database.Service
      const current = yield* db.select({ createdAt: SessionTable.time_created })
        .from(SessionTable).where(eq(SessionTable.id, first)).get().pipe(Effect.orDie)
      expect(current).toBeDefined()
      const expectedOwner = { projectID, directory, createdAt: current!.createdAt }
      yield* v1.update({ sessionID: first, todos: replacement, expectedOwner })
      expect(yield* core.get(first)).toEqual(replacement)
      expect(JSON.stringify(published.at(-1)?.data)).not.toContain("expectedOwner")
      expect(published.map((event) => event.data)).toEqual([
        { sessionID: first, todos: initial },
        { sessionID: second, todos: other },
        { sessionID: first, todos: replacement },
        { sessionID: first, todos: [] },
        { sessionID: first, todos: replacement },
      ])
    }),
  )
})
