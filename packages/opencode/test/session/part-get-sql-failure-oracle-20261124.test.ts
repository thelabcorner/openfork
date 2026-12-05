/**
 * Disposable, source-shaped oracle for the LIVE `Session.getPart` failure.
 *
 * The installed screenshot proves only the Drizzle wrapper:
 *   UnknownError: Failed query: select <all PartTable columns> from part ...
 * This file reproduces the native/decode failure classes with the canonical
 * Database service and real file-backed SQLite. Test-only; no live app/DB/service
 * is touched.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { Database as BunDatabase, type SQLQueryBindings } from "bun:sqlite"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { and, eq, sql } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import { Database, type DatabaseShape } from "@opencode-ai/core/database/database"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { PartTable } from "@opencode-ai/core/session/sql"
import { SessionError } from "@opencode-ai/schema/session-error"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { MessageV2 } from "../../src/session/message-v2"

const scratchRoot = path.join(
  process.cwd(),
  "node_modules",
  ".cache",
  "openfork-performance",
  "part-get-oracle",
)

let scratch: string | undefined
const makeScratch = async () => {
  if (!scratch) {
    await mkdir(scratchRoot, { recursive: true })
    scratch = await mkdtemp(path.join(scratchRoot, "run-"))
  }
  return scratch
}
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true })
})

// Only used for deliberately old/corrupt raw fixtures, never for normal schema.
const oldPartDdl = `
  CREATE TABLE part (
    id text PRIMARY KEY NOT NULL,
    message_id text NOT NULL,
    session_id text NOT NULL,
    time_created integer NOT NULL,
    time_updated integer NOT NULL,
    data text NOT NULL
  )
`

type SessionParts = {
  readonly sessionID: SessionID
  readonly messageID: MessageID
  readonly partID: PartID
}

const ids = (suffix: string): SessionParts => ({
  sessionID: SessionID.make(`ses_part_oracle_${suffix}`),
  messageID: MessageID.make(`msg_part_oracle_${suffix}`),
  partID: PartID.make(`prt_part_oracle_${suffix}`),
})

const withDb = <A, E>(
  filename: string,
  use: (db: { readonly write: DatabaseShape; readonly read: DatabaseShape }) => Effect.Effect<A, E, never>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* Database.Service
      return yield* use({ write: database.db, read: database.readDb })
    }).pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped),
  )

const queryPart = (db: DatabaseShape, input: SessionParts) =>
  db
    .select()
    .from(PartTable)
    .where(
      and(
        eq(PartTable.session_id, input.sessionID),
        eq(PartTable.message_id, input.messageID),
        eq(PartTable.id, input.partID),
      ),
    )
    .get()

type ErrorLike = {
  readonly _tag?: string
  readonly name?: string
  readonly message?: string
  readonly operation?: string
  readonly code?: string
  readonly errno?: number
  readonly cause?: Cause.Cause<unknown>
  readonly reason?: {
    readonly _tag?: string
    readonly cause?: { readonly message?: string }
  }
}

const failureShape = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return undefined
  const error = Cause.squash(exit.cause) as ErrorLike
  const inner = (error.cause ? Cause.squash(error.cause) : undefined) as ErrorLike | undefined
  return {
    tag: error._tag,
    name: error.name,
    message: error.message,
    operation: error.operation,
    code: error.code ?? inner?.code,
    errno: error.errno ?? inner?.errno,
    innerTag: inner?._tag,
    innerName: inner?.name,
    innerMessage: inner?.message,
    innerCode: inner?.code,
    innerErrno: inner?.errno,
    innerReason: inner?.reason?._tag,
    innerReasonCause: inner?.reason?.cause?.message,
  }
}

describe("Session.getPart exact query oracle", () => {
  test("valid row returns the row; absent row returns undefined", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "valid.db")
    const id = ids("valid")
    await withDb(filename, ({ write, read }) =>
      Effect.gen(function* () {
        yield* write.run(sql`PRAGMA foreign_keys = OFF`)
        yield* write.run(sql`
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, search_text)
          VALUES (${id.partID}, ${id.messageID}, ${id.sessionID}, 1, 1,
                  ${JSON.stringify({ type: "text", text: "ok" })}, ${"ok"})
        `)
        expect(yield* queryPart(read, id)).toMatchObject({
          id: id.partID,
          message_id: id.messageID,
          session_id: id.sessionID,
          data: { type: "text", text: "ok" },
        })
        expect(yield* queryPart(read, ids("absent"))).toBeUndefined()
      }),
    )
  }, 120_000)

  test("missing or cross-session identity returns undefined; 1/3/6 independent readers stay source-shaped", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "readers.db")
    const id = ids("readers")
    await withDb(filename, ({ write }) =>
      Effect.gen(function* () {
        yield* write.run(sql`PRAGMA foreign_keys = OFF`)
        yield* write.run(sql`
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, search_text)
          VALUES (${id.partID}, ${id.messageID}, ${id.sessionID}, 1, 1,
                  ${JSON.stringify({ type: "tool", tool: "read" })}, ${"read"})
        `)
      }),
    )
    expect(await withDb(filename, ({ read }) => queryPart(read, { ...id, sessionID: SessionID.make("ses_other") }))).toBeUndefined()
    expect(await withDb(filename, ({ read }) => queryPart(read, { ...id, messageID: MessageID.make("msg_other") }))).toBeUndefined()
    expect(await withDb(filename, ({ read }) => queryPart(read, { ...id, partID: PartID.make("prt_other") }))).toBeUndefined()
    for (const count of [1, 3, 6]) {
      const results = await Promise.all(
        Array.from({ length: count }, () => withDb(filename, ({ read }) => queryPart(read, id))),
      )
      expect(results).toHaveLength(count)
      for (const result of results) expect(result?.id).toBe(id.partID)
    }
  }, 120_000)

  test("malformed part.data JSON fails during row mapping, not SQLite execution", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "bad-json.db")
    const id = ids("bad_json")
    await withDb(filename, ({ write, read }) =>
      Effect.gen(function* () {
        yield* write.run(sql`PRAGMA foreign_keys = OFF`)
        yield* write.run(sql`
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
          VALUES (${id.partID}, ${id.messageID}, ${id.sessionID}, 1, 1, ${"{not valid json"})
        `)
        const exit = yield* Effect.exit(queryPart(read, id))
        const shape = failureShape(exit)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(shape?.tag).toBe("EffectDrizzleQueryError")
        expect(shape?.message).toContain("Failed query")
        expect(shape?.innerName).toBe("SyntaxError")
        expect(shape?.innerMessage).toContain("JSON Parse error")

        if (!Exit.isFailure(exit)) throw new Error("expected mapping failure")
        const normalized = MessageV2.fromError(Cause.squash(exit.cause), {
          providerID: ProviderV2.ID.make("test"),
        })
        expect(normalized.name).toBe("UnknownError")
        if (!("data" in normalized) || !normalized.data || typeof normalized.data !== "object") {
          throw new Error("expected normalized data")
        }
        const summary = SessionError.summary(normalized)
        expect("message" in normalized.data ? normalized.data.message : "").toContain("Failed query")
        expect(summary.message).toContain("Failed query")
        expect(summary.message).not.toContain("JSON Parse")
      }),
    )
  }, 120_000)

  test("old quoted schema silently returns DQS literals; unquoted missing columns are the native error", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "old-schema.db")
    const id = ids("old_schema")
    const setup = new BunDatabase(filename)
    try {
      setup.run(oldPartDdl)
      setup.run(
        `INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
         VALUES (?,?,?,?,?,?)`,
        [id.partID, id.messageID, id.sessionID, 1, 1, JSON.stringify({ type: "text", text: "ok" })],
      )
    } finally {
      setup.close()
    }
    const exact = new BunDatabase(filename, { readonly: true })
    try {
      const columns = (exact.query("pragma table_info(part)").all() as Array<{ name: string }>).map((row) => row.name)
      expect(columns).not.toContain("context_compaction")
      expect(columns).not.toContain("tool_identity_version")
      // SQLite DQS compatibility turns unknown double-quoted identifiers into
      // string literals. The production Drizzle SELECT quotes every column, so
      // an old schema can silently return wrong values rather than throw.
      const dqs = exact
        .query<Record<string, SQLQueryBindings>, SQLQueryBindings[]>(
          `select "context_compaction", "tool_identity_version", "id" from part`,
        )
        .get() as Record<string, SQLQueryBindings>
      expect(Object.values(dqs)).toContain("context_compaction")
      expect(Object.values(dqs)).toContain("tool_identity_version")
      expect(Object.values(dqs)).toContain(id.partID)
      let native: unknown
      try {
        exact
          .query<Record<string, SQLQueryBindings>, []>(
            `select context_compaction, tool_identity_version, id from part`,
          )
          .get()
      } catch (error) {
        native = error
      }
      expect(native).toBeInstanceOf(Error)
      expect((native as Error & { code?: string }).code).toBe("SQLITE_ERROR")
      expect((native as Error).message).toContain("no such column: context_compaction")
      const narrow = exact
        .query<{ id: string; session_id: string; message_id: string; data: string }, [string]>(
          `select id, session_id, message_id, data from part where id = ?`,
        )
        .get(id.partID)
      expect(narrow?.id).toBe(id.partID)
      expect(JSON.parse(narrow?.data as string)).toEqual({ type: "text", text: "ok" })
    } finally {
      exact.close()
    }
  }, 120_000)

  test("production WAL readDb returns the committed part for 1/3/6 readers while a writer holds an uncommitted transaction", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "wal-readers.db")
    const id = ids("wal_readers")
    const uncommitted = ids("wal_uncommitted")
    await withDb(filename, ({ write, read }) =>
      Effect.gen(function* () {
        yield* write.run(sql`PRAGMA foreign_keys = OFF`)
        yield* write.run(sql`
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, search_text)
          VALUES (${id.partID}, ${id.messageID}, ${id.sessionID}, 1, 1,
                  ${JSON.stringify({ type: "text", text: "committed" })}, ${"committed"})
        `)
        const writer = new BunDatabase(filename)
        try {
          const mode = writer.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()
          expect(mode?.journal_mode).toBe("wal")
          writer.run("BEGIN IMMEDIATE")
          writer.run(
            `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
             VALUES (?,?,?,?,?,?)`,
            [
              uncommitted.partID,
              uncommitted.messageID,
              uncommitted.sessionID,
              2,
              2,
              JSON.stringify({ type: "text", text: "uncommitted" }),
            ],
          )
          for (const count of [1, 3, 6]) {
            const results = yield* Effect.all(
              Array.from({ length: count }, () => queryPart(read, id)),
              { concurrency: count },
            )
            expect(results).toHaveLength(count)
            for (const result of results) {
              expect(result?.id).toBe(id.partID)
              expect(result?.data).toMatchObject({ type: "text", text: "committed" })
            }
          }
          writer.run("ROLLBACK")
        } finally {
          if (writer.inTransaction) writer.run("ROLLBACK")
          writer.close()
        }
      }),
    )
  }, 120_000)

  test("second-process WAL writer holds uncommitted data while production readDb returns 1/3/6 committed readers", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "wal-second-process.db")
    const ready = path.join(dir, "wal-child.ready")
    const release = path.join(dir, "wal-child.release")
    const id = ids("wal_second_process")
    const child = fileURLToPath(new URL("./fixtures/part-get-wal-writer.ts", import.meta.url))
    let proc: ReturnType<typeof Bun.spawn> | undefined
    await withDb(filename, ({ write, read }) =>
      Effect.gen(function* () {
        yield* write.run(sql`PRAGMA foreign_keys = OFF`)
        yield* write.run(sql`
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, search_text)
          VALUES (${id.partID}, ${id.messageID}, ${id.sessionID}, 1, 1,
                  ${JSON.stringify({ type: "text", text: "committed" })}, ${"committed"})
        `)
        proc = Bun.spawn(["bun", child, filename, ready, release], { stdout: "pipe", stderr: "pipe" })
        try {
          const deadline = Date.now() + 10_000
          while (!(yield* Effect.promise(() => Bun.file(ready).exists())) && Date.now() < deadline) {
            yield* Effect.sleep("25 millis")
          }
          if (!(yield* Effect.promise(() => Bun.file(ready).exists()))) {
            throw new Error("second-process WAL writer did not publish readiness")
          }
          const modeDb = new BunDatabase(filename, { readonly: true })
          try {
            expect(modeDb.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal")
          } finally {
            modeDb.close()
          }
          for (const count of [1, 3, 6]) {
            const results = yield* Effect.all(
              Array.from({ length: count }, () => queryPart(read, id)),
              { concurrency: count },
            )
            expect(results).toHaveLength(count)
            for (const result of results) {
              expect(result?.id).toBe(id.partID)
              expect(result?.data).toMatchObject({ type: "text", text: "committed" })
            }
          }
        } finally {
          yield* Effect.promise(() => Bun.write(release, "release"))
          const exit = yield* Effect.promise(() => proc!.exited)
          expect(exit).toBe(0)
        }
      }),
    )
  }, 120_000)

  test("rollback DELETE mode with an exclusive writer is a native busy control, not production WAL", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "delete-busy.db")
    const id = ids("delete_busy")
    const uncommitted = ids("delete_uncommitted")
    await withDb(filename, ({ write }) =>
      Effect.gen(function* () {
        yield* write.run(sql`PRAGMA foreign_keys = OFF`)
        yield* write.run(sql`
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
          VALUES (${id.partID}, ${id.messageID}, ${id.sessionID}, 1, 1,
                  ${JSON.stringify({ type: "text", text: "committed" })})
        `)
      }),
    )
    const holder = new BunDatabase(filename)
    try {
      holder.run("PRAGMA busy_timeout = 0")
      holder.run("PRAGMA journal_mode = DELETE")
      expect(
        holder.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode,
      ).toBe("delete")
      holder.run("BEGIN EXCLUSIVE")
      holder.run(
        `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
         VALUES (?,?,?,?,?,?)`,
        [
          uncommitted.partID,
          uncommitted.messageID,
          uncommitted.sessionID,
          2,
          2,
          JSON.stringify({ type: "text", text: "uncommitted" }),
        ],
      )
      for (const count of [1, 3, 6]) {
        const readers = Array.from({ length: count }, () => new BunDatabase(filename, { readonly: true }))
        try {
          for (const reader of readers) {
            reader.run("PRAGMA busy_timeout = 0")
            const failure = (() => {
              try {
                reader
                  .query<Record<string, SQLQueryBindings>, SQLQueryBindings[]>(
                    `select "id", "message_id", "session_id", "time_created", "time_updated", "data",
                            "context_compaction", "context_opaque", "context_projection_version",
                            "context_kind", "context_tokens", "context_preview", "context_signed",
                            "context_status", "context_synthetic", "context_ignored",
                            "tool_identity_version", "search_text"
                     from "part" where "session_id" = ? and "message_id" = ? and "id" = ?`,
                  )
                  .get(id.sessionID, id.messageID, id.partID)
                return undefined
              } catch (error) {
                return error
              }
            })()
            expect(failure).toBeInstanceOf(Error)
            expect((failure as Error & { code?: string; errno?: number }).code).toBe("SQLITE_BUSY")
            expect((failure as Error & { errno?: number }).errno).toBe(5)
            expect((failure as Error).message).toContain("locked")
          }
        } finally {
          for (const reader of readers) reader.close()
        }
      }
      holder.run("ROLLBACK")
    } finally {
      if (holder.inTransaction) holder.run("ROLLBACK")
      holder.close()
    }
  }, 120_000)

  test("rollback DELETE mode uncommitted DDL blocks readers, native control only", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "delete-ddl.db")
    const setup = new BunDatabase(filename)
    try {
      setup.run("PRAGMA journal_mode = DELETE")
      setup.run(`create table part (id text primary key, data text not null)`)
      setup.run(`insert into part (id, data) values (?, ?)`, ["prt_ddl", "{}"])
    } finally {
      setup.close()
    }
    const holder = new BunDatabase(filename)
    try {
      holder.run("PRAGMA journal_mode = DELETE")
      holder.run("BEGIN EXCLUSIVE")
      holder.run(`alter table part add column extra text`)
      const reader = new BunDatabase(filename, { readonly: true })
      try {
        reader.run("PRAGMA busy_timeout = 0")
        let failure: unknown
        try {
          reader.query(`select id from part`).get()
        } catch (error) {
          failure = error
        }
        expect((failure as Error & { code?: string }).code).toBe("SQLITE_BUSY")
        expect((failure as Error).message).toContain("locked")
      } finally {
        reader.close()
      }
      holder.run("ROLLBACK")
    } finally {
      if (holder.inTransaction) holder.run("ROLLBACK")
      holder.close()
    }
  }, 120_000)

  test("disposed production Database readDb worker does not resolve as an absent part", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "disposed-reader.db")
    const id = ids("disposed_reader")
    await withDb(filename, ({ write }) =>
      Effect.gen(function* () {
        yield* write.run(sql`PRAGMA foreign_keys = OFF`)
        yield* write.run(sql`
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
          VALUES (${id.partID}, ${id.messageID}, ${id.sessionID}, 1, 1,
                  ${JSON.stringify({ type: "tool", tool: "read" })})
        `)
      }),
    )
    const reader = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          return (yield* Database.Service).readDb
        }).pipe(Effect.provide(Database.layerFromPath(filename))),
      ),
    )
    const exit = await Effect.runPromise(Effect.exit(queryPart(reader, id)))
    const shape = failureShape(exit)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(shape?.tag).toBe("EffectDrizzleQueryError")
    expect(JSON.stringify(shape)).toMatch(/closing|closed/)
  }, 120_000)

  test("a closed read-only handle is a native RangeError, not the Drizzle wrapper", async () => {
    const dir = await makeScratch()
    const filename = path.join(dir, "closed.db")
    const db = new BunDatabase(filename)
    db.run(`create table part (id text primary key)`)
    db.close()
    let failure: unknown
    try {
      db.query(`select id from part`).get()
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).name).toBe("RangeError")
    expect((failure as Error).message).toContain("closed")
  }, 120_000)

})
