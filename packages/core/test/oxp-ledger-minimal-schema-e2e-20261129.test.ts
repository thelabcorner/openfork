import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "../src/database/sqlite.bun-worker"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDatabase } from "@opencode-ai/core/oxp-activity/ledger-database"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"

describe("canonical minimal OXP ledger migration in disposable WAL only", () => {
  test("80 canonical statements plus private dispatch/retirement fences produce only EventV2/OXP tables under native WAL lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-minimal-schema-"))
    const mainPath = join(dir, "native.db")
    const ledgerPath = OxpLedger.filename(mainPath)
    const main = new NativeSQLite(mainPath, { create: true })
    main.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_writer_probe(v INTEGER)")
    const target = new NativeSQLite(ledgerPath, { create: true })
    target.exec("PRAGMA journal_mode=WAL")
    target.close()
    const mainCanonical = await realpath(mainPath)
    const manifestDigest = "ab".repeat(32)
    const expected = { canonicalMainFilename: mainCanonical, manifestDigest, generation: 19 }
    const migrationLayer = sqliteLayer({
      filename: ledgerPath,
      create: false,
      readwrite: true,
      disableWAL: true,
      checkpointOnClose: false,
      permitLane: "maintenance",
    })
    let held = false
    try {
      const migration = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* EffectDrizzleSqlite.makeWithDefaults()
          const result = yield* OxpLedgerSchema.prepareOffline(db, { ...expected, createdAt: 1000 })
          const tables = yield* db.all<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
           expect(tables).toHaveLength(OxpLedgerSchema.reviewedSnapshot().tables.length + 3)
           expect(tables.some((x) => x.name === "oxp_ledger_retired_invocation")).toBe(true)
          expect(tables.some((x) => x.name === "session" || x.name === "project")).toBe(false)
          const contract = yield* db.get<{ enabled: number; contract_version: number }>(
            "SELECT enabled, contract_version FROM event_payload_contract WHERE id = 1",
          )
          expect(contract).toEqual({ enabled: 0, contract_version: 3 })
          const invalid = yield* Effect.exit(OxpLedgerSchema.prepareOffline(db, { ...expected, createdAt: 1000 }))
          expect(invalid._tag).toBe("Failure")
          const fks = yield* db.all<{ table: string; rowid: number; parent: number; fkid: number }>(
            "PRAGMA foreign_key_check",
          )
          expect(fks).toEqual([])
          return result
        }).pipe(Effect.provide(migrationLayer)),
      )
      expect(migration).toMatchObject({ state: "prepared", tables: 19 })
      expect(OxpLedgerSchema.reviewedSnapshot().statements.length).toBe(80)

      // No offline migration coordinator has confirmed data provenance yet.
      // An ordinary runtime is NEVER permitted to activate prepared state.
      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            yield* Database.Service
          }).pipe(Effect.provide(OxpLedgerDatabase.existingLayer(expected))),
        ),
      ).rejects.toThrow("ledger not active")

      // Test fixture ONLY: source history is empty, and offline verification is
      // represented by a direct local transition. Production never does this.
      const offline = new NativeSQLite(ledgerPath, { create: false })
      offline.exec("UPDATE oxp_ledger_generation SET state = 'active', activated_at = 2000 WHERE id = 1")
      offline.close()

      main.exec("BEGIN IMMEDIATE")
      held = true
      main.exec("INSERT INTO native_writer_probe(v) VALUES (9)")
      const layer = () =>
        AppNodeBuilder.build(
          LayerNode.group([
            Database.node,
            EventV2.node,
            OxpActivity.node,
            OxpActivityInspection.node,
            OxpHistoryProjector.node,
          ]),
          [[Database.node, OxpLedgerDatabase.existingLayer(expected)]],
        )
      const receipt = await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const inspection = yield* OxpActivityInspection.Service
          const { db } = yield* Database.Service
          const first = yield* activity.beginWithHistory(
            {
              correlation: { scheme: "mcp-session-id", digest: "minimal-schema-proof", scope: "unknown" },
              hostRunID: "minimal-schema-test",
              plane: "augmentation",
              tool: "read",
              detail: { args: { path: "approved/reference" } },
            },
            (committing) => OxpHistoryRecorder.admitDeferred(events, {
              ...committing,
              hostRunID: "minimal-schema-test",
              plane: "augmentation",
              tool: "read",
              request: { test: "admitted-original-data" },
              turnKind: "attributed",
            }),
          )
          yield* OxpHistoryRecorder.settle(events, {
            ...first,
            status: "success",
            outcome: { test: "settled-original-data" },
          })
          expect(yield* activity.settle({ invocationID: first.invocationID, status: "success" })).toBe(true)
          expect((yield* inspection.invocationDetail(first.invocationID))?.request).toEqual({
            args: { path: "approved/reference" },
          })
          const eventsCount = yield* db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM event WHERE aggregate_id = '" + first.activityID + "'",
          )
          expect(eventsCount?.count).toBe(2)

          // The minimal runtime owns only one OXP WAL writer, yet its own
          // operation-level admission must remain fair under overlapping work.
          // Native Session WAL stays locked for this ENTIRE test. All calls use
          // the actual Core event and activity domain, not a mocked queue.
          for (const concurrency of [1, 3, 6, 12]) {
            const admitted = yield* Effect.forEach(
              Array.from({ length: concurrency }, (_, i) => i),
              (index) =>
                Effect.gen(function* () {
                  const token = `minimal-${concurrency}-${index}`
                  const span = yield* activity.beginWithHistory(
                    {
                      correlation: { scheme: "mcp-session-id", digest: "minimal-schema-proof", scope: "unknown" },
                      hostRunID: "minimal-schema-test",
                      plane: "augmentation",
                      tool: "read",
                    },
                    (committing) => OxpHistoryRecorder.admitDeferred(events, {
                      ...committing,
                      hostRunID: "minimal-schema-test",
                      plane: "augmentation",
                      tool: "read",
                      request: { token },
                      turnKind: "attributed",
                    }),
                  )
                  yield* OxpHistoryRecorder.settle(events, {
                    ...span,
                    status: "success",
                    outcome: { token },
                  })
                  expect(yield* activity.settle({ invocationID: span.invocationID, status: "success" })).toBe(true)
                  return span
                }),
              { concurrency },
            )
            expect(admitted).toHaveLength(concurrency)
            expect(new Set(admitted.map((x) => x.invocationID)).size).toBe(concurrency)
          }
          const allSpans = yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation")
          expect(allSpans?.count).toBe(23)
          const allHistory = yield* db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM event WHERE aggregate_id = '" + first.activityID + "'",
          )
          expect(allHistory?.count).toBe(46)
          return first
        }).pipe(Effect.provide(layer()), Effect.timeout("30 seconds")),
      )
      expect(receipt.invocationID).toBeString()

      // New runtime generation: original history and canonical pointers still
      // exist and can be explicitly deleted without ever touching native WAL.
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const inspection = yield* OxpActivityInspection.Service
          expect((yield* inspection.invocationDetail(receipt.invocationID))?.request).toEqual({
            args: { path: "approved/reference" },
          })
          expect(yield* activity.deleteHistory(receipt.activityID)).toBe(true)
          expect(yield* inspection.invocationDetail(receipt.invocationID)).toBeUndefined()
        }).pipe(Effect.provide(layer()), Effect.timeout("15 seconds")),
      )
      expect(main.inTransaction).toBe(true)
    } finally {
      if (held) {
        try {
          main.exec("ROLLBACK")
        } catch {}
      }
      main.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 45_000)
})
