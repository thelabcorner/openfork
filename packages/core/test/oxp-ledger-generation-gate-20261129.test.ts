import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Effect, Exit } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"

describe("OXP ledger pinned generation admission", () => {
  test("missing, prepared, retired, mismatched source/manifest/epoch all fail closed; active requires external pin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-ledger-generation-"))
    const main = join(dir, "native.db")
    const digest = "cd".repeat(32)
    const expected = { canonicalMainFilename: main, manifestDigest: digest, generation: 7 }
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          const rejected = (reason: string, input = expected) =>
            Effect.gen(function* () {
              const result = yield* Effect.exit(OxpLedgerGeneration.requireActive(db, input))
              expect(Exit.isFailure(result)).toBe(true)
              if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain(reason)
            })
          yield* rejected("generation schema absent")
          yield* db.run(OxpLedgerGeneration.MIGRATION_DDL).pipe(Effect.orDie)
          yield* rejected("generation row absent")
          yield* db
            .run(
              `INSERT INTO oxp_ledger_generation (id, format_version, generation, source_path_digest, manifest_digest, state, created_at)
             VALUES (1, 1, 7, '${OxpLedgerGeneration.sourceDigest(main)}', '${digest}', 'prepared', 1000)`,
            )
            .pipe(Effect.orDie)
          yield* rejected("ledger not active")
          yield* db
            .run("UPDATE oxp_ledger_generation SET state = 'active', activated_at = 2000 WHERE id = 1")
            .pipe(Effect.orDie)

          expect(yield* OxpLedgerGeneration.requireActive(db, expected)).toEqual({
            generation: 7,
            manifestDigest: digest,
          })
          yield* rejected("stale writer generation", { ...expected, generation: 8 })
          yield* rejected("migration manifest mismatch", { ...expected, manifestDigest: "ef".repeat(32) })
          yield* rejected("different canonical source database", {
            ...expected,
            canonicalMainFilename: join(dir, "different-native.db"),
          })
          yield* rejected("invalid pinned migration identity", { ...expected, manifestDigest: "not-a-digest" })
          yield* db
            .run("UPDATE oxp_ledger_generation SET state = 'retired', retired_at = 3000 WHERE id = 1")
            .pipe(Effect.orDie)
          yield* rejected("ledger not active")
          const row = yield* db.get<{ generation: number; state: string }>(
            "SELECT generation, state FROM oxp_ledger_generation WHERE id = 1",
          )
          expect(row).toEqual({ generation: 7, state: "retired" })
        }).pipe(Effect.provide(OxpLedger.isolatedLayer(main))),
      )
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 30_000)
})
