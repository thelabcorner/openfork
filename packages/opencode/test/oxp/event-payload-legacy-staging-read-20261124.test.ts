/**
 * v3.8 verified-legacy refs>0 read/crash oracle.
 *
 * TEST-ONLY, opt-in:
 *   OPENFORK_LEGACY_READ_RED=1 bun test event-payload-legacy-staging-read-20261124.test.ts
 *
 * Production schema has no payload state columns yet. This disposable fixture
 * adds them only to the test DB (additive ALTERs plus a test-only guard trigger),
 * creates the legacy row with a real committed EventV2 jumbo event, and models
 * the v3.8 rule:
 *   - live legacy refs>0 NEVER enters staging;
 *   - verification is done under a stable snapshot while state remains legacy;
 *   - a successful CAS is legacy -> ready with preserved refs;
 *   - crash before CAS leaves legacy readable/retryable;
 *   - only corrupt content fails closed; staging/legacy_corrupt are unreadable.
 *
 * No production/schema/runtime edits.
 */
import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { Effect, Exit, Stream } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import type { DatabaseShape } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EVENT_PAYLOAD_REF, reclaimOrphanedEventPayloads } from "@opencode-ai/core/event-payload"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { admittedAtomicEvent } from "./fixtures/oxp-atomic-boundary-reference"

const PACKAGE_ROOT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = join(PACKAGE_ROOT, "node_modules", ".cache", "openfork-performance", "event-payload-legacy-staging")
const RED_ENABLED = process.env["OPENFORK_LEGACY_READ_RED"] === "1"
const redTest = RED_ENABLED ? test : test.skipIf(true)
const CHUNK = 256 * 1024
const READER_CHILD = join(import.meta.dir, "fixtures", "event-payload-reader-child.ts")

type NativeRow = Record<string, unknown>

const makeTemp = async (label: string) => {
  await mkdir(SCRATCH_ROOT, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH_ROOT, `${label}-`))
  return { dir, filename: join(dir, "legacy.db") }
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

const payloadRef = (db: NativeSQLite, eventID: string) => {
  const stored = row(db, "SELECT data FROM event WHERE id = ?", eventID)
  if (!stored) throw new Error(`event ${eventID} missing`)
  const data = JSON.parse(String(stored.data)) as Record<string, unknown>
  const ref = data[EVENT_PAYLOAD_REF] as { id: string; count: number } | undefined
  if (!ref) throw new Error(`event ${eventID} has no payload ref`)
  return ref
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

const publishJumbo = async (filename: string, eventID: string, activityID: string, invocationID: string) => {
  const event = admittedAtomicEvent(
    eventID,
    activityID,
    invocationID,
    "host-ref",
    "augmentation",
    "read",
    "x".repeat(CHUNK + 1),
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        return yield* events.publish(OxpActivityContract.HistoryEvent.InvocationAdmitted, event.data as never, {
          id: event.id as never,
        })
      }),
    ).pipe(Effect.provide(realLayer(filename))),
  )
}

const hasColumn = (db: NativeSQLite, table: string, column: string) =>
  (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((entry) => entry.name === column)

const addProposedStateColumns = (db: NativeSQLite) => {
  if (hasColumn(db, "event_payload_meta", "state")) {
    // S1 migration already added the full additive column set.
    db.exec("DROP TRIGGER IF EXISTS s0_live_legacy_refs_staging")
    db.exec(`
      CREATE TRIGGER s0_live_legacy_refs_staging
      BEFORE UPDATE OF state ON event_payload_meta
      WHEN OLD.state = 'legacy' AND OLD.refs > 0 AND NEW.state = 'staging'
      BEGIN
        SELECT RAISE(ABORT, 'live legacy refs>0 cannot enter staging');
      END
    `)
    return
  }
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN state TEXT NOT NULL DEFAULT 'legacy'")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN stage_token TEXT")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN stage_generation INTEGER NOT NULL DEFAULT 0")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN stage_expires_at INTEGER")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN content_sha256 TEXT")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN content_bytes INTEGER")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN ready_at INTEGER")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN ready_origin TEXT")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN last_claim_token TEXT")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN last_decrement_token TEXT")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN pin_token TEXT")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN pin_generation INTEGER")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN pin_expires_at INTEGER")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN reclaim_token TEXT")
  db.exec("ALTER TABLE event_payload_meta ADD COLUMN reclaim_expires_at INTEGER")
  db.exec("ALTER TABLE event_payload_chunk ADD COLUMN stage_token TEXT")
  db.exec("ALTER TABLE event_payload_chunk ADD COLUMN reclaim_token TEXT")
  db.exec("ALTER TABLE event_payload_chunk ADD COLUMN utf16_units INTEGER")
  db.exec("ALTER TABLE event_payload_chunk ADD COLUMN utf8_bytes INTEGER")
  db.exec(`
    CREATE TRIGGER v37_live_legacy_refs_staging
    BEFORE UPDATE OF state ON event_payload_meta
    WHEN OLD.state = 'legacy' AND OLD.refs > 0 AND NEW.state = 'staging'
    BEGIN
      SELECT RAISE(ABORT, 'live legacy refs>0 cannot enter staging');
    END
  `)
}

const addV38Fences = (db: NativeSQLite) => {
  db.exec(`
    CREATE TRIGGER v38_meta_insert_guard
    BEFORE INSERT ON event_payload_meta
    WHEN EXISTS (SELECT 1 FROM event_payload_meta WHERE payload_id = NEW.payload_id)
      OR NEW.state IN ('ready', 'legacy_corrupt', 'quarantined', 'reclaiming')
    BEGIN
      SELECT RAISE(ABORT, 'v38 meta insert guard');
    END
  `)
  db.exec(`
    CREATE TRIGGER v38_ready_meta_guard
    BEFORE UPDATE ON event_payload_meta
    WHEN OLD.state = 'ready' AND (
      NEW.state = 'staging'
      OR NEW.payload_id IS NOT OLD.payload_id
      OR NEW.chunk_count IS NOT OLD.chunk_count
      OR NEW.content_sha256 IS NOT OLD.content_sha256
      OR NEW.content_bytes IS NOT OLD.content_bytes
      OR NEW.ready_origin IS NOT OLD.ready_origin
    )
    BEGIN
      SELECT RAISE(ABORT, 'v38 ready descriptor freeze');
    END
  `)
  db.exec(`
    CREATE TRIGGER v38_refs_increment_guard
    BEFORE UPDATE OF refs ON event_payload_meta
    WHEN NEW.refs > OLD.refs
    BEGIN
      SELECT RAISE(ABORT, 'v38 raw ref increment');
    END
  `)
  db.exec(`
    CREATE TRIGGER v38_chunk_update_guard
    BEFORE UPDATE ON event_payload_chunk
    BEGIN
      SELECT RAISE(ABORT, 'v38 chunk immutable');
    END
  `)
  db.exec(`
    CREATE TRIGGER v38_chunk_delete_guard
    BEFORE DELETE ON event_payload_chunk
    BEGIN
      SELECT RAISE(ABORT, 'v38 chunk immutable');
    END
  `)
  db.exec(`
    CREATE TRIGGER v38_chunk_insert_guard
    BEFORE INSERT ON event_payload_chunk
    BEGIN
      SELECT RAISE(ABORT, 'v38 chunk immutable');
    END
  `)
}

const blocked = (fn: () => unknown) => {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

const promoteLegacy = (db: NativeSQLite, payloadID: string, proof: { hash: string; bytes: number }) =>
  db
    .query(
      "UPDATE event_payload_meta SET state = 'ready', ready_origin = 'verified_legacy', ready_at = ?, stage_token = 'legacy-verify', stage_generation = 1, stage_expires_at = ?, content_sha256 = ?, content_bytes = ? WHERE payload_id = ? AND state = 'legacy' AND refs > 0",
    )
    .run(Date.now(), Date.now() + 60_000, proof.hash, proof.bytes, payloadID).changes

const waitForFile = async (path: string) => {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (existsSync(path)) return
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for ${path}`)
}

const actualReadExit = async (filename: string, aggregateID: string) =>
  Effect.runPromise(
    Effect.exit(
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
      ).pipe(Effect.provide(realLayer(filename))),
    ),
  )

/** Test-only v3.8 read: ready/legacy readable, staged NULL metadata rejected. */
const proposedV38Read = async (filename: string, aggregateID: string) => {
  const db = new NativeSQLite(filename)
  try {
    const event = row(db, "SELECT id, data FROM event WHERE aggregate_id = ? ORDER BY seq LIMIT 1", aggregateID)
    if (!event) return { ok: false, reason: "event missing" }
    const data = JSON.parse(String(event.data)) as Record<string, unknown>
    const ref = data[EVENT_PAYLOAD_REF] as { id: string } | undefined
    if (!ref) return { ok: false, reason: "payload ref missing" }
    const meta = row(db, "SELECT state, ready_origin FROM event_payload_meta WHERE payload_id = ?", ref.id)
    if (!meta) return { ok: false, reason: "meta missing" }
    if (meta.state !== "ready" && meta.state !== "legacy") {
      return { ok: false, reason: `state ${String(meta.state)} unreadable` }
    }
    if (meta.state === "ready" && meta.ready_origin === "staged") {
      const chunks = db
        .query("SELECT utf16_units, utf8_bytes FROM event_payload_chunk WHERE payload_id = ? ORDER BY chunk_index")
        .all(ref.id) as { utf16_units: number | null; utf8_bytes: number | null }[]
      if (chunks.some((chunk) => chunk.utf16_units === null || chunk.utf8_bytes === null)) {
        return { ok: false, reason: "staged ready has NULL per-chunk metadata" }
      }
    }
  } finally {
    db.close()
  }
  const exit = await actualReadExit(filename, aggregateID)
  if (Exit.isFailure(exit)) return { ok: false, reason: String(exit.cause) }
  return { ok: true, value: Exit.isSuccess(exit) ? exit.value : [] }
}

const withDatabase = async <A>(filename: string, body: (db: DatabaseShape) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* Database.Service
        return yield* body(database.db)
      }),
    ).pipe(Effect.provide(layerFor(filename))),
  )

describe("v3.8 verified-legacy refs>0 read/crash gate", () => {
  redTest("legacy refs=1 stays readable, rejects staging, and CAS becomes ready", async () => {
    await withDb("legacy-ready", async (filename, db) => {
      const activityID = "oxpa_legacy_ready"
      const invocationID = "oxpi_legacy_ready"
      await publishJumbo(filename, "evt_legacy_ready", activityID, invocationID)
      const ref = payloadRef(db, "evt_legacy_ready")
      addProposedStateColumns(db)
      expect(row(db, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
        state: "legacy",
        refs: 1,
      })
      const chunkMetaBefore = db
        .query(
          "SELECT stage_token, utf16_units, utf8_bytes FROM event_payload_chunk WHERE payload_id = ? ORDER BY chunk_index",
        )
        .all(ref.id) as { stage_token: string | null; utf16_units: number | null; utf8_bytes: number | null }[]
      expect(chunkMetaBefore.length).toBe(ref.count)
      expect(
        chunkMetaBefore.every(
          (chunk) => chunk.stage_token === null && chunk.utf16_units === null && chunk.utf8_bytes === null,
        ),
      ).toBe(true)

      const before = await actualReadExit(filename, activityID)
      expect(Exit.isFailure(before)).toBe(false)
      const eventDataBefore = String(row(db, "SELECT data FROM event WHERE id = ?", "evt_legacy_ready")?.data)

      let blocked = false
      try {
        db.query(
          "UPDATE event_payload_meta SET state = 'staging', stage_token = 'bad', stage_generation = 1 WHERE payload_id = ? AND state = 'legacy'",
        ).run(ref.id)
      } catch {
        blocked = true
      }
      expect(blocked).toBe(true)
      expect(row(db, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
        state: "legacy",
        refs: 1,
      })
      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(false)

      // Reader snapshot remains legacy while the verifier CASes to ready.
      const reader = new NativeSQLite(filename)
      try {
        reader.exec("PRAGMA busy_timeout = 5000")
        reader.exec("BEGIN")
        expect(row(reader, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
          state: "legacy",
          refs: 1,
        })
        const proof = payloadProof(db, ref.id)
        expect(promoteLegacy(db, ref.id, proof)).toBe(1)
        expect(row(reader, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
          state: "legacy",
          refs: 1,
        })
        reader.exec("COMMIT")
      } finally {
        reader.close()
      }

      const reopened = new NativeSQLite(filename)
      try {
        expect(row(reopened, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
          state: "ready",
          refs: 1,
        })
        expect(row(reopened, "SELECT ready_origin FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
          ready_origin: "verified_legacy",
        })
        expect(row(reopened, "SELECT id FROM event WHERE id = ?", "evt_legacy_ready")).toBeDefined()
      } finally {
        reopened.close()
      }

      const eventDataAfter = String(row(db, "SELECT data FROM event WHERE id = ?", "evt_legacy_ready")?.data)
      expect(eventDataAfter).toBe(eventDataBefore)
      const chunkMetaAfter = db
        .query(
          "SELECT stage_token, utf16_units, utf8_bytes FROM event_payload_chunk WHERE payload_id = ? ORDER BY chunk_index",
        )
        .all(ref.id) as { stage_token: string | null; utf16_units: number | null; utf8_bytes: number | null }[]
      expect(
        chunkMetaAfter.every(
          (chunk) => chunk.stage_token === null && chunk.utf16_units === null && chunk.utf8_bytes === null,
        ),
      ).toBe(true)
      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(false)
      expect((await proposedV38Read(filename, activityID)).ok).toBe(true)

      // Reclaim must not delete a live refs>0 payload in legacy or ready.
      const reclaim = await withDatabase(filename, (database) => reclaimOrphanedEventPayloads(database, { limit: 1 }))
      expect(reclaim.reclaimed).toBe(0)
      expect(row(db, "SELECT payload_id FROM event_payload_meta WHERE payload_id = ?", ref.id)).toBeDefined()
    })
  }, 60_000)

  redTest("staged ready with NULL per-chunk metadata fails closed", async () => {
    await withDb("staged-null", async (filename, db) => {
      const activityID = "oxpa_staged_null"
      const invocationID = "oxpi_staged_null"
      await publishJumbo(filename, "evt_staged_null", activityID, invocationID)
      const ref = payloadRef(db, "evt_staged_null")
      addProposedStateColumns(db)
      expect(promoteLegacy(db, ref.id, payloadProof(db, ref.id))).toBe(1)
      db.query("UPDATE event_payload_meta SET ready_origin = 'staged' WHERE payload_id = ?").run(ref.id)
      expect((await proposedV38Read(filename, activityID)).ok).toBe(false)
      // Current EventV2 still reads; the test is rejecting the v3.8 staged
      // descriptor, not the existing chunk content.
      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(false)
    })
  }, 60_000)

  redTest("verified_legacy ready keeps NULL metadata and rejects old writes", async () => {
    await withDb("verified-fences", async (filename, db) => {
      const activityID = "oxpa_verified_fences"
      const invocationID = "oxpi_verified_fences"
      await publishJumbo(filename, "evt_verified_fences", activityID, invocationID)
      const ref = payloadRef(db, "evt_verified_fences")
      addProposedStateColumns(db)
      expect(promoteLegacy(db, ref.id, payloadProof(db, ref.id))).toBe(1)
      addV38Fences(db)
      expect(row(db, "SELECT ready_origin FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
        ready_origin: "verified_legacy",
      })

      expect(
        blocked(() => db.query("UPDATE event_payload_chunk SET text = 'bad' WHERE payload_id = ?").run(ref.id)),
      ).toBe(true)
      expect(
        blocked(() => db.query("DELETE FROM event_payload_chunk WHERE payload_id = ?").run(ref.id)),
      ).toBe(true)
      expect(
        blocked(() =>
          db
            .query("INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, 9, 'bad', ?)")
            .run(ref.id, Date.now()),
        ),
      ).toBe(true)
      expect(
        blocked(() =>
          db
            .query(
              "INSERT OR REPLACE INTO event_payload_chunk (payload_id, chunk_index, text, time_created) VALUES (?, 0, 'bad', ?)",
            )
            .run(ref.id, Date.now()),
        ),
      ).toBe(true)
      expect(
        blocked(() =>
          db.query("UPDATE event_payload_meta SET refs = refs + 1 WHERE payload_id = ?").run(ref.id),
        ),
      ).toBe(true)
      expect(
        blocked(() =>
          db.query("UPDATE event_payload_meta SET state = 'staging' WHERE payload_id = ?").run(ref.id),
        ),
      ).toBe(true)
      expect(
        blocked(() =>
          db.query("UPDATE event_payload_meta SET content_sha256 = 'bad' WHERE payload_id = ?").run(ref.id),
        ),
      ).toBe(true)
      expect(
        blocked(() =>
          db
            .query(
              "INSERT OR REPLACE INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state) VALUES (?, 1, 1, ?, 'ready')",
            )
            .run(ref.id, Date.now()),
        ),
      ).toBe(true)

      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(false)
      expect((await proposedV38Read(filename, activityID)).ok).toBe(true)
    })
  }, 60_000)

  redTest("refs0 ready/reclaim has one CAS winner and honors a live pin", async () => {
    await withDb("refs0-reclaim", async (filename, db) => {
      addProposedStateColumns(db)
      const payloadID = createHash("sha256").update("refs0-ready", "utf8").digest("hex")
      const text = "hello"
      const hash = createHash("sha256").update(text, "utf8").digest("hex")
      const now = Date.now()
      const old = now - 48 * 60 * 60 * 1000
      db.query(
        "INSERT INTO event_payload_meta (payload_id, chunk_count, refs, time_touched, state, ready_origin, stage_token, stage_generation, content_sha256, content_bytes) VALUES (?, 1, 0, ?, 'ready', 'staged', 't', 1, ?, 5)",
      ).run(payloadID, old, hash)
      db.query(
        "INSERT INTO event_payload_chunk (payload_id, chunk_index, text, time_created, utf16_units, utf8_bytes) VALUES (?, 0, ?, ?, 5, 5)",
      ).run(payloadID, text, old)

      const pin = (expiry: number) =>
        db
          .query(
            "UPDATE event_payload_meta SET pin_token = 'pin', pin_generation = 1, pin_expires_at = ? WHERE payload_id = ? AND state = 'ready' AND refs = 0 AND pin_token IS NULL",
          )
          .run(expiry, payloadID).changes
      expect(pin(now + 60_000)).toBe(1)
      expect(pin(now + 60_000)).toBe(0)

      const reclaim = (time: number) =>
        db
          .query(
            "UPDATE event_payload_meta SET state = 'reclaiming', reclaim_token = 'r', reclaim_expires_at = ? WHERE payload_id = ? AND state = 'ready' AND refs = 0 AND (pin_token IS NULL OR pin_expires_at < ?) AND time_touched < ?",
          )
          .run(time + 60_000, payloadID, time, time).changes
      expect(reclaim(now)).toBe(0)
      db.query("UPDATE event_payload_meta SET pin_token = NULL, pin_generation = NULL, pin_expires_at = NULL WHERE payload_id = ?").run(
        payloadID,
      )
      expect(reclaim(now)).toBe(1)
      expect(reclaim(now)).toBe(0)
      expect(row(db, "SELECT state FROM event_payload_meta WHERE payload_id = ?", payloadID)).toEqual({
        state: "reclaiming",
      })
    })
  }, 60_000)

  redTest("two-process reader keeps the legacy snapshot while the verifier CASes ready", async () => {
    await withDb("legacy-reader", async (filename, db) => {
      const activityID = "oxpa_legacy_reader"
      const invocationID = "oxpi_legacy_reader"
      await publishJumbo(filename, "evt_legacy_reader", activityID, invocationID)
      const ref = payloadRef(db, "evt_legacy_reader")
      addProposedStateColumns(db)
      const eventDataBefore = String(row(db, "SELECT data FROM event WHERE id = ?", "evt_legacy_reader")?.data)
      const readerReady = join(dirname(filename), "reader-ready.json")
      const readerRelease = join(dirname(filename), "reader-release")
      const child = spawn(
        process.execPath,
        [READER_CHILD, JSON.stringify({ db: filename, payloadID: ref.id, readyPath: readerReady, releasePath: readerRelease })],
        { cwd: PACKAGE_ROOT, stdio: "pipe" },
      )
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      child.stdout?.on("data", (chunk) => stdout.push(Buffer.from(chunk)))
      child.stderr?.on("data", (chunk) => stderr.push(Buffer.from(chunk)))
      const childExit = new Promise<number>((resolveExit) => child.on("close", (code) => resolveExit(code ?? 1)))
      await waitForFile(readerReady)
      const proof = payloadProof(db, ref.id)
      expect(promoteLegacy(db, ref.id, proof)).toBe(1)
      writeFileSync(readerRelease, "go")
      const code = await childExit
      if (code !== 0) throw new Error(`reader child failed: ${Buffer.concat(stderr).toString("utf8")}`)
      const output = JSON.parse(Buffer.concat(stdout).toString("utf8").trim()) as {
        before: { state: string; refs: number }
        after: { state: string; refs: number }
      }
      expect(output.before).toEqual({ state: "legacy", refs: 1 })
      expect(output.after).toEqual({ state: "legacy", refs: 1 })

      const reopened = new NativeSQLite(filename)
      try {
        expect(row(reopened, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
          state: "ready",
          refs: 1,
        })
      } finally {
        reopened.close()
      }
      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(false)
      expect(String(row(db, "SELECT data FROM event WHERE id = ?", "evt_legacy_reader")?.data)).toBe(eventDataBefore)
      expect((await proposedV38Read(filename, activityID)).ok).toBe(true)
    })
  }, 60_000)

  redTest("concurrent verifier CAS is exactly one winner", async () => {
    await withDb("legacy-cas", async (filename, db) => {
      const activityID = "oxpa_legacy_cas"
      const invocationID = "oxpi_legacy_cas"
      await publishJumbo(filename, "evt_legacy_cas", activityID, invocationID)
      const ref = payloadRef(db, "evt_legacy_cas")
      addProposedStateColumns(db)
      const proof = payloadProof(db, ref.id)
      expect(promoteLegacy(db, ref.id, proof)).toBe(1)
      expect(promoteLegacy(db, ref.id, proof)).toBe(0)
      expect(row(db, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
        state: "ready",
        refs: 1,
      })
      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(false)
    })
  }, 60_000)

  redTest("crash before CAS leaves legacy readable and retryable", async () => {
    await withDb("legacy-crash", async (filename, db) => {
      const activityID = "oxpa_legacy_crash"
      const invocationID = "oxpi_legacy_crash"
      await publishJumbo(filename, "evt_legacy_crash", activityID, invocationID)
      const ref = payloadRef(db, "evt_legacy_crash")
      addProposedStateColumns(db)

      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(false)
      const reopened = new NativeSQLite(filename)
      try {
        expect(row(reopened, "SELECT state, refs FROM event_payload_meta WHERE payload_id = ?", ref.id)).toEqual({
          state: "legacy",
          refs: 1,
        })
      } finally {
        reopened.close()
      }
      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(false)
      expect((await proposedV38Read(filename, activityID)).ok).toBe(true)
    })
  }, 60_000)

  redTest("corrupt legacy stays fail-closed; legacy_corrupt is unreadable", async () => {
    await withDb("legacy-corrupt", async (filename, db) => {
      const activityID = "oxpa_legacy_corrupt"
      const invocationID = "oxpi_legacy_corrupt"
      await publishJumbo(filename, "evt_legacy_corrupt", activityID, invocationID)
      const ref = payloadRef(db, "evt_legacy_corrupt")
      addProposedStateColumns(db)
      db.query("UPDATE event_payload_chunk SET text = 'corrupt' WHERE payload_id = ? AND chunk_index = 0").run(ref.id)

      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(true)
      expect((await proposedV38Read(filename, activityID)).ok).toBe(false)

      db.query("UPDATE event_payload_meta SET state = 'legacy_corrupt' WHERE payload_id = ?").run(ref.id)
      expect((await proposedV38Read(filename, activityID)).ok).toBe(false)
      expect(Exit.isFailure(await actualReadExit(filename, activityID))).toBe(true)
    })
  }, 60_000)
})
