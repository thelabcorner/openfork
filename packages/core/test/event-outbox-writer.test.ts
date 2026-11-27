import { expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { eq } from "drizzle-orm"
import { Cause, Effect, Exit, Schema } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database, historyConnectionFile, isHistoryConnection } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventSequenceTable, EventTable } from "@opencode-ai/core/event/sql"
import { EVENT_PAYLOAD_ORPHAN_GRACE_MS, reclaimOrphanedEventPayloads } from "@opencode-ai/core/event-payload"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"

const definition = OxpActivity.HistoryEvent.InvocationAdmitted
const nonDurable = EventV2.define({ type: "test.outbox.nondurable", schema: { value: Schema.String } })

function admitted(request?: Record<string, unknown>) {
  return {
    activityID: OxpActivity.ActivityID.create(),
    invocationID: OxpActivity.InvocationID.create(),
    hostRunID: "host-outbox-test",
    plane: "augmentation" as const,
    tool: "read",
    ...(request === undefined ? {} : { request }),
    startedAt: 1,
    turnKind: "attributed" as const,
  }
}

function graph(filename: string) {
  return AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node]),
    [[Database.node, Database.layerFromPath(filename)]],
  )
}

async function withDb<T>(label: string, body: (filename: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), `openfork-event-outbox-${label}-`))
  const filename = join(dir, "events.db")
  try {
    return await body(filename)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {})
  }
}

function rejectionTag(exit: Exit.Exit<unknown, unknown>): string | undefined {
  if (Exit.isSuccess(exit)) return undefined
  const squashed = Cause.squash(exit.cause) as { _tag?: unknown } | undefined
  return typeof squashed?._tag === "string" ? squashed._tag : undefined
}

test("publishOutbox uses the cached WAL history writer and matches normal publish bytes/sequence", async () => {
  await withDb("parity", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const events = yield* EventV2.Service
          const history = yield* database.historyDb!()
          expect(history).not.toBe(database.db)
          expect(yield* database.historyDb!()).toBe(history)
          expect(isHistoryConnection(history)).toBe(true)
          const expectedPath = yield* Effect.promise(() => realpath(filename))
          expect(historyConnectionFile(history)).toBe(expectedPath)
          const journal = yield* history.get<{ journal_mode: string }>("PRAGMA journal_mode")
          expect(journal?.journal_mode.toLowerCase()).toBe("wal")

          const shared = admitted()
          const normalID = EventV2.ID.create()
          const outboxID = EventV2.ID.create()
          yield* events.publish(definition, shared, { id: normalID })
          yield* events.publishOutbox(definition, shared, { id: outboxID, writer: history, admit: () => Effect.void })

          const rows = yield* database.db.select().from(EventTable).all()
          const normal = rows.find((row) => row.id === normalID)
          const outbox = rows.find((row) => row.id === outboxID)
          expect(normal).toBeDefined()
          expect(outbox).toBeDefined()
          expect(normal?.type).toBe(outbox?.type)
          expect(JSON.stringify(normal?.data)).toBe(JSON.stringify(outbox?.data))
          expect(normal?.seq).toBe(0)
          expect(outbox?.seq).toBe(1)

          let captured: unknown
          yield* events.project(
            definition,
            (_event, writer) =>
              Effect.sync(() => {
                captured = writer
              }),
            { writerAware: true },
          )
          yield* events.publishOutbox(definition, admitted(), {
            id: EventV2.ID.create(),
            writer: history,
            admit: () => Effect.void,
          })
          expect(captured).toBe(history)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("admit and projector writes are atomic with the outbox event and roll back together", async () => {
  await withDb("atomic", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const events = yield* EventV2.Service
          const history = yield* database.historyDb!()
          yield* database.db.run("CREATE TABLE outbox_probe (id INTEGER PRIMARY KEY, seq INTEGER)")

          const committedData = admitted()
          const committedID = EventV2.ID.create()
          yield* events.publishOutbox(definition, committedData, {
            id: committedID,
            writer: history,
            admit: (seq, writer) =>
              writer.run(`INSERT INTO outbox_probe (id, seq) VALUES (1, ${seq})`).pipe(Effect.orDie, Effect.asVoid),
          })
          const committedEvent = yield* database.db
            .select()
            .from(EventTable)
            .where(eq(EventTable.id, committedID))
            .get()
          expect(committedEvent).toBeDefined()
          const committedProbe = yield* database.db.get<{ seq: number }>(
            "SELECT seq FROM outbox_probe WHERE id = 1",
          )
          expect(committedProbe?.seq).toBe(0)

          const rejectedData = admitted()
          const rejectedID = EventV2.ID.create()
          const rejected = yield* Effect.exit(
            events.publishOutbox(definition, rejectedData, {
              id: rejectedID,
              writer: history,
              admit: (seq, writer) =>
                writer.run(`INSERT INTO outbox_probe (id, seq) VALUES (2, ${seq})`).pipe(
                  Effect.orDie,
                  Effect.andThen(Effect.die("synthetic admit rejection")),
                  Effect.asVoid,
                ),
            }),
          )
          expect(Exit.isFailure(rejected)).toBe(true)
          const rejectedEvent = yield* database.db
            .select()
            .from(EventTable)
            .where(eq(EventTable.id, rejectedID))
            .get()
          expect(rejectedEvent).toBeUndefined()
          const rejectedSequence = yield* database.db
            .select()
            .from(EventSequenceTable)
            .where(eq(EventSequenceTable.aggregate_id, rejectedData.activityID))
            .get()
          expect(rejectedSequence).toBeUndefined()
          const rejectedProbe = yield* database.db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM outbox_probe WHERE id = 2",
          )
          expect(rejectedProbe?.count).toBe(0)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("jumbo staging refs, event and admit roll back together on rejection", async () => {
  await withDb("jumbo", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const events = yield* EventV2.Service
          const history = yield* database.historyDb!()
          yield* database.db.run("CREATE TABLE outbox_probe (id INTEGER PRIMARY KEY, seq INTEGER)")

          const jumbo = admitted({ blob: "x".repeat(300_000) })
          const jumboID = EventV2.ID.create()
          yield* events.publishOutbox(definition, jumbo, {
            id: jumboID,
            writer: history,
            admit: (seq, writer) =>
              writer.run(`INSERT INTO outbox_probe (id, seq) VALUES (1, ${seq})`).pipe(Effect.orDie, Effect.asVoid),
          })
          const committed = yield* database.db
            .select()
            .from(EventTable)
            .where(eq(EventTable.id, jumboID))
            .get()
          expect(committed).toBeDefined()

          const before = yield* database.db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM event_payload_meta WHERE refs > 0",
          )
          const rejected = yield* Effect.exit(
            events.publishOutbox(definition, admitted({ blob: "y".repeat(300_000) }), {
              id: EventV2.ID.create(),
              writer: history,
              admit: (seq, writer) =>
                writer.run(`INSERT INTO outbox_probe (id, seq) VALUES (2, ${seq})`).pipe(
                  Effect.orDie,
                  Effect.andThen(Effect.die("synthetic jumbo rejection")),
                  Effect.asVoid,
                ),
            }),
          )
          expect(Exit.isFailure(rejected)).toBe(true)
          const after = yield* database.db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM event_payload_meta WHERE refs > 0",
          )
          expect(after?.count).toBe(before?.count)
          const orphan = yield* database.db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM event_payload_meta WHERE refs = 0",
          )
          expect(orphan?.count ?? 0).toBeGreaterThan(0)
          yield* reclaimOrphanedEventPayloads(database.db, {
            now: Date.now() + EVENT_PAYLOAD_ORPHAN_GRACE_MS + 1_000,
            limit: 8,
          })
          const reclaimed = yield* database.db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM event_payload_meta WHERE refs = 0",
          )
          expect(reclaimed?.count).toBe(0)
          const referenced = yield* database.db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM event_payload_meta WHERE refs > 0",
          )
          expect(referenced?.count ?? 0).toBeGreaterThanOrEqual(1)
          const probe = yield* database.db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM outbox_probe WHERE id = 2",
          )
          expect(probe?.count).toBe(0)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("foreign, primary, and other-file writers are rejected before any write", async () => {
  await withDb("foreign-a", async (filenameA) => {
    await withDb("foreign-b", async (filenameB) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const databaseA = yield* Database.Service
            const eventsA = yield* EventV2.Service
            yield* databaseA.historyDb!()

            yield* Effect.scoped(
              Effect.gen(function* () {
                const databaseB = yield* Database.Service
                const historyB = yield* databaseB.historyDb!()
                for (const writer of [historyB, databaseA.db, databaseA.readDb]) {
                  const exit = yield* Effect.exit(
                    eventsA.publishOutbox(definition, admitted(), {
                      id: EventV2.ID.create(),
                      writer,
                      admit: () => Effect.void,
                    }),
                  )
                  expect(rejectionTag(exit)).toBe("EventV2.OutboxWriterRejected")
                }
                const countB = yield* databaseB.db.get<{ count: number }>(
                  "SELECT COUNT(*) AS count FROM event",
                )
                expect(countB?.count).toBe(0)
              }),
            ).pipe(Effect.provide(graph(filenameB)))

            const countA = yield* databaseA.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event")
            expect(countA?.count).toBe(0)
          }),
        ).pipe(Effect.provide(graph(filenameA))),
      )
    })
  })
})

test("a non-writer-aware projector rejects the outbox path before any write", async () => {
  await withDb("projector", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const events = yield* EventV2.Service
          const history = yield* database.historyDb!()
          yield* events.project(definition, () => Effect.void)
          const exit = yield* Effect.exit(
            events.publishOutbox(definition, admitted(), {
              id: EventV2.ID.create(),
              writer: history,
              admit: () => Effect.void,
            }),
          )
          expect(rejectionTag(exit)).toBe("EventV2.OutboxWriterRejected")
          const row = yield* database.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event")
          expect(row?.count).toBe(0)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("publishOutbox notifies only after the durable event is visible", async () => {
  await withDb("notify", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const events = yield* EventV2.Service
          const history = yield* database.historyDb!()
          let observed = false
          yield* events.listenType(definition, (event) =>
            Effect.gen(function* () {
              const row = yield* database.db
                .select()
                .from(EventTable)
                .where(eq(EventTable.id, event.id))
                .get()
                .pipe(Effect.orDie)
              observed = row !== undefined
            }),
          )
          yield* events.publishOutbox(definition, admitted(), {
            id: EventV2.ID.create(),
            writer: history,
            admit: () => Effect.void,
          })
          expect(observed).toBe(true)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("an already-existing event ID fails closed without a second sequence advance", async () => {
  await withDb("duplicate-id", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const events = yield* EventV2.Service
          const history = yield* database.historyDb!()
          const data = admitted()
          const id = EventV2.ID.create()
          yield* events.publish(definition, data, { id })
          const exit = yield* Effect.exit(
            events.publishOutbox(definition, data, { id, writer: history, admit: () => Effect.void }),
          )
          expect(Exit.isFailure(exit)).toBe(true)
          const row = yield* database.db
            .select()
            .from(EventSequenceTable)
            .where(eq(EventSequenceTable.aggregate_id, data.activityID))
            .get()
          expect(row?.seq).toBe(0)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("publishOutbox rejects non-durable definitions and missing admit before write or notify", async () => {
  await withDb("negative", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const events = yield* EventV2.Service
          const history = yield* database.historyDb!()
          let notified = false
          yield* events.listenType(nonDurable, () =>
            Effect.sync(() => {
              notified = true
            }),
          )
          const nonDurableExit = yield* Effect.exit(
            events.publishOutbox(nonDurable, { value: "x" }, {
              id: EventV2.ID.create(),
              writer: history,
              admit: () => Effect.void,
            }),
          )
          expect(rejectionTag(nonDurableExit)).toBe("EventV2.OutboxWriterRejected")
          expect(notified).toBe(false)
          const missingAdmitExit = yield* Effect.exit(
            events.publishOutbox(definition, admitted(), {
              id: EventV2.ID.create(),
              writer: history,
            }),
          )
          expect(rejectionTag(missingAdmitExit)).toBe("EventV2.OutboxWriterRejected")
          expect(notified).toBe(false)
          const count = yield* database.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event")
          expect(count?.count).toBe(0)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})
