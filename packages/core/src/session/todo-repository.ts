export * as SessionTodoRepository from "./todo-repository"

import { asc, eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { SessionTodo } from "@opencode-ai/schema/session-todo"
import { Database } from "../database/database"
import { SessionSchema } from "./schema"
import { SessionTable, TodoTable } from "./sql"

/**
 * Storage semantics shared by the V1 and current/Core Session todo services.
 *
 * The repository owns only the durable native Todo representation: the list is
 * addressed by Session and replaced atomically in caller-supplied order. Event
 * publication, read-lane selection, and lifecycle scoping stay with each
 * runtime adapter so V1 does not inherit current/V2 transport ownership.
 */

/** Durable row/column limits used before untrusted Todo data reaches an audit prompt. */
export const BOUNDED_CONTENT_CHARS = 512
export const BOUNDED_FIELD_CHARS = 128

export interface BoundedTodo extends SessionTodo.Info {
  /** The stored content exceeded the bounded row projection. */
  readonly contentTruncated: boolean
  /** The stored status/priority exceeded the bounded attribute projection. */
  readonly attributeTruncated: boolean
}

export const read = (
  database: Database.DatabaseShape,
  sessionID: SessionSchema.ID,
): Effect.Effect<SessionTodo.Info[]> =>
  database
    .select()
    .from(TodoTable)
    .where(eq(TodoTable.session_id, sessionID))
    .orderBy(asc(TodoTable.position))
    .all()
    .pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          content: row.content,
          status: row.status,
          priority: row.priority,
        })),
      ),
      Effect.orDie,
    )

/**
 * Bounded list projection for non-interactive consumers such as the independent
 * Goal auditor. It avoids loading an unbounded number of rows or unbounded Todo
 * content into memory while still reporting an explicit total.
 */
export const readBounded = (
  database: Database.DatabaseShape,
  sessionID: SessionSchema.ID,
  limit: number,
): Effect.Effect<{ readonly todos: ReadonlyArray<BoundedTodo>; readonly total: number }> =>
  Effect.gen(function* () {
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)))
    // One statement: the windowed count is evaluated over the full filtered
    // set before LIMIT, so a concurrent replacement cannot produce a total
    // from a different snapshot than these rows.
    const rows = yield* database
      .select({
        content: sql<string>`substr(${TodoTable.content}, 1, ${BOUNDED_CONTENT_CHARS})`,
        contentLength: sql<number>`length(${TodoTable.content})`,
        status: sql<string>`substr(${TodoTable.status}, 1, ${BOUNDED_FIELD_CHARS})`,
        statusLength: sql<number>`length(${TodoTable.status})`,
        priority: sql<string>`substr(${TodoTable.priority}, 1, ${BOUNDED_FIELD_CHARS})`,
        priorityLength: sql<number>`length(${TodoTable.priority})`,
        total: sql<number>`count(*) OVER ()`,
      })
      .from(TodoTable)
      .where(eq(TodoTable.session_id, sessionID))
      .orderBy(asc(TodoTable.position))
      .limit(bounded)
      .all()
      .pipe(Effect.orDie)
    return {
      todos: rows.map((row) => ({
        content: row.content,
        status: row.status,
        priority: row.priority,
        contentTruncated: Number(row.contentLength) > BOUNDED_CONTENT_CHARS,
        attributeTruncated:
          Number(row.statusLength) > BOUNDED_FIELD_CHARS ||
          Number(row.priorityLength) > BOUNDED_FIELD_CHARS,
      })),
      total: Number(rows[0]?.total ?? 0),
    }
  })

/**
 * The optional native Session-owner fence applies ONLY when an external
 * supervisor has already authenticated an existing Session. Checking a
 * Session row BEFORE this transaction is insufficient: it can be rehomed,
 * reparented, deleted/recreated or rebound between that check and Todo SQL.
 * This is an immutable identity snapshot, NEVER a caller-supplied root grant.
 */
export interface ExpectedOwner {
  readonly projectID: string
  readonly directory: string
  readonly workspaceID?: string
  readonly parentID?: string
  readonly createdAt: number
}

export class TodoOwnerChanged extends Error {
  override readonly name = "SessionTodoOwnerChanged"
  constructor() {
    super("Native Session owner changed before Todo replacement")
  }
}

export const replace = (
  database: Database.DatabaseShape,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly todos: ReadonlyArray<SessionTodo.Info>
    readonly expectedOwner?: ExpectedOwner
  },
): Effect.Effect<void> => {
  // A Drizzle transaction exposes SQL builders but not the raw $client.
  // Accept only the common query surface, so this guard always runs on the
  // actual BEGIN IMMEDIATE transaction handle rather than the outer database.
  const perform = (tx: Pick<Database.DatabaseShape, "select" | "delete" | "insert">) => Effect.gen(function* () {
    if (input.expectedOwner) {
      // BEGIN IMMEDIATE reserves the native WAL writer before the identity
      // SELECT, so another native writer cannot change the Session after we
      // validate it but before delete/insert and COMMIT. No native event or
      // OXP original-history operation is performed in this transaction.
      const current = yield* tx.select({
        projectID: SessionTable.project_id,
        directory: SessionTable.directory,
        workspaceID: SessionTable.workspace_id,
        parentID: SessionTable.parent_id,
        createdAt: SessionTable.time_created,
      }).from(SessionTable).where(eq(SessionTable.id, input.sessionID)).get().pipe(Effect.orDie)
      const expected = input.expectedOwner
      if (
        !current ||
        current.projectID !== expected.projectID ||
        current.directory !== expected.directory ||
        (current.workspaceID ?? undefined) !== expected.workspaceID ||
        (current.parentID ?? undefined) !== expected.parentID ||
        current.createdAt !== expected.createdAt
      ) return yield* Effect.fail(new TodoOwnerChanged())
    }
    yield* tx.delete(TodoTable).where(eq(TodoTable.session_id, input.sessionID)).run()
    if (input.todos.length === 0) return
    yield* tx.insert(TodoTable).values(
      input.todos.map((todo, position) => ({
        session_id: input.sessionID,
        content: todo.content,
        status: todo.status,
        priority: todo.priority,
        position,
      })),
    ).run()
  })
  // A guarded external write must take the native writer BEFORE reading the
  // owner. Ordinary in-process Todo callers retain their previous transaction
  // behavior and never inherit an external principal constraint.
  return (
    input.expectedOwner
      ? database.transaction(perform, { behavior: "immediate" })
      : database.transaction(perform)
  ).pipe(Effect.orDie)
}
