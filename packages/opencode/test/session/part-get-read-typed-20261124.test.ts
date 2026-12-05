import { Database as BunDatabase } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { and, eq, sql } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PartTable } from "@opencode-ai/core/session/sql"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([SessionNs.node, MessageV2.node, SessionProjector.node])))

const withSession = <A, E, R>(fn: (input: { session: SessionNs.Interface; sessionID: SessionID }) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})
      return { session, sessionID: created.id }
    }),
    fn,
    (input) => input.session.remove(input.sessionID).pipe(Effect.ignore),
  )

const addTextPart = Effect.fn("Test.addTextPart")(function* (sessionID: SessionID) {
  const session = yield* SessionNs.Service
  const messageID = MessageID.ascending()
  const partID = PartID.ascending()
  yield* session.updateMessage({
    id: messageID,
    sessionID,
    role: "user",
    agent: "build",
    model: { providerID: "test", modelID: "test-model" } as never,
    time: { created: Date.now() },
  } as never)
  yield* session.updatePart({
    id: partID,
    sessionID,
    messageID,
    type: "text",
    text: "probe",
  })
  return { partID, messageID }
})

const rawScratch = () => mkdtemp(path.join(os.tmpdir(), "openfork-part-read-"))

const rawHeldWriterReads = async (journal: "WAL" | "DELETE", readers: number) => {
  const dir = await rawScratch()
  const file = path.join(dir, "probe.db")
  const writer = new BunDatabase(file)
  const outcomes: Array<{ ok: boolean; name?: string; code?: string; message?: string }> = []
  try {
    writer.run(`PRAGMA journal_mode = ${journal}`)
    writer.run("CREATE TABLE part (id text primary key, message_id text not null, session_id text not null, data text not null)")
    writer.run("INSERT INTO part VALUES ('prt_probe','msg_probe','ses_probe','{\"type\":\"text\",\"text\":\"ok\"}')")
    writer.run("BEGIN EXCLUSIVE")
    for (let index = 0; index < readers; index++) {
      const reader = new BunDatabase(file, { readonly: true })
      try {
        reader.run("PRAGMA busy_timeout = 0")
        const row = reader
          .query(
            `select "id", "message_id", "session_id", "data" from "part" where "session_id" = ? and "message_id" = ? and "id" = ?`,
          )
          .get("ses_probe", "msg_probe", "prt_probe") as { id?: string } | null
        outcomes.push({ ok: row?.id === "prt_probe" })
      } catch (error) {
        const e = error as { name?: string; code?: string; message?: string }
        outcomes.push({ ok: false, name: e?.name, code: e?.code, message: e?.message })
      } finally {
        reader.close()
      }
    }
    writer.run("ROLLBACK")
  } finally {
    try {
      writer.close()
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
  return outcomes
}

describe("Session.getPart read oracle", () => {
  it.instance("returns a valid part and undefined for absent/cross-session identity", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* addTextPart(sessionID)
        const found = yield* session.getPart({ sessionID, ...ids })
        expect(found).toMatchObject({ id: ids.partID, sessionID, messageID: ids.messageID, type: "text" })
        expect(yield* session.getPart({ sessionID, ...ids, partID: PartID.make("prt_absent") })).toBeUndefined()
        expect(
          yield* session.getPart({ sessionID: SessionID.make("ses_foreign"), ...ids }),
        ).toBeUndefined()
      }),
    ),
  )

  it.instance("corrupt part.data is a typed PartRead failure, never a defect or missing row", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* addTextPart(sessionID)
        const database = yield* Database.Service
        yield* database.db
          .run(sql`UPDATE part SET data = ${"{not valid json"} WHERE id = ${ids.partID} AND session_id = ${sessionID}`)
          .pipe(Effect.orDie)

        const exit = yield* Effect.exit(session.getPart({ sessionID, ...ids }))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(false)
          expect(Cause.squash(exit.cause)).toMatchObject({
            _tag: "SessionPartReadError",
            kind: "part_data_corrupt",
            operation: "getPart",
          })
        }
      }),
    ),
  )

  it.instance("WAL readers succeed under a held writer; DELETE readers fail SQLITE_BUSY", () =>
    Effect.gen(function* () {
      const wal = yield* Effect.promise(() => rawHeldWriterReads("WAL", 3))
      expect(wal.every((outcome) => outcome.ok)).toBe(true)
      const del = yield* Effect.promise(() => rawHeldWriterReads("DELETE", 3))
      expect(del.some((outcome) => outcome.ok === false && outcome.code === "SQLITE_BUSY")).toBe(true)
    }),
  )

  it.instance("canonical readDb/withScanDb stay readable under a held WAL writer and release cleanly", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      if (database.filename === ":memory:") return
      const holder = new BunDatabase(database.filename)
      let error: unknown
      try {
        holder.run("PRAGMA busy_timeout = 0")
        holder.run("BEGIN EXCLUSIVE")
        for (const readers of [1, 3, 6]) {
          const rows = yield* Effect.forEach(
            Array.from({ length: readers }, (_, index) => index),
            () => database.readDb.get<{ n: number }>(sql`SELECT 1 AS n`),
            { concurrency: readers },
          )
          expect(rows).toHaveLength(readers)
          expect(rows.every((row) => row?.n === 1)).toBe(true)
        }
        if (!database.withScanDb) return
        for (const readers of [1, 3, 6]) {
          const rows = yield* Effect.forEach(
            Array.from({ length: readers }, (_, index) => index),
            () =>
              database.withScanDb!((reader) => reader.get<{ n: number }>(sql`SELECT 1 AS n`)),
            { concurrency: readers },
          )
          expect(rows).toHaveLength(readers)
          expect(rows.every((row) => row?.n === 1)).toBe(true)
        }
      } catch (cause) {
        error = cause
      } finally {
        try {
          holder.run("ROLLBACK")
        } catch {}
        holder.close()
      }
      if (error) throw error
      const post = yield* database.readDb.get<{ n: number }>(sql`SELECT 1 AS n`)
      expect(post?.n).toBe(1)
    }),
  )
})

