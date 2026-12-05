import { describe, expect } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { DateTime, Effect, Exit, Schema } from "effect"
import { and, desc, eq, sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { EventV2 } from "@opencode-ai/core/event"
import { EventValueTable } from "@opencode-ai/core/event/sql"
import { EventTrace } from "@opencode-ai/core/event-trace"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionMessageProjection } from "@opencode-ai/core/session/message-projection"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionMessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node])))

const sessionID = SessionSchema.ID.make("ses_shell_lookup")
const otherSessionID = SessionSchema.ID.make("ses_shell_lookup_other")
const traceDir = join(process.cwd(), "node_modules", ".cache", "openfork-performance", "shell-index", "test-trace")
mkdirSync(traceDir, { recursive: true })

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values([
      {
        id: sessionID,
        project_id: Project.ID.global,
        slug: "shell-lookup",
        directory: AbsolutePath.make("/project"),
        title: "shell lookup",
        version: "test",
      },
      {
        id: otherSessionID,
        project_id: Project.ID.global,
        slug: "shell-lookup-other",
        directory: AbsolutePath.make("/project"),
        title: "shell lookup other",
        version: "test",
      },
    ])
    .run()
    .pipe(Effect.orDie)
  const events = yield* EventV2.Service
  return { db, events }
})

const start = (
  events: EventV2.Interface,
  session: SessionSchema.ID,
  callID: string,
  messageID: SessionMessage.ID,
  timestamp: number,
) =>
  events.publish(SessionEvent.Shell.Started, {
    sessionID: session,
    messageID,
    timestamp: DateTime.makeUnsafe(timestamp),
    callID,
    command: "echo test",
  })

const end = (
  events: EventV2.Interface,
  session: SessionSchema.ID,
  callID: string,
  timestamp: number,
  output = "done",
) =>
  events.publish(SessionEvent.Shell.Ended, {
    sessionID: session,
    timestamp: DateTime.makeUnsafe(timestamp),
    callID,
    output,
  })

const readShell = (db: Database.Interface["db"], id: SessionMessage.ID) =>
  Effect.gen(function* () {
    const row = yield* db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, id))
      .get()
      .pipe(Effect.orDie)
    if (!row) return undefined
    const message = yield* SessionMessageProjection.decodeRow(db, row).pipe(Effect.orDie)
    return message.type === "shell" ? message : undefined
  })

/** Test-only oracle: the exact legacy full-history decode. */
const legacySelect = (db: Database.Interface["db"], session: SessionSchema.ID, callID: string) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, session), eq(SessionMessageTable.type, "shell")))
      .orderBy(desc(SessionMessageTable.seq))
      .all()
      .pipe(Effect.orDie)
    for (const row of rows) {
      const message = yield* SessionMessageProjection.decodeMutableRow(db, row).pipe(Effect.orDie)
      if (message.type === "shell" && message.callID === callID) return message
    }
    return undefined
  })

const insertRawShell = (
  db: Database.Interface["db"],
  id: string,
  session: SessionSchema.ID,
  seq: number,
  data: string,
) =>
  db
    .run(sql`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data, search_text)
      VALUES (${id}, ${session}, 'shell', ${seq}, ${seq}, ${seq}, ${data}, '')`)
    .pipe(Effect.orDie)

const opclify = (db: Database.Interface["db"], session: SessionSchema.ID, id: SessionMessage.ID) =>
  Effect.gen(function* () {
    const row = yield* db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, id))
      .get()
      .pipe(Effect.orDie)
    if (!row) throw new Error(`Missing shell row ${id}`)
    const raw = Buffer.from(JSON.stringify(row.data))
    const valueID = `${session}:opcl:${id}`
    yield* db
      .insert(EventValueTable)
      .values({
        aggregate_id: session,
        value_id: valueID,
        sha256: createHash("sha256").update(raw).digest("hex"),
        raw_len: raw.byteLength,
        bytes: raw,
        refs: 1,
        time_promoted: Date.now(),
      })
      .run()
      .pipe(Effect.orDie)
    yield* db
      .update(SessionMessageTable)
      .set({ data: { $cdbRef: valueID } as never })
      .where(eq(SessionMessageTable.id, id))
      .run()
      .pipe(Effect.orDie)
    return valueID
  })

const withTrace = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    EventTrace.configure({ directory: traceDir, enabled: true })
    EventTrace.reset()
    return yield* effect.pipe(Effect.ensuring(Effect.sync(() => EventTrace.configure({ enabled: false }))))
  })

const decodeCount = () => EventTrace.state().counters["shell.getCurrentShell.decode"] ?? 0

const withOpcl = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const previous = process.env.OPENCODE_OPCL
    process.env.OPENCODE_OPCL = "1"
    return yield* effect.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_OPCL
          else process.env.OPENCODE_OPCL = previous
        }),
      ),
    )
  })

describe("SessionProjector shell callID lookup", () => {
  it.effect("keeps newest duplicate semantics and falls back to the older surviving shell after deletion", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const callID = "call-shared"
      const older = SessionMessage.ID.make("msg_shell_dup_older")
      const newer = SessionMessage.ID.make("msg_shell_dup_newer")
      yield* start(events, sessionID, callID, older, 1)
      yield* start(events, sessionID, callID, newer, 2)

      expect((yield* legacySelect(db, sessionID, callID))?.id).toBe(newer)
      yield* end(events, sessionID, callID, 3, "newest")
      expect((yield* readShell(db, newer))?.output).toBe("newest")
      expect((yield* readShell(db, older))?.output).toBe("")

      yield* db.delete(SessionMessageTable).where(eq(SessionMessageTable.id, newer)).run().pipe(Effect.orDie)
      expect((yield* legacySelect(db, sessionID, callID))?.id).toBe(older)
      yield* end(events, sessionID, callID, 4, "after-delete")
      expect((yield* readShell(db, older))?.output).toBe("after-delete")
    }),
  )

  it.effect("falls back to the surviving shell after a committed revert", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const callID = "call-revert"
      const boundary = SessionMessage.ID.make("msg_shell_revert_boundary")
      const newer = SessionMessage.ID.make("msg_shell_revert_newer")
      yield* start(events, sessionID, callID, boundary, 1)
      yield* start(events, sessionID, callID, newer, 2)
      yield* events.publish(SessionEvent.RevertEvent.Committed, {
        sessionID,
        messageID: boundary,
        timestamp: DateTime.makeUnsafe(3),
      })
      expect(
        yield* db
          .select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, newer))
          .get()
          .pipe(Effect.orDie),
      ).toBeUndefined()
      yield* end(events, sessionID, callID, 4, "after-revert")
      expect((yield* readShell(db, boundary))?.output).toBe("after-revert")
    }),
  )

  it.effect("resolves an OPCL $cdbRef shell through the legacy fallback and materializes it", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const callID = "call-opcl"
      const messageID = SessionMessage.ID.make("msg_shell_opcl")
      yield* start(events, sessionID, callID, messageID, 1)

      yield* withOpcl(
        Effect.gen(function* () {
          const valueID = yield* opclify(db, sessionID, messageID)
          yield* end(events, sessionID, callID, 2, "opcl")
          const row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.id, messageID))
            .get()
            .pipe(Effect.orDie)
          expect(row?.data).not.toEqual({ $cdbRef: valueID })
          expect((yield* readShell(db, messageID))?.output).toBe("opcl")
          expect(
            yield* db
              .select({ refs: EventValueTable.refs })
              .from(EventValueTable)
              .where(eq(EventValueTable.value_id, valueID))
              .get()
              .pipe(Effect.orDie),
          ).toEqual({ refs: 0 })
        }),
      )
    }),
  )

  it.effect("preserves legacy failure for an unrelated invalid-JSON shell row", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const callID = "call-target"
      yield* start(events, sessionID, callID, SessionMessage.ID.make("msg_shell_target"), 1)
      yield* insertRawShell(db, "msg_shell_invalid_json", sessionID, 900, "{not-json")
      const exit = yield* Effect.exit(end(events, sessionID, callID, 2))
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  it.effect("preserves legacy failure for unrelated rows with missing or non-text callID", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const callID = "call-target"
      yield* start(events, sessionID, callID, SessionMessage.ID.make("msg_shell_target"), 1)
      yield* insertRawShell(
        db,
        "msg_shell_missing_callid",
        sessionID,
        900,
        JSON.stringify({ type: "shell", command: "echo", output: "", time: { created: 1 } }),
      )
      expect(Exit.isFailure(yield* Effect.exit(end(events, sessionID, callID, 2)))).toBe(true)

      yield* db
        .delete(SessionMessageTable)
        .where(eq(SessionMessageTable.id, SessionMessage.ID.make("msg_shell_missing_callid")))
        .run()
        .pipe(Effect.orDie)
      yield* insertRawShell(
        db,
        "msg_shell_numeric_callid",
        sessionID,
        901,
        JSON.stringify({ type: "shell", callID: 123, command: "echo", output: "", time: { created: 1 } }),
      )
      expect(Exit.isFailure(yield* Effect.exit(end(events, sessionID, callID, 3)))).toBe(true)
    }),
  )

  it.effect("declares the narrow residual: an unrelated schema-invalid row is skipped by the fast path", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const callID = "call-target"
      const target = SessionMessage.ID.make("msg_shell_schema_target")
      yield* start(events, sessionID, callID, target, 1)
      yield* insertRawShell(
        db,
        "msg_shell_schema_invalid",
        sessionID,
        900,
        JSON.stringify({ type: "shell", callID: "call-other" }),
      )

      // The legacy `.all()` JSON-parses this row and then the decode loop
      // reaches it first, so the old implementation fails.
      expect(Exit.isFailure(yield* Effect.exit(legacySelect(db, sessionID, callID)))).toBe(true)

      // The fast path proves the row is valid JSON with a text callID; the
      // exact predicate skips it and decodes only the matched target.
      yield* end(events, sessionID, callID, 2, "target")
      expect((yield* readShell(db, target))?.output).toBe("target")
    }),
  )

  it.effect("isolates shell lookup by session", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const callID = "call-shared"
      const mine = SessionMessage.ID.make("msg_shell_mine")
      const theirs = SessionMessage.ID.make("msg_shell_theirs")
      yield* start(events, sessionID, callID, mine, 1)
      yield* start(events, otherSessionID, callID, theirs, 2)
      yield* end(events, sessionID, callID, 3, "mine")
      expect((yield* readShell(db, mine))?.output).toBe("mine")
      expect((yield* readShell(db, theirs))?.output).toBe("")
    }),
  )

  it.effect("decodes exactly one row on the fast path and one per legacy fallback candidate", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const ids = Array.from({ length: 20 }, (_, index) => SessionMessage.ID.make(`msg_shell_count_${index}`))
      for (let index = 0; index < ids.length; index++) {
        yield* start(events, sessionID, `call-${index}`, ids[index]!, index + 1)
      }

      yield* withTrace(
        Effect.gen(function* () {
          yield* end(events, sessionID, "call-19", 100, "newest")
          expect(decodeCount()).toBe(1)
        }),
      )
      yield* withTrace(
        Effect.gen(function* () {
          yield* end(events, sessionID, "call-0", 101, "oldest")
          expect(decodeCount()).toBe(1)
        }),
      )

      // A resolvable OPCL row that is newer than the target forces the legacy
      // path to decode that candidate and then the target.
      const target = SessionMessage.ID.make("msg_shell_count_target")
      const other = SessionMessage.ID.make("msg_shell_count_opcl")
      yield* start(events, sessionID, "call-count-target", target, 200)
      yield* start(events, sessionID, "call-count-opcl", other, 201)
      yield* withOpcl(
        Effect.gen(function* () {
          yield* opclify(db, sessionID, other)
          yield* withTrace(
            Effect.gen(function* () {
              yield* end(events, sessionID, "call-count-target", 202, "target")
              expect(decodeCount()).toBe(2)
            }),
          )
        }),
      )
      expect((yield* readShell(db, target))?.output).toBe("target")
    }),
  )

  it.effect("uses the session/type/seq index and no full session_message scan", () =>
    Effect.gen(function* () {
      const { db } = yield* setup
      const plan = (yield* db.all(sql`EXPLAIN QUERY PLAN
        SELECT id FROM session_message
        WHERE session_id = ${sessionID} AND type = 'shell'
          AND (CASE WHEN json_valid(${SessionMessageTable.data}) THEN
            CASE WHEN json_type(${SessionMessageTable.data}) = 'object'
              AND json_type(${SessionMessageTable.data}, '$.callID') = 'text'
            THEN json_extract(${SessionMessageTable.data}, '$.callID') = ${"call-1"}
            ELSE 0 END
          ELSE 0 END = 1)
        ORDER BY seq DESC LIMIT 1`)) as unknown as Array<{ detail: string }>
      const details = plan.map((row) => row.detail)
      expect(details.some((detail) => detail.includes("session_message_session_type_seq_idx"))).toBe(true)
      expect(details.some((detail) => detail.startsWith("SCAN session_message"))).toBe(false)

      const preflightPlan = (yield* db.all(sql`EXPLAIN QUERY PLAN
        SELECT id FROM session_message
        WHERE session_id = ${sessionID} AND type = 'shell'
          AND (CASE WHEN json_valid(${SessionMessageTable.data}) THEN
            CASE WHEN json_type(${SessionMessageTable.data}) = 'object'
              AND json_type(${SessionMessageTable.data}, '$.callID') = 'text'
              AND coalesce(json_type(${SessionMessageTable.data}, '$.$cdbRef'), 'null') <> 'text'
            THEN 0 ELSE 1 END
          ELSE 1 END = 1)
        LIMIT 1`)) as unknown as Array<{ detail: string }>
      expect(
        preflightPlan.some((row) => row.detail.includes("session_message_session_type_seq_idx")),
      ).toBe(true)
    }),
  )

  it.effect("reads the real encoded shell shape and adds no sidecar/producer write", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const callID = "call-shape"
      const messageID = SessionMessage.ID.make("msg_shell_shape")
      yield* start(events, sessionID, callID, messageID, 1)
      expect(
        yield* db.get(sql`SELECT json_extract(data, '$.callID') AS callID FROM session_message WHERE id = ${messageID}`),
      ).toEqual({ callID })
      expect(
        yield* db.get(sql`SELECT name FROM sqlite_master WHERE type='table' AND name='session_message_shell_call'`),
      ).toBeUndefined()
      expect(yield* db.get(sql`SELECT count(*) AS c FROM session_message`)).toEqual({ c: 1 })
      yield* end(events, sessionID, callID, 2, "shape")
      expect((yield* readShell(db, messageID))?.output).toBe("shape")
    }),
  )

  it.effect("matches the legacy newest-first selection for rank 0 and the oldest shell", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const ids = Array.from({ length: 5 }, (_, index) => SessionMessage.ID.make(`msg_shell_rank_${index}`))
      for (let index = 0; index < ids.length; index++) {
        yield* start(events, sessionID, `call-${index}`, ids[index]!, index + 1)
      }
      for (const [callID, timestamp] of [
        ["call-4", 20],
        ["call-0", 21],
      ] as const) {
        const expected = yield* legacySelect(db, sessionID, callID)
        expect(expected).toBeDefined()
        yield* end(events, sessionID, callID, timestamp, callID)
        expect((yield* readShell(db, expected!.id))?.output).toBe(callID)
      }
    }),
  )
})
