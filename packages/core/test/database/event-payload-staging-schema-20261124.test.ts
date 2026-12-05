/**
 * S1 generation-fenced event-payload schema and migration oracle.
 *
 * Disposable file-backed SQLite only. The contract fence is disabled by the
 * migration; activation is an explicit test operation. No production database,
 * app, sidecar, or live Session is touched.
 */
import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Effect, Exit, Stream } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { reclaimOrphanedEventPayloads } from "@opencode-ai/core/event-payload"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = join(PACKAGE_ROOT, "node_modules", ".cache", "openfork-performance", "oxp-admission")
const CHUNK = 256 * 1024
const Jumbo = OxpActivity.HistoryEvent.InvocationAdmitted

type NativeRow = Record<string, unknown>

const makeTemp = async (label: string) => {
  await mkdir(SCRATCH_ROOT, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH_ROOT, `${label}-`))
  return { dir, filename: join(dir, "staging-schema.db") }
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
    Effect.scoped(
      Effect.gen(function* () {
        yield* Database.Service
      }),
    ).pipe(Effect.provide(databaseLayer(filename))),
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

const payloadRef = (db: NativeSQLite, aggregateID: string) => {
  const stored = row(db, "SELECT data FROM event WHERE aggregate_id = ? ORDER BY seq DESC LIMIT 1", aggregateID)
  if (!stored) throw new Error(`event ${aggregateID} missing`)
  const data = JSON.parse(String(stored.data)) as Record<string, unknown>
  const ref = data["$eventPayload"] as { id: string; count: number } | undefined
  if (!ref) throw new Error(`event ${aggregateID} has no payload ref`)
  return ref
}

const jumboData = (activityID: string, value: string) => ({
  activityID: OxpActivity.ActivityID.make(activityID),
  invocationID: OxpActivity.InvocationID.create(),
  hostRunID: "host-schema-test",
  plane: "augmentation" as const,
  tool: "read",
  request: { value },
  startedAt: Date.now(),
  turnKind: "unattributed" as const,
})

const publishJumbo = async (filename: string, activityID: string, value = "x".repeat(CHUNK + 1)) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        return yield* events.publish(Jumbo, jumboData(activityID, value) as never)
      }),
    ).pipe(Effect.provide(eventLayer(filename))),
  )
}

const publishExit = async (filename: string, activityID: string, value = "x".repeat(CHUNK + 1)) =>
  Effect.runPromise(
    Effect.exit(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* EventV2.Service
          return yield* events.publish(Jumbo, jumboData(activityID, value) as never)
        }),
      ).pipe(Effect.provide(eventLayer(filename))),
    ),
  )

const withDatabase = async <A>(filename: string, body: (db: Parameters<typeof reclaimOrphanedEventPayloads>[0]) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* Database.Service
        return yield* body(database.db)
      }),
    ).pipe(Effect.provide(databaseLayer(filename))),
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

const payloadProof = (db: NativeSQLite, payloadID: string) => {
  const chunks = db
    .query("SELECT text FROM event_payload_chunk WHERE payload_id = ? ORDER BY chunk_index")
    .all(payloadID) as { text: string }[]
  const text = chunks.map((chunk) => chunk.text).join("")
  return {
    hash: createHash("sha256").update(text, "utf8").digest("hex"),
    bytes: Buffer.byteLength(text, "utf8"),
  }
}

const blocked = (fn: () => unknown) => {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

const META_ADDITIONS = [
  "state",
  "stage_token",
  "stage_generation",
  "stage_expires_at",
  "pin_token",
  "pin_generation",
  "pin_expires_at",
  "reclaim_token",
  "reclaim_expires_at",
  "content_sha256",
  "content_bytes",
  "ready_at",
  "ready_origin",
  "last_claim_token",
  "last_decrement_token",
] as const
const CHUNK_ADDITIONS = ["stage_token", "reclaim_token", "utf16_units", "utf8_bytes"] as const
const NEW_INDEXES = [
  "event_payload_meta_state_refs_touched_idx",
  "event_payload_meta_state_reclaim_expires_idx",
  "event_payload_meta_state_refs_pin_expires_idx",
  "event_payload_meta_state_stage_expires_idx",
] as const
const NEW_MIGRATIONS = [
  "20261124192918_oxp_event_payload_staging_v3",
  "20261124193000_oxp_event_payload_staging_guards",
] as const

/** Rewind the additive S1 shape to the pre-S1 table shape while preserving rows. */
const rewindToOldShape = (db: NativeSQLite) => {
  const triggers = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('event_payload_contract','event_payload_meta','event_payload_chunk')",
    )
    .all() as { name: string }[]
  for (const trigger of triggers) db.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`)
  for (const index of NEW_INDEXES) db.exec(`DROP INDEX IF EXISTS ${index}`)
  db.exec("DROP TABLE IF EXISTS event_payload_contract")
  for (const column of META_ADDITIONS) db.exec(`ALTER TABLE event_payload_meta DROP COLUMN ${column}`)
  for (const column of CHUNK_ADDITIONS) db.exec(`ALTER TABLE event_payload_chunk DROP COLUMN ${column}`)
  db.query("DELETE FROM migration WHERE id IN (?, ?)").run(...NEW_MIGRATIONS)
}

const activate = (db: NativeSQLite, now = Date.now()) =>
  db
    .query(
      "UPDATE event_payload_contract SET enabled = 1, activated_at = ? WHERE id = 1 AND enabled = 0 AND contract_version = 3",
    )
    .run(now).changes

describe("event payload staging S1 schema", () => {
  test("migration installs a disabled contract, additive columns/indexes/triggers, and keeps the old jumbo publish readable", async () => {
    await withDb("schema", async (filename, db) => {
      expect(row(db, "SELECT id, enabled, contract_version, activated_at FROM event_payload_contract WHERE id = 1")).toEqual({
        id: 1,
        enabled: 0,
        contract_version: 3,
        activated_at: null,
      })

      const metaColumns = new Set(
        (db.query("PRAGMA table_info(event_payload_meta)").all() as { name: string }[]).map((column) => column.name),
      )
      for (const name of [
        "state",
        "stage_token",
        "stage_generation",
        "stage_expires_at",
        "pin_token",
        "pin_generation",
        "pin_expires_at",
        "reclaim_token",
        "reclaim_expires_at",
        "content_sha256",
        "content_bytes",
        "ready_at",
        "ready_origin",
        "last_claim_token",
        "last_decrement_token",
      ]) {
        expect(metaColumns.has(name)).toBe(true)
      }
      const chunkColumns = new Set(
        (db.query("PRAGMA table_info(event_payload_chunk)").all() as { name: string }[]).map((column) => column.name),
      )
      for (const name of ["stage_token", "reclaim_token", "utf16_units", "utf8_bytes"]) {
        expect(chunkColumns.has(name)).toBe(true)
      }
      const indexes = new Set(
        (db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((row) => row.name),
      )
      for (const name of [
        "event_payload_meta_state_refs_touched_idx",
        "event_payload_meta_state_reclaim_expires_idx",
        "event_payload_meta_state_refs_pin_expires_idx",
        "event_payload_meta_state_stage_expires_idx",
      ]) {
        expect(indexes.has(name)).toBe(true)
      }
      const triggers = new Set(
        (db.query("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as { name: string }[]).map((row) => row.name),
      )
      for (const name of [
        "event_payload_contract_activation_guard",
        "event_payload_meta_insert_guard",
        "event_payload_meta_legacy_ready_guard",
        "event_payload_chunk_insert_guard",
        "event_payload_meta_refs_increment_guard",
      ]) {
        expect(triggers.has(name)).toBe(true)
      }

      const value = "x".repeat(CHUNK + 1)
      await publishJumbo(filename, "oxpa_schema_jumbo", value)
      const ref = payloadRef(db, "oxpa_schema_jumbo")
      expect(ref.count).toBe(2)
      expect(
        row(db, "SELECT state, refs, stage_token FROM event_payload_meta WHERE payload_id = ?", ref.id),
      ).toEqual({ state: "legacy", refs: 1, stage_token: null })
      const chunks = db
        .query("SELECT stage_token, utf16_units, utf8_bytes FROM event_payload_chunk WHERE payload_id = ?")
        .all(ref.id) as { stage_token: string | null; utf16_units: number | null; utf8_bytes: number | null }[]
      expect(chunks.every((chunk) => chunk.stage_token === null && chunk.utf16_units === null && chunk.utf8_bytes === null)).toBe(true)

      const durable = await readDurable(filename, "oxpa_schema_jumbo")
      expect(durable).toHaveLength(1)
      expect((durable[0] as { data?: { request?: { value?: string } } }).data?.request?.value).toBe(value)
    })
  }, 120_000)

  test("activation is one-shot and old writers fail closed after enable", async () => {
    await withDb("activation", async (filename, db) => {
      await publishJumbo(filename, "oxpa_activation_legacy")
      const ref = payloadRef(db, "oxpa_activation_legacy")
      const now = Date.now()
      expect(
        blocked(() =>
          db
            .query(
              "INSERT OR REPLACE INTO event_payload_contract (id, enabled, contract_version, activated_at) VALUES (1, 1, 3, ?)",
            )
            .run(now),
        ),
      ).toBe(true)
      expect(
        blocked(() =>
          db
            .query(
              "INSERT OR REPLACE INTO event_payload_contract (id, enabled, contract_version, activated_at) VALUES (1, 0, 3, NULL)",
            )
            .run(),
        ),
      ).toBe(true)
      expect(row(db, "SELECT enabled, activated_at FROM event_payload_contract WHERE id = 1")).toEqual({
        enabled: 0,
        activated_at: null,
      })
      expect(activate(db, now)).toBe(1)
      expect(activate(db, now + 1)).toBe(0)
      expect(row(db, "SELECT enabled, activated_at FROM event_payload_contract WHERE id = 1")).toEqual({
        enabled: 1,
        activated_at: now,
      })
      expect(blocked(() => db.query("UPDATE event_payload_contract SET enabled = 0 WHERE id = 1").run())).toBe(true)
      expect(blocked(() => db.query("DELETE FROM event_payload_contract WHERE id = 1").run())).toBe(true)

      expect(
        blocked(() =>
          db
            .query("INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched) VALUES ('old_meta', 1, 0, ?)")
            .run(now),
        ),
      ).toBe(true)
      expect(
        blocked(() =>
          db
            .query("INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, 9, 'x', ?)")
            .run(ref.id, now),
        ),
      ).toBe(true)
      expect(
        blocked(() => db.query("UPDATE event_payload_meta SET refs = refs + 1 WHERE payload_id = ?").run(ref.id)),
      ).toBe(true)
      expect(
        blocked(() => db.query("UPDATE event_payload_chunk SET text = 'bad' WHERE payload_id = ?").run(ref.id)),
      ).toBe(true)
      expect(
        blocked(() => db.query("DELETE FROM event_payload_chunk WHERE payload_id = ?").run(ref.id)),
      ).toBe(true)

      const exit = await publishExit(filename, "oxpa_activation_new")
      expect(Exit.isFailure(exit)).toBe(false)
      expect(row(db, "SELECT id FROM event WHERE aggregate_id = ?", "oxpa_activation_new")).toBeDefined()
      const durable = await readDurable(filename, "oxpa_activation_legacy")
      expect(durable).toHaveLength(1)
    })
  }, 120_000)

  test("verified_legacy promotion preserves NULL chunk metadata and freezes old writes", async () => {
    await withDb("verified", async (filename, db) => {
      await publishJumbo(filename, "oxpa_verified_legacy")
      const ref = payloadRef(db, "oxpa_verified_legacy")
      const proof = payloadProof(db, ref.id)
      expect(proof.hash).toBe(ref.id)
      expect(activate(db)).toBe(1)
      const promoted = db
        .query(
          "UPDATE event_payload_meta SET state = 'ready', ready_origin = 'verified_legacy', stage_token = 'legacy-t', stage_generation = 1, stage_expires_at = ?, content_sha256 = ?, content_bytes = ?, ready_at = ? WHERE payload_id = ? AND state = 'legacy' AND refs > 0",
        )
        .run(Date.now() + 60_000, proof.hash, proof.bytes, Date.now(), ref.id).changes
      expect(promoted).toBe(1)
      expect(
        row(db, "SELECT state, ready_origin, content_sha256, content_bytes FROM event_payload_meta WHERE payload_id = ?", ref.id),
      ).toEqual({
        state: "ready",
        ready_origin: "verified_legacy",
        content_sha256: proof.hash,
        content_bytes: proof.bytes,
      })
      const chunks = db
        .query("SELECT stage_token, utf16_units, utf8_bytes FROM event_payload_chunk WHERE payload_id = ?")
        .all(ref.id) as { stage_token: string | null; utf16_units: number | null; utf8_bytes: number | null }[]
      expect(chunks.every((chunk) => chunk.stage_token === null && chunk.utf16_units === null && chunk.utf8_bytes === null)).toBe(true)
      expect(
        blocked(() => db.query("UPDATE event_payload_chunk SET text = 'bad' WHERE payload_id = ?").run(ref.id)),
      ).toBe(true)
      expect(
        blocked(() => db.query("UPDATE event_payload_meta SET refs = refs + 1 WHERE payload_id = ?").run(ref.id)),
      ).toBe(true)
      expect(
        blocked(() => db.query("UPDATE event_payload_meta SET content_sha256 = 'bad' WHERE payload_id = ?").run(ref.id)),
      ).toBe(true)
      const durable = await readDurable(filename, "oxpa_verified_legacy")
      expect(durable).toHaveLength(1)
    })
  }, 120_000)

  test("staged path requires current token, bounds, and a frozen ready descriptor", async () => {
    await withDb("staged", async (filename, db) => {
      expect(activate(db)).toBe(1)
      const text = JSON.stringify({ value: "staged" })
      const payloadID = createHash("sha256").update(text, "utf8").digest("hex")
      const bytes = Buffer.byteLength(text, "utf8")
      const now = Date.now()
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, stage_token, stage_generation, stage_expires_at) VALUES (?, 1, 0, ?, 'staging', 't1', 1, ?)",
      ).run(payloadID, now, now + 60_000)
      db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, stage_token, utf16_units, utf8_bytes) VALUES (?, 0, ?, ?, 't1', ?, ?)",
      ).run(payloadID, text, now, text.length, bytes)
      expect(
        blocked(() =>
          db
            .query(
              "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, stage_token, utf16_units, utf8_bytes) VALUES (?, 1, 'x', ?, 'wrong', 1, 1)",
            )
            .run(payloadID, now),
        ),
      ).toBe(true)
      expect(
        blocked(() => db.query("UPDATE event_payload_chunk SET text = 'bad' WHERE payload_id = ?").run(payloadID)),
      ).toBe(true)

      expect(
        db
          .query(
            "UPDATE event_payload_meta SET stage_token = 't2', stage_generation = 2, stage_expires_at = ? WHERE payload_id = ? AND state = 'staging' AND refs = 0",
          )
          .run(now + 60_000, payloadID).changes,
      ).toBe(1)
      expect(
        db
          .query("UPDATE event_payload_chunk SET stage_token = 't2' WHERE payload_id = ? AND stage_token = 't1'")
          .run(payloadID).changes,
      ).toBe(1)
      expect(
        db
          .query(
            "UPDATE event_payload_meta SET state = 'ready', ready_origin = 'staged', content_sha256 = ?, content_bytes = ?, ready_at = ?, pin_token = 'pin', pin_generation = 1, pin_expires_at = ? WHERE payload_id = ? AND state = 'staging' AND refs = 0",
          )
          .run(payloadID, bytes, now, now + 60_000, payloadID).changes,
      ).toBe(1)
      expect(row(db, "SELECT state, ready_origin FROM event_payload_meta WHERE payload_id = ?", payloadID)).toEqual({
        state: "ready",
        ready_origin: "staged",
      })
      expect(
        blocked(() => db.query("UPDATE event_payload_chunk SET text = 'bad' WHERE payload_id = ?").run(payloadID)),
      ).toBe(true)
    })
  }, 120_000)

  test("staging can bind NULL legacy chunk metadata once before ready", async () => {
    await withDb("null-bind", async (filename, db) => {
      const text = JSON.stringify({ value: "legacy-null" })
      const payloadID = createHash("sha256").update(text, "utf8").digest("hex")
      const bytes = Buffer.byteLength(text, "utf8")
      const now = Date.now()
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state) VALUES (?, 1, 0, ?, 'legacy')",
      ).run(payloadID, now)
      db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, 0, ?, ?)",
      ).run(payloadID, text, now)
      expect(activate(db)).toBe(1)
      expect(
        db
          .query(
            "UPDATE event_payload_meta SET state = 'staging', stage_token = 't1', stage_generation = 1, stage_expires_at = ? WHERE payload_id = ? AND state = 'legacy' AND refs = 0",
          )
          .run(now + 60_000, payloadID).changes,
      ).toBe(1)
      expect(
        db
          .query(
            "UPDATE event_payload_chunk SET stage_token = 't1', utf16_units = ?, utf8_bytes = ? WHERE payload_id = ? AND stage_token IS NULL AND utf16_units IS NULL AND utf8_bytes IS NULL",
          )
          .run(text.length, bytes, payloadID).changes,
      ).toBe(1)
      expect(
        db
          .query(
            "UPDATE event_payload_meta SET state = 'ready', ready_origin = 'staged', content_sha256 = ?, content_bytes = ?, ready_at = ?, pin_token = 'pin', pin_generation = 1, pin_expires_at = ? WHERE payload_id = ? AND state = 'staging' AND refs = 0",
          )
          .run(payloadID, bytes, now, now + 60_000, payloadID).changes,
      ).toBe(1)
      expect(row(db, "SELECT state, ready_origin FROM event_payload_meta WHERE payload_id = ?", payloadID)).toEqual({
        state: "ready",
        ready_origin: "staged",
      })
    })
  }, 120_000)

  test("audited legacy_corrupt decrement can quarantine at refs=0", async () => {
    await withDb("corrupt-decrement", async (filename, db) => {
      await publishJumbo(filename, "oxpa_corrupt_decrement")
      const ref = payloadRef(db, "oxpa_corrupt_decrement")
      expect(activate(db)).toBe(1)
      expect(
        db
          .query("UPDATE event_payload_meta SET state = 'legacy_corrupt' WHERE payload_id = ? AND state = 'legacy' AND refs > 0")
          .run(ref.id).changes,
      ).toBe(1)
      const touched = Number(row(db, "SELECT time_touched FROM event_payload_meta WHERE payload_id = ?", ref.id)?.time_touched)
      expect(
        db
          .query(
            "UPDATE event_payload_meta SET state = 'quarantined', refs = 0, last_decrement_token = 'd1', time_touched = ? WHERE payload_id = ? AND state = 'legacy_corrupt' AND refs > 0",
          )
          .run(touched + 1, ref.id).changes,
      ).toBe(1)
      expect(row(db, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
        state: "quarantined",
        refs: 0,
      })
    })
  }, 120_000)

  test("missing contract row fails closed", async () => {
    await withDb("missing-contract", async (_filename, db) => {
      db.exec("DROP TRIGGER event_payload_contract_no_delete")
      db.query("DELETE FROM event_payload_contract WHERE id = 1").run()
      expect(
        blocked(() =>
          db
            .query(
              "INSERT INTO event_payload_contract (id, enabled, contract_version, activated_at) VALUES (1, 1, 3, ?)",
            )
            .run(Date.now()),
        ),
      ).toBe(true)
      expect(row(db, "SELECT id FROM event_payload_contract WHERE id = 1")).toBeUndefined()
      expect(
        blocked(() =>
          db
            .query("INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched) VALUES ('missing', 1, 0, ?)")
            .run(Date.now()),
        ),
      ).toBe(true)
    })
  }, 120_000)

  test("corrupt legacy metadata is quarantined without deleting reachable chunks", async () => {
    await withDb("corrupt", async (filename, db) => {
      await publishJumbo(filename, "oxpa_corrupt_legacy")
      const ref = payloadRef(db, "oxpa_corrupt_legacy")
      db.query("UPDATE event_payload_chunk SET text = 'corrupt' WHERE payload_id = ? AND chunk_index = 0").run(ref.id)
      expect(activate(db)).toBe(1)
      expect(
        db
          .query("UPDATE event_payload_meta SET state = 'legacy_corrupt' WHERE payload_id = ? AND state = 'legacy' AND refs > 0")
          .run(ref.id).changes,
      ).toBe(1)
      expect(row(db, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
        state: "legacy_corrupt",
        refs: 1,
      })
      expect(
        Number(row(db, "SELECT count(*) AS n FROM event_payload_chunk WHERE payload_id = ?", ref.id)?.n),
      ).toBe(ref.count)
      const reclaim = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(reclaim.reclaimed).toBe(0)
      expect(
        Number(row(db, "SELECT count(*) AS n FROM event_payload_chunk WHERE payload_id = ?", ref.id)?.n),
      ).toBe(ref.count)
    })
  }, 120_000)

  test("migrates a pre-S1 old table shape without losing legacy payloads or old checksums", async () => {
    const { dir, filename } = await makeTemp("old-shape")
    try {
      await migrate(filename)
      await publishJumbo(filename, "oxpa_old_shape")
      const before = new NativeSQLite(filename)
      const ref = payloadRef(before, "oxpa_old_shape")
      const eventData = String(row(before, "SELECT data FROM event WHERE aggregate_id = ?", "oxpa_old_shape")?.data)
      const oldChecksums = before
        .query("SELECT id, checksum FROM migration WHERE id NOT IN (?, ?) ORDER BY id")
        .all(...NEW_MIGRATIONS) as { id: string; checksum: string | null }[]
      rewindToOldShape(before)
      expect(
        (before.query("PRAGMA table_info(event_payload_meta)").all() as { name: string }[]).some(
          (column) => column.name === "state",
        ),
      ).toBe(false)
      expect(row(before, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_payload_contract'")).toBeUndefined()
      before.close()

      await migrate(filename)
      const after = new NativeSQLite(filename)
      try {
        expect(row(after, "SELECT enabled, contract_version FROM event_payload_contract WHERE id = 1")).toEqual({
          enabled: 0,
          contract_version: 3,
        })
        expect(row(after, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
          state: "legacy",
          refs: 1,
        })
        expect(String(row(after, "SELECT data FROM event WHERE aggregate_id = ?", "oxpa_old_shape")?.data)).toBe(eventData)
        const newChecksums = after
          .query("SELECT id, checksum FROM migration WHERE id NOT IN (?, ?) ORDER BY id")
          .all(...NEW_MIGRATIONS) as { id: string; checksum: string | null }[]
        expect(newChecksums).toEqual(oldChecksums)
        expect(
          after.query("SELECT id FROM migration WHERE id IN (?, ?)").all(...NEW_MIGRATIONS),
        ).toHaveLength(2)
      } finally {
        after.close()
      }

      await publishJumbo(filename, "oxpa_old_shape_after")
      const durable = await readDurable(filename, "oxpa_old_shape_after")
      expect(durable).toHaveLength(1)
    } finally {
      await removeTemp(dir)
    }
  }, 120_000)

  test("migration converges while a WAL reader holds a snapshot", async () => {
    const { dir, filename } = await makeTemp("reader-ddl")
    try {
      await migrate(filename)
      const old = new NativeSQLite(filename)
      rewindToOldShape(old)
      old.close()

      const reader = new NativeSQLite(filename)
      reader.exec("PRAGMA journal_mode = WAL")
      reader.exec("PRAGMA busy_timeout = 1000")
      reader.exec("BEGIN")
      reader.query("SELECT count(*) FROM event_payload_meta").get()
      try {
        const started = performance.now()
        await migrate(filename)
        expect(performance.now() - started).toBeLessThan(10_000)
      } finally {
        reader.exec("COMMIT")
        reader.close()
      }

      const check = new NativeSQLite(filename)
      try {
        expect(row(check, "SELECT enabled FROM event_payload_contract WHERE id = 1")).toEqual({ enabled: 0 })
        expect(
          (check.query("PRAGMA table_info(event_payload_meta)").all() as { name: string }[]).some(
            (column) => column.name === "state",
          ),
        ).toBe(true)
      } finally {
        check.close()
      }
    } finally {
      await removeTemp(dir)
    }
  }, 120_000)

  test("repeated and concurrent startup is idempotent", async () => {
    const { dir, filename } = await makeTemp("startup")
    try {
      await migrate(filename)
      await migrate(filename)
      await Promise.all([migrate(filename), migrate(filename)])
      const db = new NativeSQLite(filename)
      try {
        expect(row(db, "SELECT count(*) AS n FROM event_payload_contract")?.n).toBe(1)
        expect(row(db, "SELECT count(*) AS n FROM migration WHERE id IN (?, ?)", ...NEW_MIGRATIONS)?.n).toBe(2)
      } finally {
        db.close()
      }
    } finally {
      await removeTemp(dir)
    }
  }, 120_000)
})
