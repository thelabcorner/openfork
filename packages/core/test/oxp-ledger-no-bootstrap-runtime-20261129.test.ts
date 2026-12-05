import { describe, expect, test } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDatabase } from "@opencode-ai/core/oxp-activity/ledger-database"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"

describe("OXP no-bootstrap SQLite owner (not activated)", () => {
  test("uses an already-migrated, externally pinned WAL with no native schema, sealer or initialization", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-minimal-oxp-owner-"))
    const main = join(dir, "native.db")
    const ledger = OxpLedger.filename(main)
    const source = new Native(main, { create: true })
    source.exec("PRAGMA journal_mode=WAL; CREATE TABLE session (id TEXT NOT NULL)")
    source.close()
    const canonical = await realpath(main)
    const digest = "ed".repeat(32)
    const target = new Native(ledger, { create: true })
    target.exec("PRAGMA journal_mode=WAL")
    const snapshot = OxpLedgerSchema.reviewedSnapshot()
    for (const statement of snapshot.statements) target.exec(statement.sql)
    for (const statement of OxpLedgerDispatch.REVIEWED_DDL) target.exec(statement.sql)
    target.exec("INSERT INTO event_payload_contract (id,enabled,contract_version) VALUES (1,0,3)")
    target.exec(OxpLedgerGeneration.MIGRATION_DDL)
    target
      .query(
        "INSERT INTO oxp_ledger_generation (id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES (1,1,3,?,?,'active',1000,2000)",
      )
      .run(OxpLedgerGeneration.sourceDigest(canonical), digest)
    target.close()
    const expected = { canonicalMainFilename: canonical, manifestDigest: digest, generation: 3 }
    const run = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* Database.Service
          expect(service.filename).toBe(yield* Effect.promise(() => realpath(ledger)))
          expect(
            yield* service.readDb.get<{ contract_version: number }>(
              "SELECT contract_version FROM event_payload_contract WHERE id=1",
            ),
          ).toEqual({ contract_version: 3 })
          expect(yield* service.withScanDb!((db) => db.get("SELECT COUNT(*) AS count FROM oxp_invocation"))).toEqual({
            count: 0,
          })
          const tables = yield* service.db.all<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
           expect(tables.map((row) => row.name)).toEqual([
             ...snapshot.tables, "oxp_ledger_generation",
             OxpLedgerDispatch.TABLE, OxpLedgerDispatch.RETIRED_TABLE,
           ].sort())
          return true
        }).pipe(Effect.provide(OxpLedgerDatabase.existingLayer(expected))),
      )
    try {
      await run()
      await run() // separate service generation, same durable WAL
      const current = new Native(ledger, { readonly: true })
      const tableCount = current
        .query<
          { count: number },
          []
        >("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .get()
       expect(tableCount?.count).toBe(22)
      current.close()

      // A hostile different caller/mismatched expected epoch or digest must
      // not turn into a fresh empty ledger or a fallback to native Session DB.
      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            yield* Database.Service
          }).pipe(Effect.provide(OxpLedgerDatabase.existingLayer({ ...expected, generation: 4 }))),
        ),
      ).rejects.toThrow("stale writer generation")
      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            yield* Database.Service
          }).pipe(Effect.provide(OxpLedgerDatabase.existingLayer({ ...expected, manifestDigest: "ab".repeat(32) }))),
        ),
      ).rejects.toThrow("migration manifest mismatch")
      const stale = new Native(ledger, { readonly: true })
      expect(
        stale.query<{ generation: number }, []>("SELECT generation FROM oxp_ledger_generation").get()?.generation,
      ).toBe(3)
      stale.close()

      // Altering even one canonical trigger must revoke runtime admission,
      // despite the signed-looking generation row being unchanged.
      const altered = new Native(ledger, { create: false })
      const removed = snapshot.statements.find((row) => row.kind === "trigger")!
      altered.exec(`DROP TRIGGER "${removed.name}"`)
      altered.close()
      await expect(run()).rejects.toThrow("physical schema")
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 30_000)

  test("missing target and native-table intrusion fail closed without creating a replacement ledger", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-minimal-oxp-deny-"))
    const main = join(dir, "native.db")
    const source = new Native(main, { create: true })
    source.exec("PRAGMA journal_mode=WAL")
    source.close()
    const canonical = await realpath(main)
    const expected = { canonicalMainFilename: canonical, manifestDigest: "ab".repeat(32), generation: 1 }
    const open = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* Database.Service
        }).pipe(Effect.provide(OxpLedgerDatabase.existingLayer(expected))),
      )
    try {
      await expect(open()).rejects.toThrow()
      const target = new Native(OxpLedger.filename(main), { create: true })
      target.exec("PRAGMA journal_mode=WAL")
      target.exec(OxpLedgerGeneration.MIGRATION_DDL)
      target
        .query(
          "INSERT INTO oxp_ledger_generation (id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES (1,1,1,?,?,'active',1000,2000)",
        )
        .run(OxpLedgerGeneration.sourceDigest(canonical), expected.manifestDigest)
      target.exec("CREATE TABLE session (id TEXT PRIMARY KEY)")
      target.close()
      await expect(open()).rejects.toThrow("native Session/project tables")
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 30_000)
})
