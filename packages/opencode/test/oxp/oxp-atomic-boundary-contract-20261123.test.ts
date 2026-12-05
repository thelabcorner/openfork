/**
 * P0 single-copy OXP atomic-boundary adversarial oracle.
 *
 * This file is TEST-ONLY. The opt-in EventV2.publishWithAdmission primitive is
 * the actual bounded seam; the OXP activity wrapper and any production caller
 * remain future work. It therefore:
 * - characterizes the current two-commit activity/history crash and duplicate gap;
 * - exercises EventV2.publishWithAdmission with a test-only OXP admit callback;
 * - keeps a clearly labeled raw-SQL reference adapter as lower-level contract;
 * - leaves the OXP wrapper, production caller activation, cross-process begin
 *   idempotency, and activity leasing as explicit OPEN cases.
 *
 * Storage-auditor admit/staging review remains an OPEN producer gate:
 * duplicate-ID retries must not run admit (precheck/reconcile by exact ID),
 * typed unknown-commit reconciliation is required before retry, replay must not
 * notify as a new commit, staged payload reuse must verify ready/generation/
 * content rather than count only, and EVENT_PAYLOAD_CHUNK_CHARS is code units
 * not bytes. The reference adapter does not claim those production guarantees;
 * storage-auditor's disposable stage-race probe is cited as external evidence.
 *
 * The real EventV2.publishWithAdmission cases below prove that a test-only OXP
 * admit callback can write activity/invocation rows in EventV2's immediate
 * transaction, reuse an exact existing event without notify, reject a conflict,
 * suppress an already-settled event without notify, and reject staged payloads
 * before admit. They do not add an OXP production caller. Jumbo cases exercise
 * the raw reference path only; EventV2 staged-payload completeness/generation
 * and the 1MiB outbox envelope remain separately OPEN.
 *
 * RED-only guard: default `bun test` skips all cases (0 pass / N skip / 0 fail)
 * so CI cannot report production atomicity green. Run explicitly with
 * OPENFORK_ATOMIC_BOUNDARY_RED=1.
 *
 * No production source, outbox schema, live DB, or installed app is touched.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { spawn, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Cause, Effect, Exit, Option, Schema, Stream } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpInvocationTable, OxpParentActivityTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import {
  AtomicBoundaryConflict,
  admittedAtomicEvent,
  atomicEventType,
  beginAtomic,
  settleAtomic,
  settledAtomicEvent,
} from "./fixtures/oxp-atomic-boundary-reference"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = join(PACKAGE_ROOT, "node_modules", ".cache", "openfork-performance", "oxp-atomic-boundary")
const CHILD = join(import.meta.dir, "fixtures", "oxp-atomic-boundary-child.ts")
const JUMBO_CHILD = join(import.meta.dir, "fixtures", "oxp-atomic-boundary-jumbo-child.ts")
const TABLE = "oxp_history_outbox"
const RED_ENABLED = process.env["OPENFORK_ATOMIC_BOUNDARY_RED"] === "1"
const redTest = RED_ENABLED ? test : test.skipIf(true)

type NativeRow = Record<string, unknown>

const makeTemp = async (label: string) => {
  await mkdir(SCRATCH_ROOT, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH_ROOT, `${label}-`))
  return { dir, filename: join(dir, "atomic.db") }
}

const removeTemp = async (dir: string) => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

const databaseLayer = (filename: string) =>
  AppNodeBuilder.build(LayerNode.group([Database.node]), [[Database.node, Database.layerFromPath(filename)]])

const realLayer = (filename: string) =>
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
    [[Database.node, Database.layerFromPath(filename)]],
  )

const migrate = async (filename: string) => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function* () {
      yield* Database.Service
    })).pipe(Effect.provide(databaseLayer(filename))),
  )
}

const withRealDb = async <A>(label: string, body: (filename: string, db: NativeSQLite) => Promise<A>) => {
  const { dir, filename } = await makeTemp(label)
  try {
    await migrate(filename)
    const db = new NativeSQLite(filename)
    try {
      db.exec("PRAGMA busy_timeout = 5000")
      db.exec("PRAGMA foreign_keys = ON")
      return await body(filename, db)
    } finally {
      db.close()
    }
  } finally {
    await removeTemp(dir)
  }
}

const withRefDb = withRealDb

const row = (db: NativeSQLite, sql: string, ...params: unknown[]): NativeRow | undefined => {
  const result = db.query(sql).get(...(params as never[])) as NativeRow | null
  return result ?? undefined
}

const rows = (db: NativeSQLite, sql: string, ...params: unknown[]): NativeRow[] =>
  db.query(sql).all(...(params as never[])) as NativeRow[]

const count = (db: NativeSQLite, table: string, where = "") =>
  Number(row(db, `SELECT count(*) AS n FROM ${table} ${where}`)?.n ?? -1)

const historyAdmittedCount = (db: NativeSQLite) =>
  count(db, "event", "WHERE type LIKE 'oxpHistory.invocation.admitted%'")

const event = (kind: "admitted" | "settled", activityID: string, invocationID: string, value: string) =>
  kind === "admitted"
    ? admittedAtomicEvent(
        `evt_atomic_admitted_${activityID}`,
        activityID,
        invocationID,
        "host-ref",
        "augmentation",
        "read",
        value,
        "owner-atomic",
      )
    : settledAtomicEvent(`evt_atomic_settled_${activityID}`, activityID, invocationID, value, "owner-atomic")

const readEvent = (db: NativeSQLite, id: string) =>
  row(db, "SELECT id, aggregate_id, seq, type, data FROM event WHERE id = ?", id)

const readDurable = async (filename: string, aggregateID: string) => {
  const eventLayer = AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node]),
    [[Database.node, Database.layerFromPath(filename)]],
  )
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        const collected: unknown[] = []
        yield* events.durable({ aggregateID }).pipe(
          Stream.take(1),
          Stream.runForEach((event) => Effect.sync(() => collected.push(event))),
        )
        return collected
      }),
    ).pipe(Effect.provide(eventLayer)),
  )
}

const childResult = async (input: Record<string, unknown>) => {
  const proc = spawn(process.execPath, [CHILD, JSON.stringify(input)], {
    cwd: PACKAGE_ROOT,
    stdio: "pipe",
  })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  proc.stdout?.on("data", (chunk) => stdout.push(Buffer.from(chunk)))
  proc.stderr?.on("data", (chunk) => stderr.push(Buffer.from(chunk)))
  const code = await new Promise<number>((resolveExit) => proc.on("close", (exit) => resolveExit(exit ?? 1)))
  const text = Buffer.concat(stdout).toString("utf8").trim()
  const lines = text.split("\n").filter((line) => line.trim().length > 0)
  return {
    code,
    events: lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    stderr: Buffer.concat(stderr).toString("utf8"),
  }
}

const childInput = (db: string, activityID: string, invocationID: string, value: string, mode: string) => ({
  mode,
  db,
  activityID,
  invocationID,
  hostRunID: "host-atomic",
  plane: "augmentation",
  tool: "read",
  value,
})

describe("OXP atomic boundary reference oracle", () => {
  redTest("real activity commit without history exposes the current two-commit crash gap (GAP, OPEN)", async () => {
    await withRealDb("current-gap", async (filename, db) => {
      const started = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const activity = yield* OxpActivity.Service
            return yield* activity.begin({
              correlation: { scheme: "mcp-session-id", digest: "atomic-gap", scope: "unknown" },
              hostRunID: "host-gap",
              plane: "augmentation",
              tool: "read",
              detail: { args: { path: "src/gap.ts" } },
              startedAt: 1,
            })
          }),
        ).pipe(Effect.provide(realLayer(filename))),
      )
      expect(started.activityID).toBeDefined()
      expect(count(db, "oxp_invocation")).toBe(1)
      expect(historyAdmittedCount(db)).toBe(0)
    })
  })

  redTest("real history retry duplicates events while activity is durable (GAP, OPEN)", async () => {
    await withRealDb("current-duplicate", async (filename, db) => {
      const started = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const activity = yield* OxpActivity.Service
            const events = yield* EventV2.Service
            const result = yield* activity.begin({
              correlation: { scheme: "mcp-session-id", digest: "atomic-duplicate", scope: "unknown" },
              hostRunID: "host-dup",
              plane: "augmentation",
              tool: "read",
              startedAt: 1,
            })
            const input = {
              activityID: result.activityID,
              invocationID: result.invocationID,
              hostRunID: "host-dup",
              plane: "augmentation" as const,
              tool: "read",
              request: { path: "src/dup.ts" },
              turnKind: "attributed" as const,
            }
            yield* OxpHistoryRecorder.admit(events, input)
            yield* OxpHistoryRecorder.admit(events, input)
            return result
          }),
        ).pipe(Effect.provide(realLayer(filename))),
      )
      expect(started.invocationID).toBeDefined()
      expect(historyAdmittedCount(db)).toBe(2)
    })
  })

  redTest("real begin has no production cross-process idempotency key (GAP, OPEN)", async () => {
    await withRealDb("current-begin-idempotency", async (filename, db) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const activity = yield* OxpActivity.Service
            const input = {
              correlation: { scheme: "mcp-session-id", digest: "atomic-begin-key", scope: "unknown" as const },
              hostRunID: "host-idempotency",
              plane: "augmentation" as const,
              tool: "read",
              startedAt: 1,
            }
            yield* activity.begin(input)
            yield* activity.begin(input)
          }),
        ).pipe(Effect.provide(realLayer(filename))),
      )
      // No durable idempotency key exists on OxpActivity today: two calls create
      // two invocations. This is an OPEN production requirement, not green.
      expect(count(db, "oxp_invocation")).toBe(2)
      expect(count(db, "oxp_parent_activity")).toBe(1)
    })
  })

  redTest("actual EventV2.publishWithAdmission primitive is exposed (OXP caller OPEN)", async () => {
    await withRealDb("production-seam", async (filename) => {
      const methods = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            return {
              publishWithAdmission: typeof (events as unknown as Record<string, unknown>).publishWithAdmission,
            }
          }),
        ).pipe(Effect.provide(realLayer(filename))),
      )
      // The bounded primitive is real. The OXP beginWithHistory/settleWithHistory
      // caller remains a separate OPEN task; do not claim it from this assertion.
      expect(methods).toEqual({ publishWithAdmission: "function" })
    })
  })

  redTest("actual publishWithAdmission inserts once, reuses exact existing, conflicts, and suppresses without notify", async () => {
    await withRealDb("publish-with-admission", async (filename, db) => {
      const activityID = "oxpa_atomic_primitive"
      const invocationID = "oxpi_atomic_primitive"
      const admitted = event("admitted", activityID, invocationID, "primitive")
      let admitRuns = 0
      let notifications = 0
      const outcome = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            const unsubscribe = yield* events.listenType(
              OxpActivityContract.HistoryEvent.InvocationAdmitted,
              () => Effect.sync(() => { notifications++ }),
            )
            yield* Effect.addFinalizer(() => unsubscribe)
            const first = yield* events.publishWithAdmission(
              OxpActivityContract.HistoryEvent.InvocationAdmitted,
              admitted.data as never,
              {
                id: admitted.id as never,
                ownerID: "owner-atomic",
                admit: (_seq, tx) =>
                  Effect.gen(function* () {
                    admitRuns++
                    yield* tx
                      .insert(OxpParentActivityTable)
                      .values({ id: activityID as never, first_seen_at: 1, last_seen_at: 1 })
                      .run()
                      .pipe(Effect.orDie)
                    yield* tx
                      .insert(OxpInvocationTable)
                      .values({
                        id: invocationID as never,
                        activity_id: activityID as never,
                        host_run_id: "host-primitive",
                        plane: "augmentation" as never,
                        tool: "read",
                        time_started: 1,
                      })
                      .run()
                      .pipe(Effect.orDie)
                  }),
              },
            )
            const afterFirst = notifications
            const existing = yield* events.publishWithAdmission(
              OxpActivityContract.HistoryEvent.InvocationAdmitted,
              admitted.data as never,
              {
                id: admitted.id as never,
                ownerID: "owner-atomic",
                admit: () => Effect.die("existing must not run admit"),
              },
            )
            const afterExisting = notifications
            const contentConflict = yield* Effect.exit(
              events.publishWithAdmission(
                OxpActivityContract.HistoryEvent.InvocationAdmitted,
                { ...(admitted.data as Record<string, unknown>), tool: "other" } as never,
                {
                  id: admitted.id as never,
                  ownerID: "owner-atomic",
                  admit: () => Effect.die("content conflict must not run admit"),
                },
              ),
            )
            const ownerConflict = yield* Effect.exit(
              events.publishWithAdmission(
                OxpActivityContract.HistoryEvent.InvocationAdmitted,
                admitted.data as never,
                {
                  id: admitted.id as never,
                  ownerID: "owner-other",
                  admit: () => Effect.die("owner conflict must not run admit"),
                },
              ),
            )
            const ownerAbsentConflict = yield* Effect.exit(
              events.publishWithAdmission(
                OxpActivityContract.HistoryEvent.InvocationAdmitted,
                admitted.data as never,
                {
                  id: admitted.id as never,
                  admit: () => Effect.die("owner absent conflict must not run admit"),
                },
              ),
            )
            const suppressed = yield* events.publishWithAdmission(
              OxpActivityContract.HistoryEvent.InvocationAdmitted,
              { ...(admitted.data as Record<string, unknown>), invocationID: "oxpi_atomic_suppressed" } as never,
              {
                id: "evt_atomic_suppressed" as never,
                ownerID: "owner-atomic",
                admit: () => Effect.die(new EventV2.AtomicSeamSuppressed({ reason: "already_settled" })),
              },
            )
            const afterSuppressed = notifications
            return { first, existing, contentConflict, ownerConflict, ownerAbsentConflict, suppressed, afterFirst, afterExisting, afterSuppressed }
          }),
        ).pipe(Effect.provide(realLayer(filename))),
      )
      expect(outcome.first.admission).toBe("inserted")
      expect(outcome.afterFirst).toBe(1)
      if (outcome.first.admission === "inserted") {
        expect(outcome.first.seq).toBe(0)
        expect(String(outcome.first.event.id)).toBe(admitted.id)
        expect(outcome.first.event.durable?.aggregateID).toBe(activityID)
      }
      expect(outcome.existing.admission).toBe("existing")
      expect(outcome.afterExisting).toBe(1)
      if (outcome.first.admission === "inserted" && outcome.existing.admission === "existing") {
        expect(outcome.existing.seq).toBe(outcome.first.seq)
      }
      expect(Exit.isFailure(outcome.contentConflict)).toBe(true)
      if (Exit.isFailure(outcome.contentConflict)) {
        const error = Cause.findErrorOption(outcome.contentConflict.cause)
        expect(Option.isSome(error)).toBe(true)
        expect(Option.isSome(error) ? (error.value as { _tag?: string })._tag : undefined).toBe("EventV2.AtomicSeamConflict")
      }
      expect(Exit.isFailure(outcome.ownerConflict)).toBe(true)
      if (Exit.isFailure(outcome.ownerConflict)) {
        const error = Cause.findErrorOption(outcome.ownerConflict.cause)
        expect(Option.isSome(error)).toBe(true)
        expect(Option.isSome(error) ? (error.value as { _tag?: string })._tag : undefined).toBe("EventV2.AtomicSeamConflict")
      }
      expect(Exit.isFailure(outcome.ownerAbsentConflict)).toBe(true)
      if (Exit.isFailure(outcome.ownerAbsentConflict)) {
        const error = Cause.findErrorOption(outcome.ownerAbsentConflict.cause)
        expect(Option.isSome(error)).toBe(true)
        expect(Option.isSome(error) ? (error.value as { _tag?: string })._tag : undefined).toBe("EventV2.AtomicSeamConflict")
      }
      expect(outcome.suppressed.admission).toBe("suppressed")
      expect(outcome.afterSuppressed).toBe(1)
      if (outcome.suppressed.admission === "suppressed") expect(outcome.suppressed.reason).toBe("already_settled")
      expect(admitRuns).toBe(1)
      expect(notifications).toBe(1)
      expect(count(db, "event")).toBe(1)
      expect(count(db, "event_sequence")).toBe(1)
      expect(count(db, "oxp_invocation")).toBe(1)
      expect(row(db, "SELECT id FROM event WHERE id = ?", "evt_atomic_suppressed")).toBeUndefined()
      expect(row(db, "SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = ?", activityID)).toEqual({
        seq: 0,
        owner_id: "owner-atomic",
      })
    })
  })

  redTest("actual publishWithAdmission rejects staged payloads before admit", async () => {
    await withRealDb("publish-with-admission-staged", async (filename, db) => {
      const activityID = "oxpa_atomic_primitive_staged"
      const invocationID = "oxpi_atomic_primitive_staged"
      const admitted = event("admitted", activityID, invocationID, "x".repeat(256 * 1024 + 1))
      let admitRuns = 0
      const outcome = await Effect.runPromise(
        Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const events = yield* EventV2.Service
              return yield* events.publishWithAdmission(
                OxpActivityContract.HistoryEvent.InvocationAdmitted,
                admitted.data as never,
                {
                  id: admitted.id as never,
                  ownerID: "owner-atomic",
                  admit: () => {
                    admitRuns++
                    return Effect.void
                  },
                },
              )
            }),
          ).pipe(Effect.provide(realLayer(filename))),
        ),
      )
      expect(Exit.isFailure(outcome)).toBe(true)
      if (Exit.isFailure(outcome)) {
        const error = Cause.findErrorOption(outcome.cause)
        expect(Option.isSome(error)).toBe(true)
        expect(Option.isSome(error) ? (error.value as { _tag?: string })._tag : undefined).toBe(
          "EventV2.AtomicSeamStagedPayloadOpen",
        )
      }
      expect(admitRuns).toBe(0)
      expect(count(db, "event")).toBe(0)
      expect(count(db, "oxp_invocation")).toBe(0)
    })
  })

  redTest("existing exact jumbo from normal publish is reused without notify", async () => {
    await withRealDb("jumbo-existing", async (filename, db) => {
      const activityID = "oxpa_atomic_jumbo_existing"
      const invocationID = "oxpi_atomic_jumbo_existing"
      const ev = event("admitted", activityID, invocationID, "x".repeat(256 * 1024 + 1))
      let notifications = 0
      const outcome = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            yield* events.publish(OxpActivityContract.HistoryEvent.InvocationAdmitted, ev.data as never, {
              id: ev.id as never,
            })
            const unsubscribe = yield* events.listenType(
              OxpActivityContract.HistoryEvent.InvocationAdmitted,
              () => Effect.sync(() => { notifications++ }),
            )
            yield* Effect.addFinalizer(() => unsubscribe)
            return yield* events.publishWithAdmission(
              OxpActivityContract.HistoryEvent.InvocationAdmitted,
              ev.data as never,
              {
                id: ev.id as never,
                admit: () => Effect.die("existing exact jumbo must not run admit"),
              },
            )
          }),
        ).pipe(Effect.provide(realLayer(filename))),
      )
      expect(outcome.admission).toBe("existing")
      if (outcome.admission === "existing") expect(String(outcome.event.id)).toBe(ev.id)
      expect(notifications).toBe(0)
      expect(count(db, "event")).toBe(1)
      expect(count(db, "event_sequence")).toBe(1)
    })
  }, 60_000)

  redTest("existing event with a missing sequence row is a typed partial conflict", async () => {
    await withRealDb("partial-sequence", async (filename, db) => {
      const activityID = "oxpa_atomic_partial_sequence"
      const invocationID = "oxpi_atomic_partial_sequence"
      const ev = event("admitted", activityID, invocationID, "partial-sequence")
      const exit = await Effect.runPromise(
        Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const events = yield* EventV2.Service
              yield* events.publish(OxpActivityContract.HistoryEvent.InvocationAdmitted, ev.data as never, {
                id: ev.id as never,
              })
              // event -> event_sequence is FK-cascaded; disable the native
              // connection's FK enforcement only for this deliberate partial-row
              // fixture so the event row survives while its sequence row is absent.
              db.exec("PRAGMA foreign_keys = OFF")
              db.query("DELETE FROM event_sequence WHERE aggregate_id = ?").run(activityID)
              db.exec("PRAGMA foreign_keys = ON")
              return yield* events.publishWithAdmission(
                OxpActivityContract.HistoryEvent.InvocationAdmitted,
                ev.data as never,
                {
                  id: ev.id as never,
                  admit: () => Effect.die("missing sequence must not run admit"),
                },
              )
            }),
          ).pipe(Effect.provide(realLayer(filename))),
        ),
      )
      expect(count(db, "event")).toBe(1)
      expect(count(db, "event_sequence")).toBe(0)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.findErrorOption(exit.cause)
        expect(Option.isSome(error)).toBe(true)
        if (Option.isSome(error)) {
          const value = error.value as { _tag?: string; reason?: string }
          expect(value._tag).toMatch(/AtomicSeam/)
          expect(`${value._tag ?? ""} ${value.reason ?? ""}`).toMatch(/partial|sequence/i)
        }
      }
    })
  }, 60_000)

  redTest("existing event ID under another aggregate is rejected", async () => {
    await withRealDb("cross-aggregate", async (filename, db) => {
      const eventID = "evt_atomic_cross_aggregate"
      const requestedActivityID = "oxpa_atomic_cross_requested"
      const storedActivityID = "oxpa_atomic_cross_stored"
      const invocationID = "oxpi_atomic_cross"
      const ev = event("admitted", requestedActivityID, invocationID, "cross-aggregate")
      db.query("INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES (?, 0, NULL)").run(storedActivityID)
      db.query("INSERT INTO event (id, aggregate_id, seq, type, data) VALUES (?, ?, 0, ?, ?)").run(
        eventID,
        storedActivityID,
        ev.type,
        JSON.stringify(ev.data),
      )
      const exit = await Effect.runPromise(
        Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const events = yield* EventV2.Service
              return yield* events.publishWithAdmission(
                OxpActivityContract.HistoryEvent.InvocationAdmitted,
                ev.data as never,
                {
                  id: eventID as never,
                  admit: () => Effect.die("cross-aggregate must not run admit"),
                },
              )
            }),
          ).pipe(Effect.provide(realLayer(filename))),
        ),
      )
      expect(count(db, "event")).toBe(1)
      expect(count(db, "event_sequence")).toBe(1)
      expect(count(db, "oxp_invocation")).toBe(0)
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
    })
  }, 60_000)

  redTest("exact existing jumbo committed between the fast path and inner compare returns existing", async () => {
    await withRealDb("jumbo-race", async (filename, db) => {
      const activityID = "oxpa_atomic_jumbo_race"
      const invocationID = "oxpi_atomic_jumbo_race"
      const size = 256 * 1024 + 1
      const ev = event("admitted", activityID, invocationID, "x".repeat(size))
      const data = { ...(ev.data as Record<string, unknown>) }
      let encodeAccesses = 0
      let childPublished = false
      Object.defineProperty(data, "tool", {
        enumerable: true,
        configurable: true,
        get() {
          encodeAccesses++
          if (encodeAccesses === 2 && !childPublished) {
            childPublished = true
            const child = spawnSync(
              process.execPath,
              [
                JUMBO_CHILD,
                JSON.stringify({ db: filename, eventID: ev.id, activityID, invocationID, size }),
              ],
              { cwd: PACKAGE_ROOT, encoding: "utf8" },
            )
            if (child.status !== 0) {
              throw new Error(`jumbo child failed: ${child.stdout ?? ""} ${child.stderr ?? ""}`)
            }
          }
          return "read"
        },
      })
      let notifications = 0
      const exit = await Effect.runPromise(
        Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const events = yield* EventV2.Service
              const unsubscribe = yield* events.listenType(
                OxpActivityContract.HistoryEvent.InvocationAdmitted,
                () => Effect.sync(() => { notifications++ }),
              )
              yield* Effect.addFinalizer(() => unsubscribe)
              return yield* events.publishWithAdmission(
                OxpActivityContract.HistoryEvent.InvocationAdmitted,
                data as never,
                {
                  id: ev.id as never,
                  admit: () => Effect.die("existing exact jumbo must not run admit"),
                },
              )
            }),
          ).pipe(Effect.provide(realLayer(filename))),
        ),
      )
      expect(childPublished).toBe(true)
      expect(encodeAccesses).toBe(2)
      expect(count(db, "event")).toBe(1)
      expect(count(db, "event_sequence")).toBe(1)
      expect(notifications).toBe(0)
      if (Exit.isFailure(exit)) {
        const error = Cause.findErrorOption(exit.cause)
        expect(Option.isSome(error)).toBe(true)
        if (Option.isSome(error)) {
          // Documents the current order bug: exact existing jumbo is classified
          // as a staged-payload rejection before the in-tx by-ID compare.
          expect((error.value as { _tag?: string })._tag).toBe("EventV2.AtomicSeamStagedPayloadOpen")
        }
      }
      expect(Exit.isFailure(exit)).toBe(false)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.admission).toBe("existing")
        if (exit.value.admission === "existing") expect(String(exit.value.event.id)).toBe(ev.id)
      }
    })
  }, 120_000)

  redTest("reference begin writes exact activity/event/sequence/owner atomically", async () => {
    await withRefDb("reference-exact", async (filename, db) => {
      const activityID = "oxpa_atomic_exact"
      const invocationID = "oxpi_atomic_exact"
      const ev = event("admitted", activityID, invocationID, "exact-value")
      const result = await beginAtomic({
        db: filename,
        activityID,
        invocationID,
        hostRunID: "host-ref",
        plane: "augmentation",
        tool: "read",
        event: ev,
        detail: { args: { path: "src/exact.ts" } },
        initialLinks: [{ kind: "file", ref: "src/exact.ts", relation: "reads" }],
      })
      expect(result.status).toBe("committed")
      expect(result.seq).toBe(0)
      expect(count(db, "oxp_invocation", "WHERE id = 'oxpi_atomic_exact'")).toBe(1)
      expect(count(db, "oxp_invocation_detail")).toBe(1)
      expect(count(db, "oxp_invocation_link")).toBe(1)
      expect(
        JSON.parse(String(row(db, "SELECT request FROM oxp_invocation_detail WHERE invocation_id = ?", invocationID)?.request)),
      ).toEqual({ args: { path: "src/exact.ts" } })
      const stored = readEvent(db, ev.id)
      expect(stored?.id).toBe(ev.id)
      expect(stored?.aggregate_id).toBe(activityID)
      expect(stored?.seq).toBe(0)
      expect(stored?.type).toBe(ev.type)
      expect(JSON.parse(String(stored?.data))).toEqual(ev.data)
      const sequence = row(db, "SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = ?", activityID)
      expect(sequence?.seq).toBe(0)
      expect(sequence?.owner_id).toBe("owner-atomic")
      const durable = await readDurable(filename, activityID)
      expect(durable).toHaveLength(1)
      const durableEvent = durable[0] as { data?: { request?: { value?: unknown } } } | undefined
      expect(String(durableEvent?.data?.request?.value)).toBe("exact-value")
    })
  })

  redTest("reference projector failure rolls back activity and event atomically", async () => {
    await withRefDb("reference-rollback", async (filename, db) => {
      const activityID = "oxpa_atomic_rollback"
      const invocationID = "oxpi_atomic_rollback"
      let failure: unknown
      try {
        await beginAtomic({
          db: filename,
          activityID,
          invocationID,
          hostRunID: "host-ref",
          plane: "augmentation",
          tool: "read",
          event: event("admitted", activityID, invocationID, "rollback"),
          detail: { args: { path: "src/rollback.ts" } },
          initialLinks: [{ kind: "file", ref: "src/rollback.ts", relation: "reads" }],
          projector: () => {
            throw new Error("projector rejected")
          },
        })
      } catch (cause) {
        failure = cause
      }
      expect(failure).toBeDefined()
      expect(count(db, "oxp_invocation")).toBe(0)
      expect(count(db, "oxp_invocation_detail")).toBe(0)
      expect(count(db, "oxp_invocation_link")).toBe(0)
      expect(count(db, "event")).toBe(0)
      expect(count(db, "event_sequence")).toBe(0)
      expect(count(db, "oxp_parent_activity")).toBe(0)
    })
  })

  redTest("real EventV2 admit hook commits activity and event atomically", async () => {
    await withRealDb("admit-hook", async (filename, db) => {
      const activityID = "oxpa_atomic_admit_hook"
      const invocationID = "oxpi_atomic_admit_hook"
      const admitted = event("admitted", activityID, invocationID, "admit-hook")
      const committed = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            return yield* events.publish(
              OxpActivityContract.HistoryEvent.InvocationAdmitted,
              admitted.data as never,
              {
                id: admitted.id as never,
                admit: (_seq, tx) =>
                  Effect.gen(function* () {
                    yield* tx
                      .insert(OxpParentActivityTable)
                      .values({ id: activityID as never, first_seen_at: 1, last_seen_at: 1 })
                      .run()
                      .pipe(Effect.orDie)
                    yield* tx
                      .insert(OxpInvocationTable)
                      .values({
                        id: invocationID as never,
                        activity_id: activityID as never,
                        host_run_id: "host-admit",
                        plane: "augmentation" as never,
                        tool: "read",
                        time_started: 1,
                      })
                      .run()
                      .pipe(Effect.orDie)
                  }),
              },
            )
          }),
        ).pipe(Effect.provide(realLayer(filename))),
      )
      expect(committed.durable?.seq).toBe(0)
      expect(committed.durable?.aggregateID).toBe(activityID)
      expect(count(db, "oxp_parent_activity")).toBe(1)
      expect(count(db, "oxp_invocation")).toBe(1)
      expect(count(db, "event")).toBe(1)
      expect(row(db, "SELECT seq FROM event_sequence WHERE aggregate_id = ?", activityID)?.seq).toBe(0)
    })
  })

  redTest("real EventV2 admit failure rolls back activity and event", async () => {
    await withRealDb("admit-hook-rollback", async (filename, db) => {
      const activityID = "oxpa_atomic_admit_rollback"
      const invocationID = "oxpi_atomic_admit_rollback"
      const admitted = event("admitted", activityID, invocationID, "admit-rollback")
      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            return yield* events.publish(
              OxpActivityContract.HistoryEvent.InvocationAdmitted,
              admitted.data as never,
              {
                id: admitted.id as never,
                admit: (_seq, tx) =>
                  Effect.gen(function* () {
                    yield* tx
                      .insert(OxpParentActivityTable)
                      .values({ id: activityID as never, first_seen_at: 1, last_seen_at: 1 })
                      .run()
                      .pipe(Effect.orDie)
                    return yield* Effect.die("admit rejected")
                  }),
              },
            )
          }),
        ).pipe(Effect.provide(realLayer(filename))),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      expect(count(db, "oxp_parent_activity")).toBe(0)
      expect(count(db, "oxp_invocation")).toBe(0)
      expect(count(db, "event")).toBe(0)
      expect(count(db, "event_sequence")).toBe(0)
    })
  })

  redTest("reference duplicate begin is idempotent for exact input and rejects mismatched reset", async () => {
    await withRefDb("reference-duplicate", async (filename, db) => {
      const activityID = "oxpa_atomic_duplicate"
      const invocationID = "oxpi_atomic_duplicate"
      const first = event("admitted", activityID, invocationID, "winner")
      const base = {
        db: filename,
        activityID,
        invocationID,
        hostRunID: "host-ref",
        plane: "augmentation",
        tool: "read",
      }
      const committed = await beginAtomic({ ...base, event: first })
      expect(committed.status).toBe("committed")
      const duplicate = await beginAtomic({ ...base, event: first })
      expect(duplicate.status).toBe("existing")
      expect(duplicate.seq).toBe(committed.seq)
      expect(count(db, "oxp_invocation")).toBe(1)
      expect(count(db, "event")).toBe(1)
      const mismatch = {
        ...first,
        data: {
          ...first.data,
          request: { ...(first.data as { request: Record<string, unknown> }).request, value: "different" },
        },
      }
      await expect(beginAtomic({ ...base, event: mismatch })).rejects.toBeInstanceOf(AtomicBoundaryConflict)
      await expect(beginAtomic({ ...base, event: { ...first, ownerID: "owner-other" } })).rejects.toBeInstanceOf(
        AtomicBoundaryConflict,
      )
      expect(count(db, "oxp_invocation")).toBe(1)
      expect(count(db, "event")).toBe(1)
      expect((JSON.parse(String(readEvent(db, first.id)?.data)) as { request: { value: string } }).request.value).toBe("winner")
    })
  })

  redTest("reference settle never replays a non-idempotent tool effect", async () => {
    await withRefDb("reference-settle", async (filename, db) => {
      const activityID = "oxpa_atomic_settle"
      const invocationID = "oxpi_atomic_settle"
      const admitted = event("admitted", activityID, invocationID, "begin")
      await beginAtomic({
        db: filename,
        activityID,
        invocationID,
        hostRunID: "host-ref",
        plane: "augmentation",
        tool: "read",
        event: admitted,
      })
      let toolRuns = 0
      const settled = event("settled", activityID, invocationID, "done")
      const first = await settleAtomic({
        db: filename,
        activityID,
        invocationID,
        event: settled,
        tool: () => {
          toolRuns++
        },
      })
      expect(first.status).toBe("committed")
      expect(toolRuns).toBe(1)
      const duplicate = await settleAtomic({
        db: filename,
        activityID,
        invocationID,
        event: settled,
        tool: () => {
          toolRuns++
        },
      })
      expect(duplicate.status).toBe("existing")
      expect(toolRuns).toBe(1)
      expect(count(db, "event")).toBe(2)
    })
  })

  redTest("reference different-event duplicate settle does not replay the tool effect", async () => {
    await withRefDb("reference-settle-different", async (filename, db) => {
      const activityID = "oxpa_atomic_settle_different"
      const invocationID = "oxpi_atomic_settle_different"
      await beginAtomic({
        db: filename,
        activityID,
        invocationID,
        hostRunID: "host-ref",
        plane: "augmentation",
        tool: "read",
        event: event("admitted", activityID, invocationID, "begin"),
      })
      let toolRuns = 0
      const first = await settleAtomic({
        db: filename,
        activityID,
        invocationID,
        event: event("settled", activityID, invocationID, "done"),
        tool: () => {
          toolRuns++
        },
      })
      expect(first.status).toBe("committed")
      expect(toolRuns).toBe(1)
      let conflict: unknown
      try {
        await settleAtomic({
          db: filename,
          activityID,
          invocationID,
          event: settledAtomicEvent("evt_atomic_settled_other", activityID, invocationID, "other", "owner-atomic"),
          tool: () => {
            toolRuns++
          },
        })
      } catch (cause) {
        conflict = cause
      }
      expect(conflict).toBeInstanceOf(AtomicBoundaryConflict)
      expect(toolRuns).toBe(1)
      expect(count(db, "event")).toBe(2)
    })
  })

  redTest("reference duplicate exact input in two processes is idempotent (production key OPEN)", async () => {
    await withRefDb("reference-two-process", async (filename, db) => {
      // These explicit IDs are a deterministic test fixture, not a production
      // cross-process begin-idempotency key. The real begin path still creates
      // a new invocation per call, so production idempotency remains OPEN.
      const activityID = "oxpa_atomic_race"
      const invocationID = "oxpi_atomic_race"
      const input = childInput(filename, activityID, invocationID, "race-value", "begin")
      const [left, right] = await Promise.all([childResult(input), childResult(input)])
      expect([left.code, right.code]).toEqual([0, 0])
      const statuses = [...left.events, ...right.events].filter((entry) => entry.type === "result").map((entry) => entry.status)
      expect(statuses.sort()).toEqual(["committed", "existing"])
      expect(count(db, "oxp_invocation")).toBe(1)
      expect(count(db, "event")).toBe(1)
      expect(count(db, "event_sequence")).toBe(1)
    })
  }, 60_000)

  redTest("reference crash after commit before notify leaves activity and event durable", async () => {
    await withRefDb("reference-crash", async (filename, db) => {
      const activityID = "oxpa_atomic_crash"
      const invocationID = "oxpi_atomic_crash"
      const result = await childResult(childInput(filename, activityID, invocationID, "crash-value", "crash-after-commit"))
      expect(result.code).toBe(0)
      expect(result.events.some((entry) => entry.type === "result" && entry.status === "committed")).toBe(true)
      expect(result.events.some((entry) => entry.type === "notified")).toBe(false)
      expect(count(db, "oxp_invocation")).toBe(1)
      expect(count(db, "event")).toBe(1)
      expect((await readDurable(filename, activityID)).length).toBe(1)
    })
  }, 60_000)

  for (const size of [256 * 1024, 1024 * 1024, 16 * 1024 * 1024]) {
    redTest(`reference raw-SQL jumbo ${size} bytes has no new atomic-boundary cap (EventV2 staging OPEN)`, async () => {
      await withRefDb(`reference-jumbo-${size}`, async (filename, db) => {
        // This is the reference adapter's raw SQL path, not EventV2
        // stageEventPayload. Staged-payload completeness/generation and the
        // 1MiB outbox envelope remain OPEN producer gates.
        const activityID = `oxpa_jumbo_${size}`
        const invocationID = `oxpi_jumbo_${size}`
        const value = "x".repeat(size)
        const ev = event("admitted", activityID, invocationID, value)
        const result = await beginAtomic({
          db: filename,
          activityID,
          invocationID,
          hostRunID: "host-ref",
          plane: "augmentation",
          tool: "read",
          event: ev,
        })
        expect(result.status).toBe("committed")
        expect(count(db, "event")).toBe(1)
        const stored = readEvent(db, ev.id)
        expect(stored?.seq).toBe(0)
        const data = JSON.parse(String(stored?.data)) as { request: { value: string } }
        expect(data.request.value.length).toBe(size)
        expect(data.request.value.slice(0, 3)).toBe("xxx")
      })
    }, 120_000)
  }
})
