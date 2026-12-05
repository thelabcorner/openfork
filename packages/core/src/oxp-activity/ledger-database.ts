/**
 * Strict no-bootstrap OXP ledger database owner (pre-cutover building block).
 *
 * Ordinary activation NEVER creates a database, runs native migrations,
 * initializes ChunkDB, forks a sealer, performs background checkpointing, or
 * falls back to the native Session database. Its physical writer lease spans
 * the complete Effect service lifetime and is refused for another process.
 *
 * A separate, still-to-be-implemented offline migration installs the complete
 * minimal EventV2/OXP schema and externally authenticated generation marker.
 * This module alone does NOT authorize a migration or production cutover.
 */
export * as OxpLedgerDatabase from "./ledger-database"

import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "#sqlite"
import { Effect, Layer, Scope, Semaphore } from "effect"
import { realpath } from "node:fs/promises"
import { Database } from "../database/database"
import { OxpLedger } from "./ledger"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerSchema } from "./ledger-schema"

const make = EffectDrizzleSqlite.makeWithDefaults()
const FORBIDDEN_NATIVE_TABLES = ["session", "session_message", "message", "part", "project", "workspace"] as const

/** Fail closed if a native Session table was migrated into the OXP ledger.
 * These identifiers are schema names, not caller-controlled strings. */
function proveNoNativeTables(db: Database.DatabaseShape) {
  return Effect.gen(function* () {
    const present = yield* db
      .all<{
        name: string
      }>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session','session_message','message','part','project','workspace')")
      .pipe(Effect.orDie)
    if (present.length > 0)
      throw new OxpLedgerGeneration.GenerationRejected("ledger contains native Session/project tables")
  })
}

export function existingLayer(expected: OxpLedgerGeneration.Expected) {
  return Layer.effect(
    Database.Service,
    Effect.gen(function* () {
      // Exclusive native/ledger identity proof and cross-process writer lease
      // must succeed BEFORE a SQL handle can be opened. A missing ledger fails
      // here, without constructing an empty replacement file.
      const owner = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => OxpLedger.acquireExclusiveOwner(expected.canonicalMainFilename),
          catch: (error) => error,
        }),
        (owned) => Effect.promise(() => owned.release()),
      )
      const canonical = yield* Effect.promise(() => realpath(expected.canonicalMainFilename))
      if (canonical !== expected.canonicalMainFilename) {
        throw new OxpLedgerGeneration.GenerationRejected("external migration source path is not canonical")
      }
      const scope = yield* Effect.scope
      const writerContext = yield* Layer.buildWithScope(
        sqliteLayer({
          filename: owner.filename,
          readwrite: true,
          create: false,
          disableWAL: true,
          checkpointOnClose: false,
          asyncWorker: true,
          permitLane: "activity-admission",
          acquireTimeoutMs: 3_000,
        }),
        scope,
      )
      const db = yield* make.pipe(Effect.provide(writerContext))
      const journal = yield* db.get<{ journal_mode: string }>("PRAGMA journal_mode").pipe(Effect.orDie)
      if (journal?.journal_mode?.toLowerCase() !== "wal") {
        throw new OxpLedgerGeneration.GenerationRejected("independent ledger is not in WAL mode")
      }
      yield* OxpLedgerGeneration.requireActive(db, expected)
      yield* proveNoNativeTables(db)
      yield* OxpLedgerSchema.requireCanonicalSchema(db)
      yield* db.run("PRAGMA foreign_keys = ON").pipe(Effect.orDie)
      yield* db.run("PRAGMA busy_timeout = 25").pipe(Effect.orDie)
      yield* db.run("PRAGMA wal_autocheckpoint = 0").pipe(Effect.orDie)

      // Read-only query lane never queues on the writer's single connection
      // permit. All multi-statement scans lease the reader for their lifetime,
      // so interleaved scans cannot corrupt a WAL snapshot.
      const readerContext = yield* Layer.buildWithScope(
        sqliteLayer({
          filename: owner.filename,
          readonly: true,
          readwrite: false,
          create: false,
          disableWAL: true,
          checkpointOnClose: false,
          asyncWorker: true,
          permitLane: "scan",
          acquireTimeoutMs: 3_000,
        }),
        scope,
      )
      const readDb = yield* make.pipe(Effect.provide(readerContext))
      yield* readDb.run("PRAGMA query_only = ON").pipe(Effect.orDie)
      yield* readDb.run("PRAGMA busy_timeout = 250").pipe(Effect.orDie)
      const scanGate = yield* Semaphore.make(1)
      const withScanDb = <A, E, R>(scan: (reader: Database.DatabaseShape) => Effect.Effect<A, E, R>) =>
        scanGate.withPermits(1)(scan(readDb))

      // The legacy OXP domain can share this writer handle. Its own admission
      // and optional begin gates already distinguish activityDb aliasing.
      // Do not claim a historyDb() writer: EventV2 normal publish executes on
      // its primary DB and the dormant outbox drainer is not activated.
      return Database.Service.of({
        db,
        readDb,
        scanDb: () => Effect.succeed(readDb),
        withScanDb,
        filename: owner.filename,
        activityDb: () => Effect.succeed(db),
        activityAdmissionDb: () => Effect.succeed(db),
      })
    }),
  )
}
