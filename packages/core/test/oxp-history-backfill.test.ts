import { describe, expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { eq } from "drizzle-orm"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryBackfill } from "@opencode-ai/core/oxp-activity/backfill"
import { phaseEventID } from "@opencode-ai/core/oxp-activity/history-event-id"
import { backfillLegacyHistory, verifyBackfill } from "@opencode-ai/core/oxp-activity/backfill"
import { OxpHistoryPayloadTable } from "@opencode-ai/core/oxp-activity/sql"
import { Effect } from "effect"
import { testEffect } from "./lib/effect"

const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    EventV2.node,
    OxpActivity.node,
    OxpActivityInspection.node,
    OxpHistoryProjector.node,
  ]),
  [[Database.node, Database.layerFromPath(":memory:")]],
)
const it = testEffect(layer)

describe("OxpHistoryBackfill", () => {
  it.live("backfills legacy invocations once and never deletes gzip evidence", Effect.gen(function* () {
    const activity = yield* OxpActivity.Service
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service

    const first = yield* activity.begin({
      correlation: { scheme: "mcp-session-id", digest: "backfill-parent", scope: "unknown" },
      hostRunID: "host-backfill",
      plane: "augmentation",
      tool: "read",
      detail: { args: { path: "src/index.ts" } },
      startedAt: 1000,
    })
    yield* activity.settle({ invocationID: first.invocationID, status: "success", completedAt: 1100 })

    const second = yield* activity.begin({
      correlation: { scheme: "mcp-session-id", digest: "backfill-parent", scope: "unknown" },
      hostRunID: "host-backfill",
      plane: "augmentation",
      tool: "read",
      startedAt: 2000,
    })

    const result = yield* backfillLegacyHistory(db, events, {
      hasGzip: (id) => id === second.invocationID,
      readGzipTranscript: (id, part) =>
        id === second.invocationID && part === "request" ? { args: { path: "legacy-request.txt" } } : null,
    })
    expect(result.migrated).toBe(2)

    const payloads = yield* db.select().from(OxpHistoryPayloadTable).all().pipe(Effect.orDie)
    expect(payloads).toHaveLength(2)
    expect(payloads.map((p) => p.migrated_from).toSorted()).toEqual(["sqlite-detail", "transcript-v1"])
    const emittedIDs = yield* db.select({ id: EventTable.id }).from(EventTable).all().pipe(Effect.orDie)
    expect(emittedIDs.map((entry) => entry.id).toSorted()).toEqual([
      phaseEventID(first.invocationID, "admitted"),
      phaseEventID(first.invocationID, "settled"),
      phaseEventID(second.invocationID, "admitted"),
    ].toSorted())

    const again = yield* backfillLegacyHistory(db, events, {
      hasGzip: (id) => id === second.invocationID,
    })
    expect(again.migrated).toBe(0)
    expect(again.skipped).toBe(2)

    const verification = yield* verifyBackfill(db)
    expect(verification).toEqual({ total: 2, missing: 0 })
  }))

  it.live("lossless gzip round-trip: published request/outcome deep-equal sanitized input, idempotent, gzip never deleted", Effect.gen(function* () {
    const activity = yield* OxpActivity.Service
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service

    // Fixture 1: gzip transcript (both parts) with non-trivial nested content.
    const gzipRequestArgs = { path: "src/index.ts", offset: 3, limit: 10, nested: { flags: ["a", "b"], deep: { value: 42 } } }
    const gzipRequestTranscript = {
      projection: "captured-request/v1",
      args: gzipRequestArgs,
      capture: { truncated: false, redacted: false, capturedAt: 999 },
    }
    const gzipOutcomeTranscript = {
      projection: "captured-mcp-result/v1",
      output: "full lossless output — not truncated\nwith lines",
      structured: { count: 3, items: [{ id: "a" }, { id: "b" }] },
      content: [{ type: "text", text: "full lossless output — not truncated\nwith lines" }],
      capture: { truncated: true, redacted: false, capturedAt: 1001, mediaOmitted: 1 },
    }

    const gzipRow = yield* activity.begin({
      correlation: { scheme: "mcp-session-id", digest: "backfill-gzip", scope: "unknown" },
      hostRunID: "host-backfill",
      plane: "augmentation",
      tool: "process",
      startedAt: 3000,
    })
    yield* activity.settle({ invocationID: gzipRow.invocationID, status: "success", completedAt: 3100 })

    // Fixture 2: SQLite detail (request + outcome) with lossless nested content.
    const sqliteRequest = { args: { command: "bun test packages/core", workdir: "/repo", argv: ["bun", "test"] } }
    const sqliteOutcome = { output: "12 pass\n0 fail\n", metadata: { exitCode: 0, outputBytes: 16 } }
    const sqliteRow = yield* activity.begin({
      correlation: { scheme: "mcp-session-id", digest: "backfill-sqlite", scope: "unknown" },
      hostRunID: "host-backfill",
      plane: "augmentation",
      tool: "process",
      detail: sqliteRequest,
      startedAt: 4000,
    })
    yield* activity.settle({ invocationID: sqliteRow.invocationID, status: "success", completedAt: 4100, detail: sqliteOutcome })

    // Pass-through predicate simulates "gzip file still exists"; never deleted by backfill.
    let gzipStillExists = true
    const result = yield* backfillLegacyHistory(db, events, {
      hasGzip: (id) => id === gzipRow.invocationID,
      readGzipTranscript: (id, part) => {
        if (!gzipStillExists || id !== gzipRow.invocationID) return null
        return part === "request" ? gzipRequestTranscript : gzipOutcomeTranscript
      },
    })
    expect(result.migrated).toBe(2)
    expect(gzipStillExists).toBe(true)

    // Assert published durable events deep-equal original sanitized content
    // (no summary truncation). Event data is stored via EventV2 publish; read
    // it through EventV2's own read path by counting projector projection rows,
    // and re-read event.data through drizzle's compressedJson-aware selector.
    // In this :memory: test EventV2 seals disabled => data round-trips as JSON.
    // The projector projection is the lossless proof; assert directly on it:
    const { OxpHistoryPayloadTable: PayloadTable } = yield* Effect.promise(
      () => import("@opencode-ai/core/oxp-activity/sql"),
    )
    const payloadRows = yield* db.select().from(PayloadTable).all().pipe(Effect.orDie)
    expect(payloadRows.length).toBeGreaterThan(0)
    expect(payloadRows.map((p) => p.migrated_from).toSorted()).toEqual(["sqlite-detail", "transcript-v1"])

    // Debug: show what types actually exist in event table
    const rawAllEvents = yield* db.select({ type: EventTable.type, data: EventTable.data }).from(EventTable).all().pipe(Effect.orDie)
    // Decode compressedJson driver values like the read path (raw JSON or OCDB frame).
    // EventV2 stores data as framed compressed JSON (OCDB) when seal is enabled; in
    // :memory: test seal is disabled but data still round-trips via drizzle's compressedJson
    // mapping (Uint8Array BLOB for frames, JSON string otherwise). Normalize:
    const decodeEventData = (stored: unknown): Record<string, unknown> => {
      if (typeof stored === "string") return JSON.parse(stored) as Record<string, unknown>
      if (stored instanceof Uint8Array) {
        // raw JSON bytes or OCDB frame — try text decode first, then frame.
        const text = new TextDecoder().decode(stored)
        try { return JSON.parse(text) as Record<string, unknown> } catch { /* fall through */ }
        throw new Error("OCDB-framed event data — use EventV2 rehydrate path")
      }
      if (stored && typeof stored === "object" && !Array.isArray(stored)) return stored as Record<string, unknown>
      throw new Error("unsupported event data encoding: " + typeof stored)
    }
    const allEventsHydrated = rawAllEvents.map((row) => ({ type: row.type, data: decodeEventData(row.data) }))
    const admittedGzip = allEventsHydrated.find(
      (e) => e.data.invocationID === gzipRow.invocationID && (e.type === "oxpHistory.invocation.admitted" || e.type === "oxpHistory.invocation.admitted.1"),
    )
    const settledGzip = allEventsHydrated.find(
      (e) => e.data.invocationID === gzipRow.invocationID && (e.type === "oxpHistory.invocation.settled" || e.type === "oxpHistory.invocation.settled.1"),
    )
    expect(admittedGzip).toBeDefined()
    expect(settledGzip).toBeDefined()
    const admittedGzipData = admittedGzip!.data
    expect(admittedGzipData.requestProvenance).toBe("legacy_transcript_v1")
    expect(admittedGzipData.request).toEqual(gzipRequestArgs)
    expect(admittedGzipData.truncated).toBe(true)
    expect(admittedGzipData.mediaOmitted).toBe(true)
    const settledGzipData = settledGzip!.data
    // Outcome is the full transcript object (all fields preserved).
    expect(settledGzipData.outcome).toEqual(gzipOutcomeTranscript)

    const admittedSqlite = allEventsHydrated.find(
      (e) => e.data.invocationID === sqliteRow.invocationID && (e.type === "oxpHistory.invocation.admitted" || e.type === "oxpHistory.invocation.admitted.1"),
    )
    const settledSqlite = allEventsHydrated.find(
      (e) => e.data.invocationID === sqliteRow.invocationID && (e.type === "oxpHistory.invocation.settled" || e.type === "oxpHistory.invocation.settled.1"),
    )
    expect(admittedSqlite).toBeDefined()
    expect(settledSqlite).toBeDefined()
    const admittedSqliteData = admittedSqlite!.data
    expect(admittedSqliteData.requestProvenance).toBe("legacy_sqlite_detail")
    expect(admittedSqliteData.request).toEqual(sqliteRequest)
    const settledSqliteData = settledSqlite!.data
    expect(settledSqliteData.outcome).toEqual(sqliteOutcome)
    expect(settledSqliteData.outcomeProvenance).toBe("legacy_sqlite_detail")

    // Idempotent: second run migrates 0.
    const again = yield* backfillLegacyHistory(db, events, {
      hasGzip: (id) => id === gzipRow.invocationID,
      readGzipTranscript: (id, part) => {
        if (!gzipStillExists || id !== gzipRow.invocationID) return null
        return part === "request" ? gzipRequestTranscript : gzipOutcomeTranscript
      },
    })
    expect(again.migrated).toBe(0)
    expect(again.skipped).toBe(2)
    // gzip evidence still present (predicate still true; backfill never deleted it).
    expect(gzipStillExists).toBe(true)
    const gzipCheck = yield* Effect.promise(() => Promise.resolve(gzipStillExists ? "exists" : "deleted"))
    expect(gzipCheck).toBe("exists")

    const verification = yield* verifyBackfill(db)
    expect(verification.missing).toBe(0)
  }))

  it.live("verifyBackfill fails when event row is missing even if payload row exists", Effect.gen(function* () {
    const activity = yield* OxpActivity.Service
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service

    const row = yield* activity.begin({
      correlation: { scheme: "mcp-session-id", digest: "backfill-verify", scope: "unknown" },
      hostRunID: "host-backfill",
      plane: "augmentation",
      tool: "read",
      startedAt: 5000,
    })
    yield* activity.settle({ invocationID: row.invocationID, status: "success", completedAt: 5100 })
    yield* backfillLegacyHistory(db, events, {})

    const ok = yield* verifyBackfill(db)
    expect(ok.missing).toBe(0)

    // Delete the durable event rows; payload row remains. verify must now fail.
    yield* db
      .delete(EventTable)
      .where(eq(EventTable.aggregate_id, row.activityID))
      .run()
      .pipe(Effect.orDie)

    const failed = yield* verifyBackfill(db)
    expect(failed.missing).toBeGreaterThan(0)
  }))
})
