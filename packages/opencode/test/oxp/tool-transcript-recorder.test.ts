import { expect } from "bun:test"
import { randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Layer } from "effect"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { Global } from "@opencode-ai/core/global"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpActivityRecorder } from "@/oxp/activity-recorder"
import { OxpActivityIdentity } from "@/oxp/activity-identity"
import { OxpToolTranscript } from "@/oxp/tool-transcript"
import { testEffect } from "../lib/effect"

const owner = path.join(tmpdir(), "openfork-oxp-recorder-capture-" + randomUUID())
const stateDir = path.join(owner, "state")
const captureDir = OxpToolTranscript.captureDirectory(stateDir)
const fakeIdentity = Layer.succeed(
  OxpActivityIdentity.Service,
  OxpActivityIdentity.Service.of({
    pseudonymize: (correlation) => Effect.succeed({
      scheme: correlation.scheme,
      digest: "fixture:" + Buffer.from(correlation.value).toString("base64url"),
      scope: correlation.scope,
    }),
  }),
)
const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, OxpActivityRecorder.node, OxpActivityInspection.node]),
  [
    [Database.node, Database.layerFromPath(":memory:")],
    [Global.node, Global.layerWith({ config: path.join(owner, "config"), state: stateDir })],
    [OxpActivityIdentity.node, fakeIdentity],
  ],
)
const it = testEffect(layer)

it.live("records model-visible request and final MCP response outside Core SQLite", Effect.gen(function* () {
  try {
    const recorder = yield* OxpActivityRecorder.Service
    const inspect = yield* OxpActivityInspection.Service
    const args = { action: "start", command: "bun test scoped", prompt: "user-directed audit" }
    const input = {
      parentCorrelation: { scheme: "openai/session" as const, scope: "conversation" as const, value: "parent-local-fixture" },
      tool: "process",
      args,
    }
    const handle = yield* recorder.begin(input)
    expect(handle).toBeDefined()
    const result = {
      output: "2 pass\n0 fail",
      structured: { handle: "proc-fixture-1", output: "2 pass\n0 fail" },
      metadata: { handle: "proc-fixture-1", exitCode: 0 },
    }
    yield* recorder.success(handle, input, result, undefined, {
      content: [
        { type: "text", text: "2 pass\n0 fail" },
        { type: "text", text: "second MCP-visible block that must survive" },
        { type: "image", mimeType: "image/png", data: "BINARY_MEDIA_SENTINEL_NEVER_PERSIST" },
      ],
      structuredContent: {
        output: "2 pass\n0 fail",
        data: result.structured,
        metadata: result.metadata,
      },
    })
    const stored = yield* inspect.invocationDetail(handle!.invocationID)
    // The original Core SQLite write remains small/summary-only.
    expect(JSON.stringify(stored)).not.toContain("2 pass")
    expect(stored?.outcome).toMatchObject({ projection: "safe-receipt/v1" })
    // The exact durable event must retain all ordered model-facing text blocks.
    // Embedded binary media is explicitly omitted, never stored as base64.
    const { db } = yield* Database.Service
    const rows = yield* db.select().from(EventTable)
      .where(eq(EventTable.aggregate_id, handle!.activityID))
      .all().pipe(Effect.orDie)
    const hydrated = yield* EventV2.rehydrateEvents(db, handle!.activityID, rows)
    const settled = hydrated.find((event) => event.type.startsWith("oxpHistory.invocation.settled"))
    expect(settled).toBeDefined()
    const outcomeData = settled?.data.outcome as Record<string, any> | undefined
    expect(outcomeData?.projection).toBe("captured-mcp-result/v1")
    expect(outcomeData?.output).toBe("2 pass\n0 fail")
    expect(outcomeData?.content?.[0]?.text).toBe("2 pass\n0 fail")
    expect(outcomeData?.content?.[1]?.text).toBe("second MCP-visible block that must survive")
    expect(outcomeData?.content?.[2]).toMatchObject({
      type: "image", mimeType: "image/png", omitted: "Binary or embedded media not retained",
    })
    expect(outcomeData?.structured).toEqual(result.structured)
    expect(outcomeData?.capture?.mediaOmitted).toBe(1)
    expect(JSON.stringify(outcomeData)).not.toContain("BINARY_MEDIA_SENTINEL_NEVER_PERSIST")
    // Primary store is now ChunkDB-backed EventV2 history (publish-based);
    // gzip is no longer written on new invocations. readTranscript is kept
    // for legacy fixtures only and must return undefined for these fresh ids.
    const [request, outcome] = yield* Effect.promise(() => Promise.all([
      OxpToolTranscript.readTranscript(captureDir, handle!.invocationID, "request"),
      OxpToolTranscript.readTranscript(captureDir, handle!.invocationID, "outcome"),
    ]))
    expect(request).toBeUndefined()
    expect(outcome).toBeUndefined()
    const capture = yield* Effect.promise(() => OxpToolTranscript.captureState(captureDir))
    expect(capture).toMatchObject({ enabled: true, storedFiles: 0 })
    expect(capture.maxFiles).toBe(Number.MAX_SAFE_INTEGER)
    expect(capture.maxBytes).toBe(Number.MAX_SAFE_INTEGER)
    // Legacy reader still works for pre-migration gzip files.
    const legacyId = "oxpi_legacy_fixture_12345"
    yield* Effect.promise(() => OxpToolTranscript.writeTranscript(captureDir, legacyId, "request", OxpToolTranscript.requestTranscript(args)))
    const legacy = yield* Effect.promise(() => OxpToolTranscript.readTranscript(captureDir, legacyId, "request"))
    expect(legacy).toMatchObject({ projection: "captured-request/v1", args })
  } finally {
    // Unique minted fixture root, never the user's OpenFork state.
    yield* Effect.promise(() => rm(owner, { recursive: true, force: true }))
  }
}))
