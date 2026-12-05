import { describe, expect, test } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDatabase } from "@opencode-ai/core/oxp-activity/ledger-database"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpLedgerAdmissionReconcile } from "@opencode-ai/core/oxp-activity/ledger-admission-reconcile"

const liveLayer = (expected: OxpLedgerGeneration.Expected) =>
  AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]), [
    [Database.node, OxpLedgerDatabase.existingLayer(expected)],
  ])

describe("P4 reserved OXP admission on active minimal isolated WAL", () => {
  test("same caller ID admitted once under 1/3/6/12 contenders, native WAL lock and service restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-ack-fence-"))
    const nativePath = join(dir, "native.db")
    const source = new Native(nativePath, { create: true })
    source.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_probe (x INTEGER)")
    const canonical = await realpath(nativePath)
    const targetPath = OxpLedger.filename(nativePath)
    const target = new Native(targetPath, { create: true })
    target.exec("PRAGMA journal_mode=WAL")
    const snapshot = OxpLedgerSchema.reviewedSnapshot()
    for (const statement of snapshot.statements) target.exec(statement.sql)
    for (const statement of OxpLedgerDispatch.REVIEWED_DDL) target.exec(statement.sql)
    target.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES (1,0,3)")
    target.exec(OxpLedgerGeneration.MIGRATION_DDL)
    const manifestDigest = "dc".repeat(32)
    target
      .query(
        "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES (1,1,3,?,?,'active',1000,2000)",
      )
      .run(OxpLedgerGeneration.sourceDigest(canonical), manifestDigest)
    target.close()
    const expected = { canonicalMainFilename: canonical, manifestDigest, generation: 3 }
    let nativeLocked = false
    try {
      source.exec("BEGIN IMMEDIATE; INSERT INTO native_probe(x) VALUES (42)")
      nativeLocked = true
      const cases = [1, 3, 6, 12]
      const inputs = cases.map((concurrency) => ({
        invocationID: OxpActivitySchema.nextInvocationID(),
        startedAt: Date.now(),
        correlation: { scheme: "mcp-session-id", digest: "ack-fence-" + concurrency, scope: "unknown" as const },
        hostRunID: "reserved-ack-host",
        plane: "augmentation" as const,
        tool: "read",
        action: "read",
      }))
      const received = await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const { db } = yield* Database.Service
          for (let i = 0; i < cases.length; i++) {
            const input = inputs[i]!
            const count = cases[i]!
            const request = { original: "same protected request", count }
            const attempts = yield* Effect.forEach(
              Array.from({ length: count }, () => 0),
              () =>
                Effect.exit(
                  activity.beginReservedWithHistory(input, (handle) =>
                    OxpHistoryRecorder.admitDeferred(events, {
                      ...handle,
                      ...input,
                      request,
                      turnKind: "attributed",
                    }),
                  ),
                ),
              { concurrency: count },
            )
            expect(attempts.filter(Exit.isSuccess)).toHaveLength(1)
            expect(attempts.filter(Exit.isFailure)).toHaveLength(count - 1)
            expect(
              yield* OxpLedgerAdmissionReconcile.reconcile(db, { ...input, request, turnKind: "attributed" }),
            ).toMatchObject({ status: "admitted", invocationID: input.invocationID, dispatchPermitted: false })
          }
          expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation"))?.count).toBe(4)
          expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event"))?.count).toBe(4)
          expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_history_payload"))?.count).toBe(4)
          return true
        }).pipe(Effect.provide(liveLayer(expected)), Effect.timeout("25 seconds")),
      )
      expect(received).toBe(true)
      // Dispose the writer owner and create a new verified generation of the
      // SAME ledger without releasing the unrelated native WAL writer lock.
      await Effect.runPromise(
        Effect.gen(function* () {
          const { db, readDb } = yield* Database.Service
          expect((yield* readDb.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation"))?.count).toBe(4)
          for (let i = 0; i < cases.length; i++) {
            const input = inputs[i]!
            const proof = yield* OxpLedgerAdmissionReconcile.reconcile(db, {
              ...input,
              request: { original: "same protected request", count: cases[i]! },
              turnKind: "attributed",
            })
            expect(proof.status).toBe("admitted")
            expect(proof.dispatchPermitted).toBe(false)
          }
        }).pipe(Effect.provide(liveLayer(expected)), Effect.timeout("15 seconds")),
      )
      expect(source.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM native_probe").get()?.count).toBe(1)
    } finally {
      if (nativeLocked) source.exec("ROLLBACK")
      source.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 50_000)
})
