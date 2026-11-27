import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import { Database as CoreDatabase } from "../../src/database/database"
import type { DatabaseShape } from "../../src/database/database"
import { decompressPoolClose, decompressPoolStats } from "../../src/database/decompress-pool"
import { OCDBFrameError, compressText } from "../../src/database/json-codec"
import { rehydrateEvents } from "../../src/event"
import { EventValueTable } from "../../src/event/sql"

// The event read path only uses these flags through runtime getters. Keep the
// worker path and dedup ref resolution active for this focused event test.
process.env.OPENCODE_SEAL_DEDUP = "1"
process.env.OPENCODE_SEAL_WORKERS = "1"

const encoder = new TextEncoder()

// Magic + v3 + deflate + 1 MiB rawLen + deliberately wrong compressed CRC. The
// decoded length is jumbo, so the event read path must admit it to the worker
// pool rather than the small-frame synchronous fast path.
const CORRUPT_JUMBO_FRAME = new Uint8Array([
  0x4f, 0x43, 0x44, 0x42, 3, 3, 0x00, 0x00, 0x10, 0x00, 0xde, 0xad, 0xbe, 0xef, 1, 2, 3,
])

const EVENT_VALUE_DDL = `CREATE TABLE IF NOT EXISTS event_value (
  aggregate_id TEXT NOT NULL,
  value_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  raw_len INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  refs INTEGER NOT NULL DEFAULT 1,
  time_promoted INTEGER NOT NULL,
  PRIMARY KEY (aggregate_id, value_id),
  UNIQUE (aggregate_id, sha256)
)`

function runWithDb(body: (db: DatabaseShape) => Effect.Effect<void, unknown, unknown>) {
  const provided = Effect.gen(function* () {
    const { db } = yield* CoreDatabase.Service
    yield* body(db)
  }).pipe(Effect.provide(CoreDatabase.layerFromPath(":memory:"))) as Effect.Effect<void, unknown, never>
  return Effect.runPromise(provided)
}

describe("decompression event-path admission", () => {
  test("a corrupt jumbo $cdbRef fails closed with OCDBFrameError and leaves the pool enabled", async () => {
    await decompressPoolClose()
    const before = decompressPoolStats()
    const healthyRaw = JSON.stringify({ kind: "test", index: 1, text: "x".repeat(100 * 1024) })
    const healthyStored = compressText(healthyRaw)
    const healthyBytes = typeof healthyStored === "string" ? encoder.encode(healthyStored) : healthyStored

    await runWithDb((db) =>
      Effect.gen(function* () {
        yield* db.run(EVENT_VALUE_DDL).pipe(Effect.orDie)
        const aggregateID = "agg_decompress_event"
        const corruptID = `${aggregateID}:corrupt`
        const healthyID = `${aggregateID}:healthy`
        yield* db
          .insert(EventValueTable)
          .values([
            {
              aggregate_id: aggregateID,
              value_id: corruptID,
              sha256: "00".repeat(32),
              raw_len: 1024 * 1024,
              bytes: CORRUPT_JUMBO_FRAME,
              refs: 1,
              time_promoted: Date.now(),
            },
            {
              aggregate_id: aggregateID,
              value_id: healthyID,
              sha256: createHash("sha256").update(healthyRaw).digest("hex"),
              raw_len: encoder.encode(healthyRaw).byteLength,
              bytes: healthyBytes,
              refs: 1,
              time_promoted: Date.now(),
            },
          ])
          .run()
          .pipe(Effect.orDie)

        const error = yield* rehydrateEvents(db, aggregateID, [{ data: { $cdbRef: corruptID } }]).pipe(
          Effect.match({ onFailure: (failure) => failure, onSuccess: () => undefined }),
          Effect.catchDefect((defect) => Effect.succeed(defect)),
        )
        // The worker reconstructs the same codec error class as the sync path;
        // it is not an opaque worker-exit Error and the pool remains usable.
        expect(error).toBeInstanceOf(OCDBFrameError)

        const healthy = yield* rehydrateEvents(db, aggregateID, [{ data: { $cdbRef: healthyID } }])
        expect(healthy[0].data).toEqual(JSON.parse(healthyRaw))
      }),
    )

    const after = decompressPoolStats()
    expect(after.poolDisabled).toBe(0)
    expect(after.workerDataErrors - before.workerDataErrors).toBe(1)
    expect(after.parsedJobs - before.parsedJobs).toBe(1)
    await decompressPoolClose()
  })
})
