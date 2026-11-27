/**
 * Focused actual-seam proof for `EventV2.publishWithAdmission`.
 *
 * This is the opt-in transaction-join primitive at the canonical EventV2 owner.
 * It is not a production caller: the test supplies a test-only OXP `admit`
 * callback that writes the activity/invocation rows through the EventV2
 * transaction, and the real OXP history projector writes the pointer row with
 * the same writer. The normal `publish`/`publishOutbox` paths are unchanged.
 *
 * Disposable file-backed DBs only; no live DB/app/sidecar.
 */
import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { and, eq } from "drizzle-orm"
import { Cause, Effect, Exit, Option, Stream } from "effect"
import { Event } from "@opencode-ai/schema/event"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { admittedData, settledData } from "@opencode-ai/core/oxp-activity/history-envelope"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpInvocationTable, OxpParentActivityTable } from "@opencode-ai/core/oxp-activity/sql"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = join(PACKAGE_ROOT, "node_modules", ".cache", "openfork-performance", "oxp-admission")
const OWNER = "owner-atomic"

type NativeRow = Record<string, unknown>

const makeTemp = async (label: string) => {
  await mkdir(SCRATCH_ROOT, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH_ROOT, `atomic-seam-${label}-`))
  return { dir, filename: join(dir, "atomic.db") }
}

const removeTemp = async (dir: string) => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

const layerFor = (filename: string) =>
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, OxpHistoryProjector.node]),
    [[Database.node, Database.layerFromPath(filename)]],
  )

const withDb = async <A>(
  label: string,
  body: (input: {
    readonly filename: string
    readonly events: EventV2.Interface
    readonly db: any
    readonly native: NativeSQLite
  }) => Effect.Effect<A, unknown, any>,
) => {
  const { dir, filename } = await makeTemp(label)
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Database.Service
        }),
      ).pipe(Effect.provide(layerFor(filename))),
    )
    const native = new NativeSQLite(filename)
    native.exec("PRAGMA busy_timeout = 5000")
    native.exec("PRAGMA foreign_keys = ON")
    try {
      return await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            const database = yield* Database.Service
            return yield* (body({ filename, events, db: database.db, native }) as Effect.Effect<A, unknown, never>)
          }),
        ).pipe(Effect.provide(layerFor(filename))),
      )
    } finally {
      native.close()
    }
  } finally {
    await removeTemp(dir)
  }
}

const row = (db: NativeSQLite, sql: string, ...params: unknown[]): NativeRow | undefined => {
  const result = db.query(sql).get(...(params as never[])) as NativeRow | null
  return result ?? undefined
}

const count = (db: NativeSQLite, table: string) =>
  Number(row(db, `SELECT count(*) AS n FROM ${table}`)?.n ?? -1)

const admitted = (activityID: string, invocationID: string, value: string) =>
  admittedData(
    {
      activityID: activityID as never,
      invocationID: invocationID as never,
      hostRunID: "host-atomic",
      plane: "augmentation",
      tool: "read",
      request: { value },
      turnKind: "attributed",
    },
    1,
  )

const settled = (activityID: string, invocationID: string, value: string) =>
  settledData(
    {
      activityID: activityID as never,
      invocationID: invocationID as never,
      status: "success",
      outcome: { value },
      completedAt: 2,
    },
    2,
  )

const admitInvocation = (
  activityID: string,
  invocationID: string,
): EventV2.PublishWithAdmissionOptions["admit"] =>
  (_seq, database) =>
    Effect.gen(function* () {
      yield* database
        .insert(OxpParentActivityTable)
        .values({ id: activityID as never, first_seen_at: 1, last_seen_at: 1 })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* database
        .insert(OxpInvocationTable)
        .values({
          id: invocationID as never,
          activity_id: activityID as never,
          host_run_id: "host-atomic",
          plane: "augmentation",
          tool: "read",
          status: "running",
          time_started: 1,
        })
        .run()
        .pipe(Effect.orDie)
    })

const settleInvocation = (invocationID: string): EventV2.PublishWithAdmissionOptions["admit"] =>
  (_seq, database) =>
    Effect.gen(function* () {
      const updated = yield* database
        .update(OxpInvocationTable)
        .set({ status: "success", time_completed: 2 })
        .where(
          and(eq(OxpInvocationTable.id, invocationID as never), eq(OxpInvocationTable.status, "running")),
        )
        .returning({ id: OxpInvocationTable.id })
        .get()
        .pipe(Effect.orDie)
      if (!updated) return yield* Effect.die(new EventV2.AtomicSeamSuppressed({ reason: "already_settled" }))
    })

const publishAdmitted = (
  events: EventV2.Interface,
  activityID: string,
  invocationID: string,
  value: string,
  id: EventV2.ID,
  ownerID = OWNER,
) =>
  events.publishWithAdmission(OxpActivity.HistoryEvent.InvocationAdmitted, admitted(activityID, invocationID, value) as never, {
    id,
    ownerID,
    admit: admitInvocation(activityID, invocationID),
  })

const publishAdmittedOxp = (
  events: EventV2.Interface,
  db: any,
  activityID: string,
  invocationID: string,
  value: string,
  id: EventV2.ID,
  ownerID = OWNER,
) =>
  Effect.gen(function* () {
    const result = yield* publishAdmitted(events, activityID, invocationID, value, id, ownerID)
    if (result.admission === "existing") {
      const invocation = yield* db
        .select({ id: OxpInvocationTable.id })
        .from(OxpInvocationTable)
        .where(eq(OxpInvocationTable.id, invocationID as never))
        .get()
        .pipe(Effect.orDie)
      if (!invocation) {
        return yield* Effect.fail(new EventV2.AtomicSeamConflict({ eventID: id, reason: "partial attribution" }))
      }
    }
    return result
  })

const publishSettled = (
  events: EventV2.Interface,
  activityID: string,
  invocationID: string,
  value: string,
  id: EventV2.ID,
  ownerID = OWNER,
) =>
  events.publishWithAdmission(OxpActivity.HistoryEvent.InvocationSettled, settled(activityID, invocationID, value) as never, {
    id,
    ownerID,
    admit: settleInvocation(invocationID),
  })

describe("EventV2.publishWithAdmission actual seam", () => {
  test("inserts activity, event, sequence owner, and pointer row in one transaction", async () => {
    await withDb("inserted", ({ events, native }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_seam"
        const invocationID = "oxpi_atomic_seam"
        const eventID = EventV2.ID.create()
        const result = yield* publishAdmitted(events, activityID, invocationID, "exact", eventID)
        expect(result).toMatchObject({ admission: "inserted", seq: 0 })
        expect(count(native, "oxp_invocation")).toBe(1)
        expect(count(native, "event")).toBe(1)
        expect(count(native, "event_sequence")).toBe(1)
        const sequence = row(native, "SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = ?", activityID)
        expect(sequence?.seq).toBe(0)
        expect(sequence?.owner_id).toBe(OWNER)
        const event = row(native, "SELECT id, aggregate_id, seq, type FROM event WHERE id = ?", eventID)
        expect(event?.aggregate_id).toBe(activityID)
        expect(event?.seq).toBe(0)
        expect(event?.type).toBe(EventV2.versionedType(OxpActivity.HistoryEvent.InvocationAdmitted.type, 1))
        const pointer = row(
          native,
          "SELECT admitted_seq FROM oxp_history_payload WHERE invocation_id = ?",
          invocationID,
        )
        expect(pointer?.admitted_seq).toBe(0)
        const durable: unknown[] = []
        yield* events.durable({ aggregateID: activityID }).pipe(
          Stream.take(1),
          Stream.runForEach((event) => Effect.sync(() => durable.push(event))),
        )
        expect(durable).toHaveLength(1)
      }),
    )
  }, 60_000)

  test("exact duplicate returns existing without a second event, invocation, or notify", async () => {
    await withDb("existing", ({ events, native }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_existing"
        const invocationID = "oxpi_atomic_existing"
        const eventID = EventV2.ID.create()
        let notifications = 0
        const unsubscribe = yield* events.listenType(
          OxpActivity.HistoryEvent.InvocationAdmitted,
          () => Effect.sync(() => { notifications++ }),
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        const first = yield* publishAdmitted(events, activityID, invocationID, "same", eventID)
        const second = yield* publishAdmitted(events, activityID, invocationID, "same", eventID)
        expect(first.admission).toBe("inserted")
        expect(second.admission).toBe("existing")
        if (first.admission !== "inserted" || second.admission !== "existing") throw new Error("unexpected admission")
        expect(second.seq).toBe(first.seq)
        expect(notifications).toBe(1)
        expect(count(native, "oxp_invocation")).toBe(1)
        expect(count(native, "event")).toBe(1)
        expect(count(native, "event_sequence")).toBe(1)
      }),
    )
  }, 60_000)

  test("divergent content or owner is a typed conflict and never replaces the winner", async () => {
    await withDb("conflict", ({ events, native }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_conflict"
        const invocationID = "oxpi_atomic_conflict"
        const eventID = EventV2.ID.create()
        yield* publishAdmitted(events, activityID, invocationID, "winner", eventID)
        const divergent = yield* publishAdmitted(events, activityID, invocationID, "different", eventID).pipe(Effect.exit)
        expect(String(divergent)).toContain("AtomicSeamConflict")
        const owner = yield* publishAdmitted(events, activityID, invocationID, "winner", eventID, "other-owner").pipe(
          Effect.exit,
        )
        expect(String(owner)).toContain("AtomicSeamConflict")
        expect(count(native, "event")).toBe(1)
        expect(row(native, "SELECT request FROM oxp_invocation_detail WHERE invocation_id = ?", invocationID)).toBeUndefined()
      }),
    )
  }, 60_000)

  test("existing event with missing activity rows is a partial-attribution conflict", async () => {
    await withDb("partial", ({ events, native, db }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_partial"
        const invocationID = "oxpi_atomic_partial"
        const eventID = EventV2.ID.create()
        yield* publishAdmitted(events, activityID, invocationID, "partial", eventID)
        native.query("DELETE FROM oxp_invocation WHERE id = ?").run(invocationID)
        const result = yield* publishAdmittedOxp(events, db, activityID, invocationID, "partial", eventID).pipe(Effect.exit)
        expect(String(result)).toContain("AtomicSeamConflict")
        expect(count(native, "event")).toBe(1)
      }),
    )
  }, 60_000)

  test("failing admit rolls back event, sequence, and activity rows", async () => {
    await withDb("rollback", ({ events, native }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_rollback"
        const invocationID = "oxpi_atomic_rollback"
        const eventID = EventV2.ID.create()
        const result = yield* events
          .publishWithAdmission(
            OxpActivity.HistoryEvent.InvocationAdmitted,
            admitted(activityID, invocationID, "rollback") as never,
            {
              id: eventID,
              ownerID: OWNER,
              admit: (seq, database) =>
                Effect.gen(function* () {
                  yield* admitInvocation(activityID, invocationID)(seq, database)
                  return yield* Effect.die("admit failed")
                }),
            },
          )
          .pipe(Effect.exit)
        expect(String(result)).toContain("AtomicSeamUnknown")
        expect(String(result)).toContain("admit failed")
        expect(count(native, "oxp_invocation")).toBe(0)
        expect(count(native, "oxp_parent_activity")).toBe(0)
        expect(count(native, "event")).toBe(0)
        expect(count(native, "event_sequence")).toBe(0)
        expect(count(native, "oxp_history_payload")).toBe(0)
      }),
    )
  }, 60_000)

  test("already-settled with a different event id is suppressed, not inserted", async () => {
    await withDb("suppressed", ({ events, native }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_settle"
        const invocationID = "oxpi_atomic_settle"
        const admittedID = EventV2.ID.create()
        const firstSettleID = EventV2.ID.create()
        const secondSettleID = EventV2.ID.create()
        yield* publishAdmitted(events, activityID, invocationID, "begin", admittedID)
        let notifications = 0
        const unsubscribe = yield* events.listenType(
          OxpActivity.HistoryEvent.InvocationSettled,
          () => Effect.sync(() => { notifications++ }),
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        const first = yield* publishSettled(events, activityID, invocationID, "done", firstSettleID)
        expect(first.admission).toBe("inserted")
        const duplicate = yield* publishSettled(events, activityID, invocationID, "done", firstSettleID)
        expect(duplicate.admission).toBe("existing")
        const second = yield* publishSettled(events, activityID, invocationID, "done-again", secondSettleID)
        expect(second.admission).toBe("suppressed")
        expect(second.admission === "suppressed" ? second.reason : undefined).toBe("already_settled")
        expect(notifications).toBe(1)
        expect(count(native, "event")).toBe(2)
        expect(count(native, "event_sequence")).toBe(1)
        const invocation = row(native, "SELECT status FROM oxp_invocation WHERE id = ?", invocationID)
        expect(invocation?.status).toBe("success")
      }),
    )
  }, 60_000)

  test("staged/jumbo input is rejected before staging", async () => {
    await withDb("staged", ({ events, native }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_staged"
        const invocationID = "oxpi_atomic_staged"
        const eventID = EventV2.ID.create()
        const result = yield* publishAdmitted(
          events,
          activityID,
          invocationID,
          "x".repeat(300_000),
          eventID,
        ).pipe(Effect.exit)
        expect(String(result)).toContain("AtomicSeamStagedPayloadOpen")
        expect(count(native, "event")).toBe(0)
        expect(count(native, "event_sequence")).toBe(0)
        expect(count(native, "event_payload_meta")).toBe(0)
        expect(count(native, "event_payload_chunk")).toBe(0)
        expect(count(native, "oxp_invocation")).toBe(0)
      }),
    )
  }, 60_000)

  test("existing event with a missing sequence row is a typed partial", async () => {
    await withDb("partial-sequence", ({ events, native }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_partial_sequence"
        const invocationID = "oxpi_atomic_partial_sequence"
        const eventID = EventV2.ID.create()
        yield* publishAdmitted(events, activityID, invocationID, "partial-sequence", eventID)
        native.exec("PRAGMA foreign_keys = OFF")
        native.query("DELETE FROM event_sequence WHERE aggregate_id = ?").run(activityID)
        native.exec("PRAGMA foreign_keys = ON")
        const exit = yield* publishAdmitted(events, activityID, invocationID, "partial-sequence", eventID).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          const error = Cause.findErrorOption(exit.cause)
          expect(Option.isSome(error)).toBe(true)
          if (Option.isSome(error)) {
            const value = error.value as { _tag?: string; reason?: string }
            expect(value._tag).toBe("EventV2.AtomicSeamConflict")
            expect(value.reason ?? "").toMatch(/partial|sequence/i)
          }
        }
        expect(count(native, "event")).toBe(1)
        expect(count(native, "event_sequence")).toBe(0)
      }),
    )
  }, 60_000)

  test("existing event ID under another aggregate is a typed conflict", async () => {
    await withDb("cross-aggregate", ({ events, native }) =>
      Effect.gen(function* () {
        const eventID = EventV2.ID.create()
        const requestedActivityID = "oxpa_atomic_cross_requested"
        const storedActivityID = "oxpa_atomic_cross_stored"
        const invocationID = "oxpi_atomic_cross"
        native.query("INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES (?, 0, NULL)").run(storedActivityID)
        native.query("INSERT INTO event (id, aggregate_id, seq, type, data) VALUES (?, ?, 0, ?, ?)").run(
          eventID,
          storedActivityID,
          EventV2.versionedType(OxpActivity.HistoryEvent.InvocationAdmitted.type, 1),
          JSON.stringify(admitted(requestedActivityID, invocationID, "cross")),
        )
        const exit = yield* publishAdmitted(events, requestedActivityID, invocationID, "cross", eventID).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          const error = Cause.findErrorOption(exit.cause)
          expect(Option.isSome(error)).toBe(true)
          if (Option.isSome(error)) {
            const value = error.value as { _tag?: string; reason?: string }
            expect(value._tag).toBe("EventV2.AtomicSeamConflict")
            expect(value.reason ?? "").toMatch(/aggregate|cross|identity|partial/i)
          }
        }
        expect(count(native, "event")).toBe(1)
        expect(count(native, "oxp_invocation")).toBe(0)
      }),
    )
  }, 60_000)

  test("existing exact jumbo from normal publish is reused without notify", async () => {
    await withDb("existing-jumbo", ({ events, native }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_existing_jumbo"
        const invocationID = "oxpi_atomic_existing_jumbo"
        const eventID = EventV2.ID.create()
        const value = "x".repeat(256 * 1024 + 1)
        native.query("INSERT INTO oxp_parent_activity (id, first_seen_at, last_seen_at) VALUES (?, 1, 1)").run(activityID)
        native.query(
          "INSERT INTO oxp_invocation (id, activity_id, host_run_id, plane, tool, status, time_started) VALUES (?, ?, 'host-atomic', 'augmentation', 'read', 'running', 1)",
        ).run(invocationID, activityID)
        yield* events.publish(OxpActivity.HistoryEvent.InvocationAdmitted, admitted(activityID, invocationID, value) as never, {
          id: eventID,
        })
        let notifications = 0
        const unsubscribe = yield* events.listenType(
          OxpActivity.HistoryEvent.InvocationAdmitted,
          () => Effect.sync(() => { notifications++ }),
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        const result = yield* events.publishWithAdmission(
          OxpActivity.HistoryEvent.InvocationAdmitted,
          admitted(activityID, invocationID, value) as never,
          { id: eventID, admit: () => Effect.die("existing jumbo must not admit") },
        )
        expect(result.admission).toBe("existing")
        expect(notifications).toBe(0)
        expect(count(native, "event")).toBe(1)
        expect(count(native, "event_sequence")).toBe(1)
      }),
    )
  }, 60_000)

  test("sparse checkpoint definition is rejected typed", async () => {
    await withDb("sparse", ({ events, native }) =>
      Effect.gen(function* () {
        const eventID = EventV2.ID.create()
        const exit = yield* events
          .publishWithAdmission(Event.Compacted, {} as never, {
            id: eventID,
            admit: () => Effect.die("sparse must not admit"),
          })
          .pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          const error = Cause.findErrorOption(exit.cause)
          expect(Option.isSome(error)).toBe(true)
          if (Option.isSome(error)) {
            const value = error.value as { _tag?: string; reason?: string }
            expect(value._tag).toBe("EventV2.AtomicSeamConflict")
            expect(value.reason ?? "").toMatch(/sparse checkpoint/i)
          }
        }
        expect(count(native, "event")).toBe(0)
        expect(count(native, "event_sequence")).toBe(0)
      }),
    )
  }, 60_000)

  test("notification happens after the activity rows are visible", async () => {
    await withDb("notify", ({ events, native }) =>
      Effect.gen(function* () {
        const activityID = "oxpa_atomic_notify"
        const invocationID = "oxpi_atomic_notify"
        const eventID = EventV2.ID.create()
        let visible = false
        let notified = 0
        const unsubscribe = yield* events.listenType(OxpActivity.HistoryEvent.InvocationAdmitted, () =>
          Effect.sync(() => {
            notified++
            visible = count(native, "oxp_invocation") === 1 && count(native, "event") === 1
          }),
        )
        yield* publishAdmitted(events, activityID, invocationID, "notify", eventID).pipe(Effect.ensuring(unsubscribe))
        expect(notified).toBe(1)
        expect(visible).toBe(true)
      }),
    )
  }, 60_000)
})
