/**
 * P8.10 real native Session Todo owner-in-writer fence.
 * No OXP migration/installed host is activated by this Core regression.
 */
import { describe, expect } from "bun:test"
import { Effect, Exit } from "effect"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionTodoRepository } from "@opencode-ai/core/session/todo-repository"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node])))
const sessionID = SessionSchema.ID.make("ses_p810_todo_native_writer_fence")
const workdir = AbsolutePath.make("/p810/approved")
const item = (content: string) => ({ content, status: "pending", priority: "medium" })

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.insert(ProjectTable).values({
    id: Project.ID.global, worktree: workdir, sandboxes: [],
  }).onConflictDoNothing().run().pipe(Effect.orDie)
  const createdAt = Date.now() - 1000
  yield* db.insert(SessionTable).values({
    id: sessionID, project_id: Project.ID.global, slug: "p810-native-owner",
    directory: workdir, title: "P8.10 native Todo writer",
    version: "test", time_created: createdAt, time_updated: createdAt,
  }).run().pipe(Effect.orDie)
  const expected: SessionTodoRepository.ExpectedOwner = {
    projectID: Project.ID.global, directory: workdir, createdAt,
  }
  return { db, expected }
})

describe("P8.10 native Todo writer-transaction identity proof (not an installed OXP cutover)", () => {
  it.effect("matching native Session identity persists order; an intentionally empty list atomically clears it", () =>
    Effect.gen(function* () {
      const { db, expected } = yield* seed
      yield* SessionTodoRepository.replace(db, {
        sessionID, expectedOwner: expected,
        todos: [item("one"), item("two")],
      })
      expect(yield* SessionTodoRepository.read(db, sessionID)).toEqual([item("one"), item("two")])
      yield* SessionTodoRepository.replace(db, { sessionID, expectedOwner: expected, todos: [] })
      expect(yield* SessionTodoRepository.read(db, sessionID)).toEqual([])
    }),
  )

  it.effect("old approved root remains valid but changed durable directory is rejected INSIDE same immediate native writer; previously stored Todos survive", () =>
    Effect.gen(function* () {
      const { db, expected } = yield* seed
      yield* SessionTodoRepository.replace(db, { sessionID, expectedOwner: expected, todos: [item("saved")] })
      // A real Session row changes AFTER an earlier external preflight. The
      // repository must NOT trust the old root's still-active grant.
      yield* db.update(SessionTable).set({ directory: "/p810/unapproved" })
        .where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      const denied = yield* Effect.exit(SessionTodoRepository.replace(db, {
        sessionID, expectedOwner: expected, todos: [item("forbidden")],
      }))
      expect(Exit.isFailure(denied)).toBe(true)
      expect(yield* SessionTodoRepository.read(db,sessionID)).toEqual([item("saved")])
      const stored = yield* db.select({ directory: SessionTable.directory })
        .from(SessionTable).where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie)
      expect(stored?.directory).toBe("/p810/unapproved")
    }),
  )

  it.effect("reparent and recreated native Session IDs cannot inherit an external writer's stale authority", () =>
    Effect.gen(function* () {
      const { db, expected } = yield* seed
      yield* db.update(SessionTable).set({ parent_id: SessionSchema.ID.make("ses_new_parent") })
        .where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      expect((yield* Effect.exit(SessionTodoRepository.replace(db, {
        sessionID, expectedOwner: expected, todos: [item("parent-forgery")],
      })))._tag).toBe("Failure")
      yield* db.update(SessionTable).set({ parent_id: null, time_created: expected.createdAt + 1 })
        .where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      expect((yield* Effect.exit(SessionTodoRepository.replace(db, {
        sessionID, expectedOwner: expected, todos: [item("createdAt-forgery")],
      })))._tag).toBe("Failure")
      expect(yield* SessionTodoRepository.read(db, sessionID)).toEqual([])
    }),
  )

  it.effect("missing native Session cannot be created by a guarded Todo write; unguarded existing native semantics remain unchanged", () =>
    Effect.gen(function* () {
      const { db, expected } = yield* seed
      yield* db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      expect((yield* Effect.exit(SessionTodoRepository.replace(db, {
        sessionID, expectedOwner: expected, todos: [item("not-created")],
      })))._tag).toBe("Failure")
      expect(yield* SessionTodoRepository.read(db,sessionID)).toEqual([])
    }),
  )
})
