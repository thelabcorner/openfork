/**
 * S3 generation-fenced reclaim, legacy adoption, and corrupt-state audit.
 *
 * Disposable file-backed WAL only. The S1 contract gate is enabled inside the
 * fixture; no production caller, live DB, app, or sidecar is touched.
 */
import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Effect, Exit, Schema, Stream } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import type { DatabaseShape } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import {
  auditCorruptEventPayloads,
  EVENT_PAYLOAD_ORPHAN_GRACE_MS,
  EVENT_PAYLOAD_RECLAIM_LEASE_MS,
  EVENT_PAYLOAD_STAGE_ABANDON_GRACE_MS,
  prepareEventPayload,
  reclaimOrphanedEventPayloads,
} from "@opencode-ai/core/event-payload"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = join(PACKAGE_ROOT, "node_modules", ".cache", "openfork-performance", "oxp-admission")
const CHUNK = 256 * 1024
const History = OxpActivity.HistoryEvent.InvocationAdmitted

type NativeRow = Record<string, unknown>

const makeTemp = async (label: string) => {
  await mkdir(SCRATCH_ROOT, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH_ROOT, `reclaim-${label}-`))
  return { dir, filename: join(dir, "reclaim.db") }
}

const removeTemp = async (dir: string) => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

const databaseLayer = (filename: string) =>
  AppNodeBuilder.build(LayerNode.group([Database.node]), [[Database.node, Database.layerFromPath(filename)]])

const eventLayer = (filename: string) =>
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node]),
    [[Database.node, Database.layerFromPath(filename)]],
  )

const migrate = async (filename: string) => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function* () { yield* Database.Service })).pipe(Effect.provide(databaseLayer(filename))),
  )
}

const withDatabase = async <A>(
  filename: string,
  body: (db: DatabaseShape) => Effect.Effect<A>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* Database.Service
        return yield* body(database.db)
      }),
    ).pipe(Effect.provide(databaseLayer(filename))),
  )

const withDb = async <A>(label: string, body: (filename: string, db: NativeSQLite) => Promise<A>) => {
  const { dir, filename } = await makeTemp(label)
  try {
    await migrate(filename)
    const db = new NativeSQLite(filename)
    try {
      db.exec("PRAGMA busy_timeout = 5000")
      db.exec("PRAGMA foreign_keys = ON")
      db.exec("PRAGMA journal_mode = WAL")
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

const activate = (db: NativeSQLite, now = Date.now()) =>
  db
    .query(
      "UPDATE event_payload_contract SET enabled = 1, activated_at = ? WHERE id = 1 AND enabled = 0 AND contract_version = 3",
    )
    .run(now).changes

const historyData = (activityID: string, invocationID: string, value: string) => ({
  activityID: OxpActivity.ActivityID.make(activityID),
  invocationID: OxpActivity.InvocationID.make(invocationID),
  hostRunID: "host-reclaim-test",
  plane: "augmentation" as const,
  tool: "read",
  request: { value },
  startedAt: Date.now(),
  turnKind: "unattributed" as const,
})

const encodedHistory = (data: ReturnType<typeof historyData>) =>
  JSON.stringify(Schema.encodeUnknownSync(History.data)(data as never))

const publish = async (
  filename: string,
  data: ReturnType<typeof historyData>,
  admit?: (seq: number, tx: DatabaseShape) => Effect.Effect<void>,
) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        return yield* events.publish(History, data as never, admit ? { admit } : undefined)
      }),
    ).pipe(Effect.provide(eventLayer(filename))),
  )
}

const publishExit = async (
  filename: string,
  data: ReturnType<typeof historyData>,
  admit?: (seq: number, tx: DatabaseShape) => Effect.Effect<void>,
) =>
  Effect.runPromise(
    Effect.exit(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* EventV2.Service
          return yield* events.publish(History, data as never, admit ? { admit } : undefined)
        }),
      ).pipe(Effect.provide(eventLayer(filename))),
    ),
  )

const readDurable = async (filename: string, aggregateID: string) => {
  const collected: unknown[] = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        yield* events.durable({ aggregateID }).pipe(
          Stream.take(1),
          Stream.runForEach((event) => Effect.sync(() => collected.push(event))),
        )
      }),
    ).pipe(Effect.provide(eventLayer(filename))),
  )
  return collected
}

const payloadRef = (db: NativeSQLite, aggregateID: string) => {
  const stored = row(db, "SELECT data FROM event WHERE aggregate_id = ? ORDER BY seq DESC LIMIT 1", aggregateID)
  if (!stored) throw new Error(`event ${aggregateID} missing`)
  const data = JSON.parse(String(stored.data)) as Record<string, unknown>
  const ref = data["$eventPayload"] as { id: string; count: number } | undefined
  if (!ref) throw new Error(`event ${aggregateID} has no payload ref`)
  return ref
}

const meta = (db: NativeSQLite, payloadID: string) =>
  row(db, "SELECT * FROM event_payload_meta WHERE payload_id = ?", payloadID)

const chunks = (db: NativeSQLite, payloadID: string) =>
  db
    .query("SELECT * FROM event_payload_chunk WHERE payload_id = ? ORDER BY chunk_index")
    .all(payloadID) as Record<string, unknown>[]

const blocked = (fn: () => unknown) => {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

describe("S3 generation-fenced reclaim and legacy adoption", () => {
  test("legacy refs0 prefix-only payload adopts missing chunks, binds metadata, and reaches ready/claim", async () => {
    await withDb("prefix", async (filename, db) => {
      const value = "p".repeat(CHUNK + 1)
      const data = historyData("oxpa_reclaim_prefix", "oxpi_reclaim_prefix", value)
      const prepared = prepareEventPayload(encodedHistory(data))!
      const now = Date.now()
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state) VALUES (?, ?, 0, ?, 'legacy')",
      ).run(prepared.payloadID, prepared.chunks.length, now)
      db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, 0, ?, ?)",
      ).run(prepared.payloadID, prepared.chunks[0]!, now)
      expect(activate(db)).toBe(1)

      await publish(filename, data)
      const m = meta(db, prepared.payloadID)!
      expect(m.state).toBe("ready")
      expect(m.ready_origin).toBe("staged")
      expect(Number(m.refs)).toBe(1)
      expect(chunks(db, prepared.payloadID)).toHaveLength(prepared.chunks.length)
      expect(chunks(db, prepared.payloadID).every((chunk) => chunk.stage_token === m.stage_token)).toBe(true)
      const durable = await readDurable(filename, "oxpa_reclaim_prefix")
      expect((durable[0] as { data?: { request?: { value?: string } } }).data?.request?.value).toBe(value)
    })
  }, 120_000)

  test("legacy refs0 conflicting prefix is quarantined without an event/claim", async () => {
    await withDb("prefix-conflict", async (filename, db) => {
      const value = "q".repeat(CHUNK + 1)
      const data = historyData("oxpa_reclaim_prefix_conflict", "oxpi_reclaim_prefix_conflict", value)
      const prepared = prepareEventPayload(encodedHistory(data))!
      const now = Date.now()
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state) VALUES (?, ?, 0, ?, 'legacy')",
      ).run(prepared.payloadID, prepared.chunks.length, now)
      db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, 0, 'conflict', ?)",
      ).run(prepared.payloadID, now)
      expect(activate(db)).toBe(1)
      const exit = await publishExit(filename, data)
      expect(Exit.isFailure(exit)).toBe(true)
      const m = meta(db, prepared.payloadID)!
      expect(m.state).toBe("quarantined")
      expect(Number(m.refs)).toBe(0)
      expect(row(db, "SELECT id FROM event WHERE aggregate_id = ?", "oxpa_reclaim_prefix_conflict")).toBeUndefined()
    })
  }, 120_000)

  test("legacy prefix with a stale reclaim token is quarantined, not left staging", async () => {
    await withDb("prefix-token-conflict", async (filename, db) => {
      const value = "k".repeat(CHUNK + 1)
      const data = historyData("oxpa_reclaim_prefix_token", "oxpi_reclaim_prefix_token", value)
      const prepared = prepareEventPayload(encodedHistory(data))!
      const now = Date.now()
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state) VALUES (?, ?, 0, ?, 'legacy')",
      ).run(prepared.payloadID, prepared.chunks.length, now)
      db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, reclaim_token) VALUES (?, 0, ?, ?, 'stale-token')",
      ).run(prepared.payloadID, prepared.chunks[0]!, now)
      expect(activate(db)).toBe(1)
      const exit = await publishExit(filename, data)
      expect(Exit.isFailure(exit)).toBe(true)
      const m = meta(db, prepared.payloadID)!
      expect(m.state).toBe("quarantined")
      expect(Number(m.refs)).toBe(0)
    })
  }, 120_000)

  test("ready refs0 without a live pin is reclaimed atomically", async () => {
    await withDb("ready-reclaim", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "r".repeat(CHUNK + 1)
      await publish(filename, historyData("oxpa_reclaim_ready", "oxpi_reclaim_ready", value))
      const ref = payloadRef(db, "oxpa_reclaim_ready")
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            yield* events.remove("oxpa_reclaim_ready")
          }),
        ).pipe(Effect.provide(eventLayer(filename))),
      )
      const old = Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2
      db.query("UPDATE event_payload_meta SET time_touched = ?, pin_token = NULL, pin_generation = NULL, pin_expires_at = NULL WHERE payload_id = ?").run(old, ref.id)
      const result = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(result.reclaimed).toBe(1)
      expect(meta(db, ref.id)).toBeUndefined()
      expect(chunks(db, ref.id)).toHaveLength(0)
    })
  }, 120_000)

  test("live pin blocks reclaim until expiry; then the same row is reclaimable", async () => {
    await withDb("pin-reclaim", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "v".repeat(CHUNK + 1)
      const data = historyData("oxpa_reclaim_pin", "oxpi_reclaim_pin", value)
      const exit = await publishExit(filename, data, () => Effect.die(new Error("synthetic admit failure")))
      expect(Exit.isFailure(exit)).toBe(true)
      const staged = row(db, "SELECT payload_id, pin_token, pin_expires_at FROM event_payload_meta")!
      const stagedID = String(staged.payload_id)
      const old = Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2
      db.query("UPDATE event_payload_meta SET time_touched = ? WHERE payload_id = ?").run(old, stagedID)
      const blocked = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(blocked.reclaimed).toBe(0)
      expect(meta(db, stagedID)).toBeDefined()

      db.query("UPDATE event_payload_meta SET pin_expires_at = 0 WHERE payload_id = ?").run(stagedID)
      const reclaimed = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(reclaimed.reclaimed).toBe(1)
      expect(meta(db, stagedID)).toBeUndefined()
    })
  }, 120_000)

  test("expired staging is taken over by a stage before reclaim can delete it", async () => {
    await withDb("takeover", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "s".repeat(CHUNK + 1)
      const data = historyData("oxpa_reclaim_takeover", "oxpi_reclaim_takeover", value)
      const prepared = prepareEventPayload(encodedHistory(data))!
      const now = Date.now()
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, stage_token, stage_generation, stage_expires_at) VALUES (?, ?, 0, ?, 'staging', 'old', 1, ?)",
      ).run(prepared.payloadID, prepared.chunks.length, now, now - 1)
      const insert = db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, stage_token, utf16_units, utf8_bytes) VALUES (?, ?, ?, ?, 'old', ?, ?)",
      )
      for (let index = 0; index < prepared.chunks.length; index++) {
        insert.run(prepared.payloadID, index, prepared.chunks[index]!, now, prepared.chunks[index]!.length, prepared.chunkUtf8Bytes[index]!)
      }
      const early = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(early.reclaimed).toBe(0)
      expect(meta(db, prepared.payloadID)?.state).toBe("staging")
      await publish(filename, data)
      const m = meta(db, prepared.payloadID)!
      expect(m.state).toBe("ready")
      expect(Number(m.stage_generation)).toBe(2)
      expect(Number(m.refs)).toBe(1)
    })
  }, 120_000)

  test("expired staging after abandonment grace is reclaimed; stale token cannot survive takeover", async () => {
    await withDb("staging-reclaim", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "w".repeat(CHUNK + 1)
      const data = historyData("oxpa_reclaim_staging", "oxpi_reclaim_staging", value)
      const prepared = prepareEventPayload(encodedHistory(data))!
      const now = Date.now()
      const old = now - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, stage_token, stage_generation, stage_expires_at) VALUES (?, ?, 0, ?, 'staging', 'old', 1, ?)",
      ).run(prepared.payloadID, prepared.chunks.length, old, old)
      const insert = db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, stage_token, utf16_units, utf8_bytes) VALUES (?, ?, ?, ?, 'old', ?, ?)",
      )
      for (let index = 0; index < prepared.chunks.length; index++) {
        insert.run(prepared.payloadID, index, prepared.chunks[index]!, old, prepared.chunks[index]!.length, prepared.chunkUtf8Bytes[index]!)
      }
      const result = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(result.reclaimed).toBe(1)
      expect(meta(db, prepared.payloadID)).toBeUndefined()
      expect(chunks(db, prepared.payloadID)).toHaveLength(0)
    })
  }, 120_000)

  test("reclaim batches are capped at 64 and renew the exact lease", async () => {
    await withDb("batch", async (filename, db) => {
      const old = Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, stage_token, stage_generation, stage_expires_at) VALUES ('batch_payload', 65, 0, ?, 'staging', 'old', 1, ?)",
      ).run(old, old)
      const insert = db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, stage_token, utf16_units, utf8_bytes) VALUES ('batch_payload', ?, 'x', ?, 'old', 1, 1)",
      )
      for (let index = 0; index < 65; index++) insert.run(index, old)
      expect(activate(db)).toBe(1)
      const first = await withDatabase(filename, (database) =>
        reclaimOrphanedEventPayloads(database, { limit: 1, now: old + EVENT_PAYLOAD_STAGE_ABANDON_GRACE_MS + 1 }),
      )
      expect(first.reclaimed).toBe(0)
      expect(first.hasMore).toBe(true)
      expect(chunks(db, "batch_payload")).toHaveLength(1)
      const m = meta(db, "batch_payload")!
      expect(m.state).toBe("reclaiming")
      expect(Number(m.reclaim_expires_at)).toBeGreaterThan(Date.now() + 30_000)

      const second = await withDatabase(filename, (database) =>
        reclaimOrphanedEventPayloads(database, {
          limit: 1,
          now: Number(m.reclaim_expires_at) + 1,
        }),
      )
      expect(second.reclaimed).toBe(1)
      expect(meta(db, "batch_payload")).toBeUndefined()
      expect(chunks(db, "batch_payload")).toHaveLength(0)
    })
  }, 120_000)

  test("expired reclaim lease is taken over with a fresh token", async () => {
    await withDb("stale-reclaim", async (filename, db) => {
      const old = Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, reclaim_token, reclaim_expires_at) VALUES ('stale_payload', 1, 0, ?, 'reclaiming', 'old-token', ?)",
      ).run(old, old)
      db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, reclaim_token) VALUES ('stale_payload', 0, 'x', ?, 'old-token')",
      ).run(old)
      expect(activate(db)).toBe(1)
      const result = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(result.reclaimed).toBe(1)
      expect(meta(db, "stale_payload")).toBeUndefined()
      expect(chunks(db, "stale_payload")).toHaveLength(0)
    })
  }, 120_000)

  test("two OS processes race one reclaim and exactly one wins", async () => {
    await withDb("two-process", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "o".repeat(CHUNK + 1)
      await publish(filename, historyData("oxpa_reclaim_two", "oxpi_reclaim_two", value))
      const ref = payloadRef(db, "oxpa_reclaim_two")
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            yield* events.remove("oxpa_reclaim_two")
          }),
        ).pipe(Effect.provide(eventLayer(filename))),
      )
      db.query("UPDATE event_payload_meta SET time_touched = ?, pin_token = NULL, pin_generation = NULL, pin_expires_at = NULL WHERE payload_id = ?").run(
        Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2,
        ref.id,
      )
      const childScript = join(import.meta.dir, "../fixtures/event-payload-reclaim-child.ts")
      const runChild = async () => {
        const child = Bun.spawn([process.execPath, childScript, filename], {
          cwd: PACKAGE_ROOT,
          stdout: "pipe",
          stderr: "pipe",
        })
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        if (code !== 0) throw new Error(`reclaim child failed: ${stderr}`)
        const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1)
        return JSON.parse(line!) as { reclaimed: number; hasMore: boolean; deferred: boolean }
      }
      const results = await Promise.all([runChild(), runChild()])
      expect(results.reduce((sum, result) => sum + result.reclaimed, 0)).toBe(1)
      expect(meta(db, ref.id)).toBeUndefined()
      expect(chunks(db, ref.id)).toHaveLength(0)
    })
  }, 120_000)

  test("reclaim winner leaves the stage takeover loser typed with no target event", async () => {
    await withDb("reclaim-takeover-race", async (filename, db) => {
      const value = "z".repeat(16 * 1024 * 1024 + 1)
      const data = historyData("oxpa_reclaim_race", "oxpi_reclaim_race", value)
      const prepared = prepareEventPayload(encodedHistory(data))!
      const old = Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, stage_token, stage_generation, stage_expires_at) VALUES (?, ?, 0, ?, 'staging', 'old', 1, ?)",
      ).run(prepared.payloadID, prepared.chunks.length, old, old)
      const insert = db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, stage_token, utf16_units, utf8_bytes) VALUES (?, ?, 'x', ?, 'old', 1, 1)",
      )
      for (let index = 0; index < prepared.chunks.length; index++) insert.run(prepared.payloadID, index, old)
      expect(activate(db)).toBe(1)
      const reclaim = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(reclaim.reclaimed).toBe(0)
      expect(reclaim.hasMore).toBe(true)
      expect(meta(db, prepared.payloadID)?.state).toBe("reclaiming")
      expect(chunks(db, prepared.payloadID)).toHaveLength(1)

      const exit = await publishExit(filename, data)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(row(db, "SELECT id FROM event WHERE aggregate_id = ?", "oxpa_reclaim_race")).toBeUndefined()
      expect(meta(db, prepared.payloadID)?.state).toBe("reclaiming")
      expect(chunks(db, prepared.payloadID)).toHaveLength(1)
    })
  }, 120_000)

  test("stale former owner cannot mark or delete a recreated chunk", async () => {
    await withDb("stale-owner", async (filename, db) => {
      const old = Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, reclaim_token, reclaim_expires_at) VALUES ('stale_owner', 1, 0, ?, 'reclaiming', 'old-token', ?)",
      ).run(old, old)
      db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, reclaim_token) VALUES ('stale_owner', 0, 'x', ?, 'old-token')",
      ).run(old)
      expect(activate(db)).toBe(1)
      const result = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(result.reclaimed).toBe(1)

      const future = Date.now() + 60_000
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, stage_token, stage_generation, stage_expires_at) VALUES ('stale_owner', 1, 0, ?, 'staging', 'new-token', 1, ?)",
      ).run(Date.now(), future)
      db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, stage_token, utf16_units, utf8_bytes) VALUES ('stale_owner', 0, 'x', ?, 'new-token', 1, 1)",
      ).run(Date.now())
      expect(
        blocked(() =>
          db.query("UPDATE event_payload_chunk SET reclaim_token = 'old-token' WHERE payload_id = 'stale_owner'").run(),
        ),
      ).toBe(true)
      expect(
        db.query("DELETE FROM event_payload_chunk WHERE payload_id = 'stale_owner' AND reclaim_token = 'old-token'").run().changes,
      ).toBe(0)
      expect(chunks(db, "stale_owner")).toHaveLength(1)
    })
  }, 120_000)

  test("corrupt audit is bounded, read-only, and never reclaims live refs>0", async () => {
    await withDb("audit", async (filename, db) => {
      const now = Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2
      db.query("INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state) VALUES ('corrupt_live', 1, 1, ?, 'legacy_corrupt')").run(now)
      db.query("INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state) VALUES ('corrupt_zero', 1, 0, ?, 'staging_corrupt')").run(now)
      db.query("INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state) VALUES ('quarantine_zero', 1, 0, ?, 'quarantined')").run(now)
      const audit = await withDatabase(filename, (database) => auditCorruptEventPayloads(database, { limit: 2 }))
      expect(
        audit.sampledCounts.legacy_corrupt + audit.sampledCounts.staging_corrupt + audit.sampledCounts.quarantined,
      ).toBe(2)
      expect(audit.sampleLimit).toBe(2)
      expect(audit.hasMore).toBe(true)
      expect(audit.oldestTimeTouched).toBe(now)
      expect(audit.status).toBe("read-only-unrecoverable")
      const result = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 10 }))
      expect(Number(meta(db, "corrupt_live")?.refs)).toBe(1)
      expect(meta(db, "corrupt_live")).toBeDefined()
      expect(result.reclaimed).toBeGreaterThanOrEqual(1)
    })
  }, 120_000)

  test("quietGate budget returns deferred before writer admission", async () => {
    await withDb("quiet", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "d".repeat(CHUNK + 1)
      await publish(filename, historyData("oxpa_reclaim_quiet", "oxpi_reclaim_quiet", value))
      const ref = payloadRef(db, "oxpa_reclaim_quiet")
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            yield* events.remove("oxpa_reclaim_quiet")
          }),
        ).pipe(Effect.provide(eventLayer(filename))),
      )
      db.query("UPDATE event_payload_meta SET time_touched = ?, pin_token = NULL, pin_generation = NULL, pin_expires_at = NULL WHERE payload_id = ?").run(
        Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2,
        ref.id,
      )
      const result = await withDatabase(filename, (database) =>
        reclaimOrphanedEventPayloads(database, {
          limit: 1,
          quietGate: { wait: () => Effect.never } as never,
          quietWaitBudgetMs: 1,
        }),
      )
      expect(result.deferred).toBe(true)
      expect(result.reclaimed).toBe(0)
      expect(meta(db, ref.id)).toBeDefined()
    })
  }, 120_000)
})
