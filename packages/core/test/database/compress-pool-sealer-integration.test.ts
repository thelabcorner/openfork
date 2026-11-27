import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "../../src/database/sqlite.bun"
import { DatabaseMigration } from "../../src/database/migration"
import { ensureChunkDB } from "../../src/database/chunkdb"
import { runPassV2 } from "../../src/database/chunk-sealer"
import { compressPoolClose, compressPoolStats } from "../../src/database/compress-pool"
import { decodeStored, THRESHOLD } from "../../src/database/json-codec"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()

const previous = {
  enabled: process.env.OPENCODE_SEAL_ENABLED,
  workers: process.env.OPENCODE_SEAL_WORKERS,
  dedup: process.env.OPENCODE_SEAL_DEDUP,
}

beforeEach(() => {
  process.env.OPENCODE_SEAL_ENABLED = "1"
  process.env.OPENCODE_SEAL_WORKERS = "1"
  delete process.env.OPENCODE_SEAL_DEDUP
})

afterEach(async () => {
  await compressPoolClose()
  if (previous.enabled === undefined) delete process.env.OPENCODE_SEAL_ENABLED
  else process.env.OPENCODE_SEAL_ENABLED = previous.enabled
  if (previous.workers === undefined) delete process.env.OPENCODE_SEAL_WORKERS
  else process.env.OPENCODE_SEAL_WORKERS = previous.workers
  if (previous.dedup === undefined) delete process.env.OPENCODE_SEAL_DEDUP
  else process.env.OPENCODE_SEAL_DEDUP = previous.dedup
})

function payload() {
  const json = JSON.stringify({
    kind: "compress-pool-sealer-integration",
    tool: "bash",
    output: Array.from({ length: 120 }, (_, index) => ({
      index,
      path: "packages/core/src/database/compress-pool.ts",
      text: "worker path sealer integration row " + index,
    })),
  })
  if (json.length < THRESHOLD) throw new Error("fixture must exceed the small-codec threshold")
  return json
}

describe("ChunkDB sealer worker call site", () => {
  test("runPassV2 uses the worker pool and round-trips a >4KiB event byte-exactly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chunk-seal-worker-"))
    const path = join(dir, "db.sqlite")
    const json = payload()
    const before = compressPoolStats()
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* makeDatabase
          yield* DatabaseMigration.apply(db)
          yield* ensureChunkDB(db)
          yield* db.run(sql`
            INSERT INTO project (id, worktree, sandboxes, time_created, time_updated)
            VALUES ('global', '/tmp', '[]', 1, 1)
          `)
          yield* db.run(sql`
            INSERT INTO session (
              id, project_id, slug, directory, title, version, time_created, time_updated
            ) VALUES ('ses_worker_seal', 'global', 'worker-seal', '/tmp', 'worker-seal', 'test', 1, 1)
          `)
          yield* db.run(sql`
            INSERT INTO event_sequence (aggregate_id, seq, owner_id)
            VALUES ('ses_worker_seal', 1, NULL)
          `)
          yield* db.run(sql`
            INSERT INTO event (id, aggregate_id, seq, type, data)
            VALUES ('evt_worker_seal', 'ses_worker_seal', 0, 'test.worker', ${json})
          `)

          const result = yield* runPassV2(db, { batchSize: 32, maxRowsPerPass: 32 })
          expect(result.processed).toBe(1)
          expect(result.promoted).toBe(1)
          expect(result.repeated).toBe(0)

          const stored = yield* db.get<{ data: string | Uint8Array; storage: string }>(sql`
            SELECT data, typeof(data) AS storage FROM event WHERE id = 'evt_worker_seal'
          `)
          expect(stored?.storage).toBe("blob")
          expect(stored?.data).toBeInstanceOf(Uint8Array)
          expect(decodeStored(stored!.data)).toBe(json)
        }).pipe(Effect.provide(sqliteLayer({ filename: path }))),
      )
      const after = compressPoolStats()
      expect(after.completed - before.completed).toBeGreaterThanOrEqual(1)
      expect(after.inlineFallbacks - before.inlineFallbacks).toBe(0)
      expect(after.admissionRejections - before.admissionRejections).toBe(0)
      expect(after.workerCrashes - before.workerCrashes).toBe(0)
      expect(after.workerPoolDisabled).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
