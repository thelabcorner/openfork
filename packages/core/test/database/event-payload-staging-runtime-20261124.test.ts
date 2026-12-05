/**
 * S2 generation-fenced staging/claim runtime oracle.
 *
 * Disposable file-backed WAL databases only. Gate 0 is the historical normal
 * path; these tests activate the contract in the fixture and exercise the new
 * stage/ready/pin/claim path. No production caller or live DB is touched.
 */
import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Effect, Exit, Schema, Stream } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import type { DatabaseShape } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import {
  EVENT_PAYLOAD_ORPHAN_GRACE_MS,
  prepareEventPayload,
  reclaimOrphanedEventPayloads,
  stagePreparedEventPayload,
} from "@opencode-ai/core/event-payload"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = join(PACKAGE_ROOT, "node_modules", ".cache", "openfork-performance", "oxp-admission")
const CHUNK = 256 * 1024
const History = OxpActivity.HistoryEvent.InvocationAdmitted

type NativeRow = Record<string, unknown>

const makeTemp = async (label: string) => {
  await mkdir(SCRATCH_ROOT, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH_ROOT, `runtime-${label}-`))
  return { dir, filename: join(dir, "runtime.db") }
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
  body: (db: Parameters<typeof reclaimOrphanedEventPayloads>[0]) => Effect.Effect<A>,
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
  hostRunID: "host-runtime-test",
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

describe("S2 generation-fenced staging runtime", () => {
  test("gate-enabled new jumbo stages ready, claims refs=1, clears pin, and reads exact content", async () => {
    await withDb("new", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "x".repeat(CHUNK + 1)
      const data = historyData("oxpa_runtime_new", "oxpi_runtime_new", value)
      await publish(filename, data)
      const ref = payloadRef(db, "oxpa_runtime_new")
      const m = meta(db, ref.id)!
      expect(ref.count).toBe(2)
      expect(m.state).toBe("ready")
      expect(m.ready_origin).toBe("staged")
      expect(m.refs).toBe(1)
      expect(m.pin_token).toBeNull()
      expect(m.last_claim_token).toBeTruthy()
      expect(m.content_sha256).toBe(ref.id)
      expect(Number(m.content_bytes)).toBe(Buffer.byteLength(encodedHistory(data), "utf8"))
      const stored = chunks(db, ref.id)
      expect(stored).toHaveLength(2)
      expect(stored.every((chunk) => chunk.stage_token === m.stage_token && chunk.reclaim_token === null)).toBe(true)
      expect(stored.every((chunk) => Number(chunk.utf16_units) > 0 && Number(chunk.utf8_bytes) > 0)).toBe(true)
      const durable = await readDurable(filename, "oxpa_runtime_new")
      expect((durable[0] as { data?: { request?: { value?: string } } }).data?.request?.value).toBe(value)
    })
  }, 120_000)

  test("identical content reuses one staged payload and increments refs without duplicate chunks", async () => {
    await withDb("reuse", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "y".repeat(CHUNK + 1)
      const data = historyData("oxpa_runtime_reuse", "oxpi_runtime_reuse", value)
      await publish(filename, data)
      const first = payloadRef(db, "oxpa_runtime_reuse")
      const before = chunks(db, first.id).length
      await publish(filename, data)
      const second = payloadRef(db, "oxpa_runtime_reuse")
      expect(second.id).toBe(first.id)
      expect(Number(meta(db, first.id)?.refs)).toBe(2)
      expect(chunks(db, first.id)).toHaveLength(before)
    })
  }, 120_000)

  test("failed claim rolls back the event and leaves an active pin unstealable until expiry", async () => {
    await withDb("claim-rollback", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "z".repeat(CHUNK + 1)
      const data = historyData("oxpa_runtime_rollback", "oxpi_runtime_rollback", value)
      const failed = await publishExit(filename, data, () => Effect.die(new Error("synthetic admit failure")))
      expect(Exit.isFailure(failed)).toBe(true)
      expect(row(db, "SELECT id FROM event WHERE aggregate_id = ?", "oxpa_runtime_rollback")).toBeUndefined()
      const staged = row(db, "SELECT payload_id, refs, state, pin_token FROM event_payload_meta")!
      const stagedID = String(staged.payload_id)
      expect(staged.state).toBe("ready")
      expect(Number(staged.refs)).toBe(0)
      expect(staged.pin_token).not.toBeNull()

      const busy = await publishExit(filename, data)
      expect(Exit.isFailure(busy)).toBe(true)
      expect(Number(row(db, "SELECT refs FROM event_payload_meta WHERE payload_id = ?", stagedID)?.refs)).toBe(0)

      db.query("UPDATE event_payload_meta SET pin_expires_at = 0 WHERE payload_id = ?").run(stagedID)
      await publish(filename, data)
      expect(Number(row(db, "SELECT refs FROM event_payload_meta WHERE payload_id = ?", stagedID)?.refs)).toBe(1)
    })
  }, 120_000)

  test("expired staging takeover adopts chunks and advances generation", async () => {
    await withDb("takeover", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "t".repeat(CHUNK + 1)
      const data = historyData("oxpa_runtime_takeover", "oxpi_runtime_takeover", value)
      const prepared = prepareEventPayload(encodedHistory(data))!
      const now = Date.now()
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, stage_token, stage_generation, stage_expires_at) VALUES (?, ?, 0, ?, 'staging', 'old-token', 1, ?)",
      ).run(prepared.payloadID, prepared.chunks.length, now - 10_000, now - 1)
      const insert = db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, stage_token, utf16_units, utf8_bytes) VALUES (?, ?, ?, ?, 'old-token', ?, ?)",
      )
      for (let index = 0; index < prepared.chunks.length; index++) {
        insert.run(prepared.payloadID, index, prepared.chunks[index]!, now, prepared.chunks[index]!.length, prepared.chunkUtf8Bytes[index]!)
      }

      await publish(filename, data)
      const m = meta(db, prepared.payloadID)!
      expect(m.state).toBe("ready")
      expect(Number(m.stage_generation)).toBe(2)
      expect(m.stage_token).not.toBe("old-token")
      expect(Number(m.refs)).toBe(1)
      expect(chunks(db, prepared.payloadID).every((chunk) => chunk.stage_token === m.stage_token)).toBe(true)
    })
  }, 120_000)

  test("legacy refs>0 promotes to verified_legacy and claims without rewriting chunks", async () => {
    await withDb("legacy", async (filename, db) => {
      const value = "l".repeat(CHUNK + 1)
      const data = historyData("oxpa_runtime_legacy", "oxpi_runtime_legacy", value)
      await publish(filename, data)
      const legacy = payloadRef(db, "oxpa_runtime_legacy")
      const legacyChunks = chunks(db, legacy.id).map((chunk) => chunk.text)
      expect(meta(db, legacy.id)?.state).toBe("legacy")
      expect(activate(db)).toBe(1)
      await publish(filename, data)
      const m = meta(db, legacy.id)!
      expect(m.state).toBe("ready")
      expect(m.ready_origin).toBe("verified_legacy")
      expect(Number(m.refs)).toBe(2)
      expect(chunks(db, legacy.id).map((chunk) => chunk.text)).toEqual(legacyChunks)
      expect(chunks(db, legacy.id).every((chunk) => chunk.stage_token === null && chunk.reclaim_token === null)).toBe(true)
    })
  }, 120_000)

  test("corrupt legacy refs>0 fails typed without incrementing refs", async () => {
    await withDb("legacy-corrupt", async (filename, db) => {
      const value = "c".repeat(CHUNK + 1)
      const data = historyData("oxpa_runtime_legacy_corrupt", "oxpi_runtime_legacy_corrupt", value)
      await publish(filename, data)
      const legacy = payloadRef(db, "oxpa_runtime_legacy_corrupt")
      db.query("UPDATE event_payload_chunk SET text = 'corrupt' WHERE payload_id = ? AND chunk_index = 0").run(legacy.id)
      expect(activate(db)).toBe(1)
      const exit = await publishExit(filename, data)
      expect(Exit.isFailure(exit)).toBe(true)
      const m = meta(db, legacy.id)!
      expect(m.state).toBe("legacy_corrupt")
      expect(Number(m.refs)).toBe(1)
    })
  }, 120_000)

  test("transient legacy verification failure does not transition or increment refs", async () => {
    await withDb("legacy-transient", async (filename, db) => {
      const value = "q".repeat(CHUNK + 1)
      const data = historyData("oxpa_runtime_legacy_transient", "oxpi_runtime_legacy_transient", value)
      await publish(filename, data)
      const legacy = payloadRef(db, "oxpa_runtime_legacy_transient")
      expect(activate(db)).toBe(1)
      const prepared = prepareEventPayload(encodedHistory(data))!
      const exit = await withDatabase(filename, (database) => {
        const proxy = new Proxy(database, {
          get(target, property, receiver) {
            if (property === "select") {
              return (...args: unknown[]) => {
                if (args.length > 0) throw new Error("SQLITE_BUSY")
                return (target.select as (...input: unknown[]) => unknown)(...args)
              }
            }
            return Reflect.get(target, property, receiver)
          },
        })
        return Effect.exit(stagePreparedEventPayload(proxy as typeof database, prepared))
      })
      expect(Exit.isFailure(exit)).toBe(true)
      const m = meta(db, legacy.id)!
      expect(m.state).toBe("legacy")
      expect(Number(m.refs)).toBe(1)
    })
  }, 120_000)

  test("legacy metadata chunk_count mismatch is classified as legacy_corrupt", async () => {
    await withDb("legacy-count", async (filename, db) => {
      const value = "n".repeat(CHUNK + 1)
      const data = historyData("oxpa_runtime_legacy_count", "oxpi_runtime_legacy_count", value)
      await publish(filename, data)
      const legacy = payloadRef(db, "oxpa_runtime_legacy_count")
      db.query("UPDATE event_payload_meta SET chunk_count = chunk_count + 1 WHERE payload_id = ?").run(legacy.id)
      expect(activate(db)).toBe(1)
      const exit = await publishExit(filename, data)
      expect(Exit.isFailure(exit)).toBe(true)
      const m = meta(db, legacy.id)!
      expect(m.state).toBe("legacy_corrupt")
      expect(Number(m.refs)).toBe(1)
    })
  }, 120_000)

  test("remove uses audited decrement token/time and clears refs/pin", async () => {
    await withDb("remove", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "r".repeat(CHUNK + 1)
      await publish(filename, historyData("oxpa_runtime_remove", "oxpi_runtime_remove", value))
      const ref = payloadRef(db, "oxpa_runtime_remove")
      const before = meta(db, ref.id)!
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            yield* events.remove("oxpa_runtime_remove")
          }),
        ).pipe(Effect.provide(eventLayer(filename))),
      )
      const after = meta(db, ref.id)!
      expect(Number(after.refs)).toBe(0)
      expect(after.pin_token).toBeNull()
      expect(after.last_decrement_token).not.toBeNull()
      expect(Number(after.time_touched)).toBeGreaterThan(Number(before.time_touched))
    })
  }, 120_000)

  test("gate-enabled reclaim deletes a zero-ref payload under a token lease", async () => {
    await withDb("reclaim-deferred", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "g".repeat(CHUNK + 1)
      await publish(filename, historyData("oxpa_runtime_reclaim", "oxpi_runtime_reclaim", value))
      const ref = payloadRef(db, "oxpa_runtime_reclaim")
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const events = yield* EventV2.Service
            yield* events.remove("oxpa_runtime_reclaim")
          }),
        ).pipe(Effect.provide(eventLayer(filename))),
      )
      db.query("UPDATE event_payload_meta SET time_touched = ?, pin_token = NULL, pin_generation = NULL, pin_expires_at = NULL WHERE payload_id = ?").run(
        Date.now() - EVENT_PAYLOAD_ORPHAN_GRACE_MS * 2,
        ref.id,
      )
      const result = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(result.reclaimed).toBe(1)
      expect(result.deferred).toBe(false)
      expect(meta(db, ref.id)).toBeUndefined()
      expect(chunks(db, ref.id)).toHaveLength(0)
    })
  }, 120_000)

  test("16MiB+1 gate-enabled jumbo remains exact and readable", async () => {
    await withDb("16mib", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const value = "m".repeat(16 * 1024 * 1024 + 1)
      await publish(filename, historyData("oxpa_runtime_16mib", "oxpi_runtime_16mib", value))
      const ref = payloadRef(db, "oxpa_runtime_16mib")
      expect(ref.count).toBeGreaterThan(60)
      expect(meta(db, ref.id)?.state).toBe("ready")
      const durable = await readDurable(filename, "oxpa_runtime_16mib")
      expect((durable[0] as { data?: { request?: { value?: string } } }).data?.request?.value).toBe(value)
    })
  }, 120_000)
})
