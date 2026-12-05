/**
 * P0 EventV2 jumbo staging RED / compatibility oracle.
 *
 * This is TEST-ONLY and opt-in:
 *   OPENFORK_STAGING_RED=1 bun test event-payload-staging-contract-20261124.test.ts
 *
 * Current staging is count-only (`event.ts:174-231`, `event-payload.ts:283-301`):
 * meta/chunk rows are written before the event transaction, and the claim only
 * checks that meta exists. The RED cases assert the required safe behavior
 * (no event with an unreadable staged payload); they fail on current EventV2 and
 * are the S2 gate. The compatibility cases are green now and must stay green.
 *
 * The v3 state/token/pin/reclaim contract is not present in production yet;
 * the two-process stage-pause/GC barrier remains OPEN because current code has no
 * post-stage/pre-claim hook. No production/schema edits are made here.
 */
import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Effect, Exit, Stream } from "effect"
import { and, eq } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import type { DatabaseShape } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventPayloadChunkTable } from "@opencode-ai/core/event/sql"
import {
  EVENT_PAYLOAD_ORPHAN_GRACE_MS,
  EVENT_PAYLOAD_REF,
  reclaimOrphanedEventPayloads,
  resolveEventPayloadRef,
} from "@opencode-ai/core/event-payload"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { admittedAtomicEvent } from "./fixtures/oxp-atomic-boundary-reference"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = join(PACKAGE_ROOT, "node_modules", ".cache", "openfork-performance", "event-payload-staging")
const RED_ENABLED = process.env["OPENFORK_STAGING_RED"] === "1"
const redTest = RED_ENABLED ? test : test.skipIf(true)

const CHUNK = 256 * 1024

type NativeRow = Record<string, unknown>

const makeTemp = async (label: string) => {
  await mkdir(SCRATCH_ROOT, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH_ROOT, `${label}-`))
  return { dir, filename: join(dir, "staging.db") }
}

const removeTemp = async (dir: string) => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

const layerFor = (filename: string) =>
  AppNodeBuilder.build(LayerNode.group([Database.node]), [[Database.node, Database.layerFromPath(filename)]])

const realLayer = (filename: string) =>
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node]),
    [[Database.node, Database.layerFromPath(filename)]],
  )

const migrate = async (filename: string) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Database.Service
      }),
    ).pipe(Effect.provide(layerFor(filename))),
  )
}

const withDb = async <A>(label: string, body: (filename: string, db: NativeSQLite) => Promise<A>) => {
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

const row = (db: NativeSQLite, sql: string, ...params: unknown[]): NativeRow | undefined =>
  (db.query(sql).get(...(params as never[])) as NativeRow | null) ?? undefined

const count = (db: NativeSQLite, table: string, where = "") =>
  Number(row(db, `SELECT count(*) AS n FROM ${table} ${where}`)?.n ?? -1)

const payloadRef = (db: NativeSQLite, eventID: string) => {
  const stored = row(db, "SELECT data FROM event WHERE id = ?", eventID)
  if (stored === undefined) throw new Error(`event ${eventID} missing`)
  const data = JSON.parse(String(stored.data)) as Record<string, unknown>
  const ref = data[EVENT_PAYLOAD_REF] as { id: string; count: number } | undefined
  if (ref === undefined) throw new Error(`event ${eventID} has no ${EVENT_PAYLOAD_REF}`)
  return ref
}

const admitted = (eventID: string, activityID: string, invocationID: string, value: string) =>
  admittedAtomicEvent(eventID, activityID, invocationID, "host-ref", "augmentation", "read", value)

const publishEffect = (
  filename: string,
  event: ReturnType<typeof admitted>,
  admit?: (seq: number, tx: DatabaseShape) => Effect.Effect<void>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const events = yield* EventV2.Service
      return yield* events.publish(OxpActivityContract.HistoryEvent.InvocationAdmitted, event.data as never, {
        id: event.id as never,
        ...(admit ? { admit } : {}),
      })
    }),
  ).pipe(Effect.provide(realLayer(filename)))

const publish = async (
  filename: string,
  event: ReturnType<typeof admitted>,
  admit?: (seq: number, tx: DatabaseShape) => Effect.Effect<void>,
) => {
  await Effect.runPromise(publishEffect(filename, event, admit))
}

const publishExit = async (
  filename: string,
  event: ReturnType<typeof admitted>,
  admit?: (seq: number, tx: DatabaseShape) => Effect.Effect<void>,
) => Effect.runPromise(Effect.exit(publishEffect(filename, event, admit)))

const durableEffect = (filename: string, aggregateID: string) =>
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
  ).pipe(Effect.provide(realLayer(filename)))

const readDurable = async (filename: string, aggregateID: string) =>
  Effect.runPromise(durableEffect(filename, aggregateID))

const withDatabase = async <A>(filename: string, body: (db: DatabaseShape) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* Database.Service
        return yield* body(database.db)
      }),
    ).pipe(Effect.provide(layerFor(filename))),
  )

describe("EventV2 jumbo staging current-code RED", () => {
  redTest("actual EventV2 commits an event with a staged chunk index gap", async () => {
    await withDb("index-gap", async (filename, db) => {
      const activityID = "oxpa_staging_gap"
      const invocationID = "oxpi_staging_gap"
      const value = "x".repeat(CHUNK + 1)
      await publish(filename, admitted("evt_staging_gap_seed", activityID, invocationID, value))
      const ref = payloadRef(db, "evt_staging_gap_seed")
      expect(ref.count).toBe(2)

      db.query("UPDATE event_payload_chunk SET chunk_index = 2 WHERE payload_id = ? AND chunk_index = 1").run(ref.id)
      const exit = await publishExit(filename, admitted("evt_staging_gap_target", activityID, invocationID, value))

      expect(Exit.isFailure(exit)).toBe(true)
      expect(row(db, "SELECT id FROM event WHERE id = ?", "evt_staging_gap_target")).toBeUndefined()
      expect(row(db, "SELECT refs FROM event_payload_meta WHERE payload_id = ?", ref.id)?.refs).toBe(1)
    })
  }, 60_000)

  redTest("actual EventV2 commits an event with corrupt staged chunk text", async () => {
    await withDb("corrupt-chunk", async (filename, db) => {
      const activityID = "oxpa_staging_corrupt"
      const invocationID = "oxpi_staging_corrupt"
      const value = "x".repeat(CHUNK + 1)
      await publish(filename, admitted("evt_staging_corrupt_seed", activityID, invocationID, value))
      const ref = payloadRef(db, "evt_staging_corrupt_seed")

      db.query("UPDATE event_payload_chunk SET text = 'corrupt' WHERE payload_id = ? AND chunk_index = 0").run(ref.id)
      const exit = await publishExit(filename, admitted("evt_staging_corrupt_target", activityID, invocationID, value))

      expect(Exit.isFailure(exit)).toBe(true)
      expect(row(db, "SELECT id FROM event WHERE id = ?", "evt_staging_corrupt_target")).toBeUndefined()
      expect(row(db, "SELECT refs FROM event_payload_meta WHERE payload_id = ?", ref.id)?.refs).toBe(1)
    })
  }, 60_000)

  redTest("actual claim-boundary chunk deletion commits an unreadable event", async () => {
    await withDb("claim-boundary-delete", async (filename, db) => {
      const activityID = "oxpa_staging_claim_delete"
      const invocationID = "oxpi_staging_claim_delete"
      const value = "x".repeat(CHUNK + 1)
      await publish(filename, admitted("evt_staging_claim_seed", activityID, invocationID, value))
      const ref = payloadRef(db, "evt_staging_claim_seed")

      // The test-only admit hook runs after staging and before the event insert /
      // increment, so this deterministically models a GC/competitor deleting a
      // chunk between stage and claim.
      const exit = await publishExit(
        filename,
        admitted("evt_staging_claim_target", activityID, invocationID, value),
        (_seq, tx) =>
          tx
            .delete(EventPayloadChunkTable)
            .where(and(eq(EventPayloadChunkTable.payload_id, ref.id), eq(EventPayloadChunkTable.chunk_index, 1)))
            .run()
            .pipe(Effect.orDie),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      expect(row(db, "SELECT id FROM event WHERE id = ?", "evt_staging_claim_target")).toBeUndefined()
      expect(row(db, "SELECT refs FROM event_payload_meta WHERE payload_id = ?", ref.id)?.refs).toBe(1)
      expect(count(db, "event_payload_chunk", `WHERE payload_id = '${ref.id}'`)).toBe(2)
    })
  }, 60_000)

  redTest("normal jumbo Unicode, astral and NUL payload round-trips", async () => {
    await withDb("unicode", async (filename) => {
      const value = `${"a".repeat(CHUNK)}\u0000😀é𝄞`
      await publish(filename, admitted("evt_staging_unicode", "oxpa_staging_unicode", "oxpi_staging_unicode", value))
      const durable = await readDurable(filename, "oxpa_staging_unicode")
      expect(durable).toHaveLength(1)
      const stored = (durable[0] as { data?: { request?: { value?: string } } } | undefined)?.data?.request?.value
      expect(stored).toBe(value)
    })
  }, 60_000)

  redTest("normal 16MiB+1 payload remains readable (existing jumbo path)", async () => {
    await withDb("16mib", async (filename) => {
      const value = "x".repeat(16 * 1024 * 1024 + 1)
      await publish(filename, admitted("evt_staging_16mib", "oxpa_staging_16mib", "oxpi_staging_16mib", value))
      const durable = await readDurable(filename, "oxpa_staging_16mib")
      expect(durable).toHaveLength(1)
      const stored = (durable[0] as { data?: { request?: { value?: string } } } | undefined)?.data?.request?.value
      expect(stored?.length).toBe(value.length)
      expect(stored).toBe(value)
    })
  }, 120_000)

  redTest("legacy 513-chunk resolver compatibility without giant allocation", async () => {
    await withDb("legacy-513", async (filename, db) => {
      const json = JSON.stringify({ value: "a".repeat(513) })
      const chunks: string[] = []
      for (let index = 0; index < 513; index++) {
        const start = Math.floor((index * json.length) / 513)
        const end = Math.floor(((index + 1) * json.length) / 513)
        chunks.push(json.slice(start, end) || " ")
      }
      // The fallback space above can alter the payload; rebuild from the actual
      // concatenation so the content address is exact.
      const text = chunks.join("")
      const payloadID = createHash("sha256").update(text, "utf8").digest("hex")
      db.query("INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched) VALUES (?, 513, 0, ?)").run(
        payloadID,
        Date.now(),
      )
      const insert = db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, ?, ?, ?)",
      )
      for (let index = 0; index < chunks.length; index++) {
        insert.run(payloadID, index, chunks[index]!, Date.now())
      }

      const resolved = await withDatabase(filename, (database) =>
        resolveEventPayloadRef(database, { [EVENT_PAYLOAD_REF]: { id: payloadID, count: 513 } }),
      )
      expect((resolved as { value?: string }).value).toBe(chunks.join("").slice(10, -2))
    })
  }, 60_000)

  redTest("duplicate ref with conflicting chunk count fails closed", async () => {
    await withDb("ref-count-conflict", async (filename, db) => {
      const json = JSON.stringify({ value: "x" })
      const payloadID = createHash("sha256").update(json, "utf8").digest("hex")
      db.query("INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched) VALUES (?, 2, 1, ?)").run(
        payloadID,
        Date.now(),
      )
      db.query("INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, 0, ?, ?)").run(
        payloadID,
        json.slice(0, 4),
        Date.now(),
      )
      db.query("INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, 1, ?, ?)").run(
        payloadID,
        json.slice(4),
        Date.now(),
      )
      const exit = await withDatabase(filename, (database) =>
        Effect.exit(resolveEventPayloadRef(database, { [EVENT_PAYLOAD_REF]: { id: payloadID, count: 1 } })),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("EventPayloadRehydrateError")
    })
  }, 60_000)

  redTest("actual orphan reclaim removes zero-ref chunks and meta", async () => {
    await withDb("reclaim", async (filename, db) => {
      const payloadID = createHash("sha256").update("orphan", "utf8").digest("hex")
      const old = Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2
      db.query("INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched) VALUES (?, 1, 0, ?)").run(
        payloadID,
        old,
      )
      db.query("INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, 0, ?, ?)").run(
        payloadID,
        "orphan",
        old,
      )
      const result = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(result.reclaimed).toBe(1)
      expect(row(db, "SELECT payload_id FROM event_payload_meta WHERE payload_id = ?", payloadID)).toBeUndefined()
      expect(row(db, "SELECT payload_id FROM event_payload_chunk WHERE payload_id = ?", payloadID)).toBeUndefined()
    })
  }, 60_000)

})
