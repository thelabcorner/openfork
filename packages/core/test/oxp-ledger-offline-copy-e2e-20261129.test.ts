import { describe, expect, test } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer } from "effect"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "../src/database/sqlite.bun-worker"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { sealJson } from "@opencode-ai/core/database/json-codec"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerDatabase } from "@opencode-ai/core/oxp-activity/ledger-database"
import { OxpLedgerOfflineCopy } from "@opencode-ai/core/oxp-activity/ledger-offline-copy"

const domain = (dbLayer: Layer.Layer<Database.Service, unknown>) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      EventV2.node,
      OxpActivity.node,
      OxpActivityInspection.node,
      OxpHistoryProjector.node,
    ]),
    [[Database.node, dbLayer]],
  )

describe("prepared OXP history offline copy: exact provenance, no live cutover", () => {
  test("copies exact historical identities, phases, large chunks and source-only values under exclusive dual WAL locks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-offline-copy-"))
    const main = join(dir, "native.db")
    const ledger = OxpLedger.filename(main)
    let attributed!: { activityID: string; invocationID: string }
    let unattributed!: { activityID: string; invocationID: string }
    let legacyRandomIDs: string[] = []
    const huge = "history-data-🧠".repeat(28000)
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const a = yield* activity.begin({
            correlation: { scheme: "mcp-session-id", digest: "offline-copy-parent", scope: "unknown" },
            hostRunID: "legacy-process",
            plane: "augmentation",
            tool: "read",
            detail: { args: { action: "read", rootID: "approved" } },
          })
          attributed = a
          yield* OxpHistoryRecorder.admit(events, {
            ...a,
            hostRunID: "legacy-process",
            plane: "augmentation",
            tool: "read",
            request: { exact: "attributed-original", huge },
            turnKind: "attributed",
          })
          yield* OxpHistoryRecorder.settle(events, {
            ...a,
            status: "success",
            outcome: { exact: "attributed-outcome" },
          })
          expect(
            yield* activity.settle({
              invocationID: a.invocationID,
              status: "success",
              detail: { output: "verified" },
            }),
          ).toBe(true)
          const b = yield* activity.beginUnattributed({
            hostRunID: "legacy-process",
            plane: "augmentation",
            tool: "find",
          })
          unattributed = b
          yield* OxpHistoryRecorder.admit(events, {
            ...b,
            hostRunID: "legacy-process",
            plane: "augmentation",
            tool: "find",
            request: { exact: "unattributed-original" },
            turnKind: "unattributed",
          })
          yield* OxpHistoryRecorder.settle(events, {
            ...b,
            status: "success",
            outcome: { exact: "unattributed-outcome" },
          })
          expect(yield* activity.settle({ invocationID: b.invocationID, status: "success" })).toBe(true)
        }).pipe(Effect.provide(domain(Database.layerFromPath(main))), Effect.timeout("20 seconds")),
      )
      const source = new Native(main, { create: false })
      const meta = source
        .query<
          { payload_id: string; chunk_count: number; refs: number },
          []
        >("SELECT payload_id,chunk_count,refs FROM event_payload_meta LIMIT 1")
        .get()
      expect(meta).toBeDefined()
      expect(meta!.chunk_count).toBeGreaterThan(0)
      expect(meta!.refs).toBe(1)
      source.query("INSERT INTO event_sequence(aggregate_id,seq,owner_id) VALUES ('ses_native_foreign',1,NULL)").run()
      source
        .query(
          "INSERT INTO event(id,aggregate_id,seq,type,data) VALUES ('ev_native_foreign','ses_native_foreign',1,'session.created.1',?)",
        )
        .run(JSON.stringify({ $eventPayload: { id: meta!.payload_id, count: meta!.chunk_count } }))
      source.query("UPDATE event_payload_meta SET refs=2 WHERE payload_id=?").run(meta!.payload_id)
      // Historical OXP producers used random EventV2 phase IDs before the
      // deterministic phase ID migration. Preserve the ORIGINAL random IDs,
      // including the admitted event's externally staged jumbo request, not
      // an invented replacement that would orphan its existing phase pointer.
      const historical = source
        .query<{ id: string }, [string]>("SELECT id FROM event WHERE aggregate_id=? ORDER BY seq")
        .all(attributed.activityID)
      expect(historical).toHaveLength(2)
      legacyRandomIDs = historical.map(() => EventV2.ID.create())
      for (let index = 0; index < historical.length; index++) {
        source.query("UPDATE event SET id=? WHERE id=?").run(legacyRandomIDs[index]!, historical[index]!.id)
      }
      // The legacy global source also contains real EventV2 rows stored as
      // compressed BLOBs. A json_valid(data) SQL gate incorrectly rejects
      // those healthy rows before the representation-aware proof can run.
      const oldSettled = source
        .query<
          { id: string; data: string },
          [string]
        >("SELECT id,data FROM event WHERE aggregate_id=? AND type LIKE 'oxpHistory.invocation.settled%'")
        .get(unattributed.activityID)!
      const bloated = JSON.parse(oldSettled.data)
      bloated.outcome = { fullOriginalResult: "compressed-history-".repeat(12_000) }
      const blob = sealJson(JSON.stringify(bloated))
      expect(blob).toBeInstanceOf(Uint8Array)
      source.query("UPDATE event SET data=? WHERE id=?").run(blob, oldSettled.id)
      source.close()

      const init = new Native(ledger, { create: true })
      init.exec("PRAGMA journal_mode=WAL")
      init.close()
      const canonical = await realpath(main)
      const expected = { canonicalMainFilename: canonical, generation: 17, manifestDigest: "ad".repeat(32) }
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* EffectDrizzleSqlite.makeWithDefaults()
          return yield* OxpLedgerSchema.prepareOffline(db, { ...expected, createdAt: 1000 })
        }).pipe(
          Effect.provide(
            sqliteLayer({
              filename: ledger,
              create: false,
              readwrite: true,
              disableWAL: true,
              checkpointOnClose: false,
              permitLane: "maintenance",
            }),
          ),
        ),
      )

      const receipt = await OxpLedgerOfflineCopy.copyPrepared(expected)
      expect(receipt).toMatchObject({
        status: "copied-prepared",
        receiptVersion: 2,
        cutoverAuthorized: false,
        generation: 17,
        referencedPayloads: 1,
      })
      expect(receipt.totalRows).toBeGreaterThan(10)
      expect(receipt.receiptDigest).toMatch(/^[0-9a-f]{64}$/)
      expect(receipt.historicalPhaseProof).toMatchObject({
        admitted: 2,
        settled: 2,
        historicalRandomPhases: 2,
      })
      // A second, independent offline inspection must recognize that the
      // native DB's globally shared payload has two references while the
      // prepared OXP-only ledger correctly retains exactly one. Neither
      // source nor target is activated or rewritten by the revalidation.
      expect(await OxpLedgerOfflineCopy.verifyPrepared(expected, receipt)).toMatchObject({
        status: "verified-prepared",
        cutoverAuthorized: false,
        receiptDigest: receipt.receiptDigest,
      })

      const copied = new Native(ledger, { readonly: true })
      expect(copied.query<{ count: number }, []>("SELECT count(*) AS count FROM event").get()?.count).toBe(4)
      expect(
        copied
          .query<{ id: string }, [string]>("SELECT id FROM event WHERE aggregate_id=? ORDER BY seq")
          .all(attributed.activityID)
          .map((item) => item.id),
      ).toEqual(legacyRandomIDs)
      expect(
        copied.query<{ data: string | Uint8Array }, [string]>("SELECT data FROM event WHERE id=?").get(oldSettled.id)
          ?.data,
      ).toBeInstanceOf(Uint8Array)
      expect(
        copied
          .query<{ count: number }, []>("SELECT count(*) AS count FROM event WHERE aggregate_id='ses_native_foreign'")
          .get()?.count,
      ).toBe(0)
      expect(copied.query<{ count: number }, []>("SELECT count(*) AS count FROM oxp_invocation").get()?.count).toBe(2)
      expect(copied.query<{ refs: number }, []>("SELECT refs FROM event_payload_meta LIMIT 1").get()?.refs).toBe(1)
      expect(
        copied.query<{ count: number }, []>("SELECT count(*) AS count FROM event_payload_chunk").get()?.count,
      ).toBe(meta!.chunk_count)
      expect(
        copied.query<{ state: string }, []>("SELECT state FROM oxp_ledger_generation WHERE id=1").get()?.state,
      ).toBe("prepared")
      expect(copied.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check).toBe("ok")
      copied.close()

      // Hostile history-ref drift AFTER the copy must be detected, even when
      // every phase row and its external chunk content remains intact.
      const corrupt = new Native(ledger, { create: false })
      corrupt.exec("UPDATE event_payload_meta SET refs=2")
      corrupt.close()
      await expect(OxpLedgerOfflineCopy.verifyPrepared(expected, receipt)).rejects.toThrow(
        "prepared OXP payload reference count changed",
      )
      const restore = new Native(ledger, { create: false })
      restore.exec("UPDATE event_payload_meta SET refs=1")
      restore.close()
      expect((await OxpLedgerOfflineCopy.verifyPrepared(expected, receipt)).cutoverAuthorized).toBe(false)

      // Any rerun would manufacture a duplicate history. Refuse, and preserve
      // the first prepared snapshot until the offline coordinator reconciles
      // its stored exact digest.
      await expect(OxpLedgerOfflineCopy.copyPrepared(expected)).rejects.toThrow("target already contains data")

      // Test-only simulated independently verified cutover. This is NOT
      // implemented in the production migration API.
      const activate = new Native(ledger, { create: false })
      activate.exec("UPDATE oxp_ledger_generation SET state='active', activated_at=2000 WHERE id=1")
      activate.close()
      await Effect.runPromise(
        Effect.gen(function* () {
          const inspection = yield* OxpActivityInspection.Service
          const { db } = yield* Database.Service
          expect((yield* inspection.invocationDetail(attributed.invocationID as never))?.request).toEqual({
            args: { action: "read", rootID: "approved" },
          })
          expect((yield* inspection.invocationDetail(unattributed.invocationID as never))?.request).toBeUndefined()
          expect((yield* db.get<{ count: number }>("SELECT count(*) AS count FROM event"))?.count).toBe(4)
          expect((yield* db.get<{ count: number }>("SELECT count(*) AS count FROM event_payload_chunk"))?.count).toBe(
            meta!.chunk_count,
          )
        }).pipe(Effect.provide(domain(OxpLedgerDatabase.existingLayer(expected))), Effect.timeout("18 seconds")),
      )

      const unchanged = new Native(main, { readonly: true })
      expect(
        unchanged
          .query<{ count: number }, []>("SELECT count(*) AS count FROM event WHERE aggregate_id='ses_native_foreign'")
          .get()?.count,
      ).toBe(1)
      expect(
        unchanged
          .query<{ refs: number }, [string]>("SELECT refs FROM event_payload_meta WHERE payload_id=?")
          .get(meta!.payload_id)?.refs,
      ).toBe(2)
      unchanged.close()
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 50_000)
})
