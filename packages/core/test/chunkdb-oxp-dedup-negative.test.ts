import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "../src/database/sqlite.bun"
import { DatabaseMigration } from "../src/database/migration"
import { ensureChunkDB } from "../src/database/chunkdb"
import { runPassV2 } from "../src/database/chunk-sealer"

/**
 * Same-batch dedup gap (prior bench: identical envelopes got distinct
 * event_value rows with refs=1, batch split by 128).
 *
 * Determination: the bench's identical *payloads* travel inside distinct
 * canonical envelopes (distinct invocationID/seq/startedAt), so raw event.data
 * bytes differ by design and MUST stay distinct rows — execution facts are
 * preserved. Those envelopes are not byte-identical.
 *
 * This test proves the complementary, actually-dedupable case: byte-identical
 * raw event.data (same aggregate, same bytes) sealed in a SINGLE batch
 * collapses to ONE event_value row with refs=2 via the batchSeen path
 * (chunk-sealer.ts), while distinct raw bytes — including envelopes that
 * differ only by invocationID — remain separate rows.
 *
 * Gate reminder: runPassV2 only externalizes aggregates whose batch bytes
 * exceed CHUNKDB_EXTERNALIZE_MIN_AGGREGATE_BYTES (64 KiB); payloads below
 * THRESHOLD (4096) stay inline. So all fixture payloads are >4 KiB and the
 * aggregate total exceeds 64 KiB.
 */

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()

const previous = {
  enabled: process.env.OPENCODE_SEAL_ENABLED,
  dedup: process.env.OPENCODE_SEAL_DEDUP,
  workers: process.env.OPENCODE_SEAL_WORKERS,
}

beforeEach(() => {
  process.env.OPENCODE_SEAL_ENABLED = "1"
  process.env.OPENCODE_SEAL_DEDUP = "1"
  process.env.OPENCODE_SEAL_WORKERS = "0"
})

afterEach(() => {
  if (previous.enabled === undefined) delete process.env.OPENCODE_SEAL_ENABLED
  else process.env.OPENCODE_SEAL_ENABLED = previous.enabled
  if (previous.dedup === undefined) delete process.env.OPENCODE_SEAL_DEDUP
  else process.env.OPENCODE_SEAL_DEDUP = previous.dedup
  if (previous.workers === undefined) delete process.env.OPENCODE_SEAL_WORKERS
  else process.env.OPENCODE_SEAL_WORKERS = previous.workers
})

describe("ChunkDB same-batch dedup (OXP history gap)", () => {
  test("byte-identical payload dedups within ONE aggregate in a SINGLE sealed batch (refs=2); distinct invocationIDs stay separate rows", async () => {
    const agg = "oxpa_dedup_gap"
    const identical = JSON.stringify({ request: { blob: "x".repeat(9000) }, turnKind: "attributed" })
    const distinctA = JSON.stringify({ invocationID: "oxpi_distinct_a", request: { blob: "x".repeat(9000) } })
    const distinctB = JSON.stringify({ invocationID: "oxpi_distinct_b", request: { blob: "x".repeat(9000) } })
    // Padding rows push the aggregate over the 64 KiB externalize gate.
    const paddings = Array.from({ length: 6 }, (_, i) =>
      JSON.stringify({ pad: `pad-${i} ` + "p".repeat(9000) }),
    )

    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* makeDatabase
        yield* DatabaseMigration.apply(db)
        yield* ensureChunkDB(db)

        yield* db.run(
          sql`INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES (${agg}, 100, NULL)`,
        )
        const rows = [
          { id: "evt_dup_1", seq: 1, data: identical },
          { id: "evt_dup_2", seq: 2, data: identical },
          { id: "evt_distinct_a", seq: 3, data: distinctA },
          { id: "evt_distinct_b", seq: 4, data: distinctB },
          ...paddings.map((data, i) => ({ id: `evt_pad_${i}`, seq: 10 + i, data })),
        ]
        for (const row of rows) {
          yield* db.run(
            sql`INSERT INTO event (id, aggregate_id, seq, type, data) VALUES (${row.id}, ${agg}, ${row.seq}, 'oxpHistory.invocation.admitted.1', ${row.data})`,
          )
        }

        // Single sealed batch: all candidates processed together.
        const result = yield* runPassV2(db, { batchSize: 128, maxRowsPerPass: 128 })
        expect(result.processed).toBe(rows.length)
        expect(result.promoted).toBeGreaterThanOrEqual(1)
        expect(result.repeated).toBe(1)

        const values = yield* db.all<{ value_id: string; sha256: string; refs: number; raw_len: number }>(
          sql`SELECT value_id, sha256, refs, raw_len FROM event_value WHERE aggregate_id = ${agg} ORDER BY value_id`,
        )
        const identicalRow = values.find((v) => v.refs === 2)
        expect(identicalRow).toBeDefined()
        const refsTwo = values.filter((v) => v.refs === 2)
        expect(refsTwo).toHaveLength(1)

        const refsOne = values.filter((v) => v.refs === 1)
        // distinctA, distinctB, and 6 paddings each own their own value row.
        expect(refsOne).toHaveLength(8)

        // Both identical events point at the same $cdbRef value_id.
        const events = yield* db.all<{ id: string; data: string }>(
          sql`SELECT id, data FROM event WHERE aggregate_id = ${agg} AND id IN ('evt_dup_1', 'evt_dup_2') ORDER BY id`,
        )
        expect(events).toHaveLength(2)
        const refOf = (data: string) => (JSON.parse(data) as { $cdbRef: string }).$cdbRef
        expect(refOf(events[0]!.data)).toBe(refOf(events[1]!.data))
        expect(refOf(events[0]!.data)).toBe(identicalRow!.value_id)

        // Distinct invocationIDs remain separate rows (execution facts preserved).
        const distinctEvents = yield* db.all<{ id: string; data: string }>(
          sql`SELECT id, data FROM event WHERE aggregate_id = ${agg} AND id IN ('evt_distinct_a', 'evt_distinct_b') ORDER BY id`,
        )
        expect(refOf(distinctEvents[0]!.data)).not.toBe(refOf(distinctEvents[1]!.data))
        expect(refOf(distinctEvents[0]!.data)).not.toBe(identicalRow!.value_id)
        expect(refOf(distinctEvents[1]!.data)).not.toBe(identicalRow!.value_id)
      }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))),
    )
  })
})
