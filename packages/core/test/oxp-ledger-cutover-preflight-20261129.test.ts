import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
import { OxpLedgerCutover } from "@opencode-ai/core/oxp-activity/ledger-cutover"

describe("read-only OXP ledger split-brain and migration preflight", () => {
  test("classifies four combinations without ever permitting cutover or mutating either database", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-cutover-inventory-"))
    const main = join(dir, "native.db")
    const mainLayer = () =>
      AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          EventV2.node,
          OxpActivity.node,
          OxpActivityInspection.node,
          OxpHistoryProjector.node,
        ]),
        [[Database.node, Database.layerFromPath(main)]],
      )
    const sidecarLayer = () => OxpLedger.isolatedLayer(main)
    const read = (mainDB: boolean) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          return yield* OxpLedgerCutover.inventory(db)
        }).pipe(Effect.provide(mainDB ? mainLayer() : sidecarLayer())),
      )
    const seed = (mainDB: boolean, identity: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          const events = yield* EventV2.Service
          const handle = yield* activity.begin({
            correlation: { scheme: "mcp-session-id", digest: identity, scope: "unknown" },
            hostRunID: "preflight-test-host",
            plane: "augmentation",
            tool: "read",
            detail: { args: { identity } },
          })
          yield* OxpHistoryRecorder.admit(events, {
            ...handle,
            hostRunID: "preflight-test-host",
            plane: "augmentation",
            tool: "read",
            request: { identity },
            turnKind: "attributed",
          })
          return handle
        }).pipe(Effect.provide(mainDB ? mainLayer() : sidecarLayer())),
      )
    try {
      const emptyMain = await read(true)
      const emptySidecar = await read(false)
      expect(emptyMain.hasRecords).toBe(false)
      expect(emptySidecar.hasRecords).toBe(false)
      expect(OxpLedgerCutover.assess(emptyMain, emptySidecar)).toMatchObject({
        decision: "EMPTY_CANDIDATE_UNFENCED",
        cutoverAuthorized: false,
      })

      const original = await seed(true, "legacy-source")
      const occupiedMain = await read(true)
      expect(occupiedMain.hasRecords).toBe(true)
      expect(occupiedMain.counts.oxp_invocation).toBe(1)
      expect(occupiedMain.counts.durableHistoryEvents).toBe(1)
      expect(OxpLedgerCutover.assess(occupiedMain, emptySidecar)).toMatchObject({
        decision: "MIGRATION_REQUIRED",
        cutoverAuthorized: false,
      })

      await seed(false, "new-ledger-premature-writer")
      const occupiedSidecar = await read(false)
      expect(occupiedSidecar.counts.oxp_invocation).toBe(1)
      expect(OxpLedgerCutover.assess(occupiedMain, occupiedSidecar)).toMatchObject({
        decision: "SPLIT_BRAIN_RISK",
        cutoverAuthorized: false,
      })
      await Effect.runPromise(
        Effect.gen(function* () {
          const activity = yield* OxpActivity.Service
          expect(yield* activity.deleteHistory(original.activityID)).toBe(true)
        }).pipe(Effect.provide(mainLayer())),
      )
      const clearedSource = await read(true)
      expect(clearedSource.hasRecords).toBe(false)
      expect(OxpLedgerCutover.assess(clearedSource, occupiedSidecar)).toMatchObject({
        decision: "EXISTING_LEDGER_UNVERIFIED",
        cutoverAuthorized: false,
      })
      const last = await read(false)
      expect(last).toEqual(occupiedSidecar)
      expect(last.pendingOutbox).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 40_000)
})
