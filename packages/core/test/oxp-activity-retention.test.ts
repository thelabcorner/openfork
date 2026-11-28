import { describe, expect } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { pruneInvocationDetails, runInvocationDetailRetentionLoop } from "@opencode-ai/core/oxp-activity/retention"
import { testEffect } from "./lib/effect"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpActivityInspection.node]),
  [[Database.node, Database.layerFromPath(":memory:")]],
)
const it = testEffect(layer)

describe("OxpActivity rich-detail retention", () => {
  it.live(
    "never opens a database or starts an automatic purge loop",
    Effect.gen(function* () {
      const folder = mkdtempSync(join(tmpdir(), "openfork-oxp-no-retention-"))
      try {
        const filename = join(folder, "must-remain-absent.sqlite")
        expect(existsSync(filename)).toBe(false)
        yield* runInvocationDetailRetentionLoop(filename)
        expect(existsSync(filename)).toBe(false)
      } finally {
        rmSync(folder, { recursive: true, force: true })
      }
    }),
  )

  it.live(
    "rejects one request/outcome detail object above the 4 KiB persistence budget",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const exit = yield* Effect.exit(
        activity.begin({
          correlation: {
            scheme: "mcp-session-id",
            digest: "oversized-detail-parent",
            scope: "unknown",
          },
          hostRunID: "host-detail-budget",
          plane: "augmentation",
          tool: "process",
          detail: { args: { command: "x".repeat(5 * 1024) } },
        }),
      )

      expect(exit._tag).toBe("Failure")
      expect(yield* inspection.list()).toEqual([])
    }),
  )

  it.live(
    "never prunes detail rows: permanent history retains every invocation detail",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const { db } = yield* Database.Service

      for (let index = 0; index < 12; index++) {
        const started = yield* activity.begin({
          correlation: {
            scheme: "mcp-session-id",
            digest: "retention-parent",
            scope: "unknown",
          },
          hostRunID: "host-retention",
          plane: "augmentation",
          tool: "process",
          startedAt: 1_000 + index,
          detail: { args: { ordinal: index } },
        })
        yield* activity.settle({
          invocationID: started.invocationID,
          status: "success",
          completedAt: 2_000 + index,
        })
      }

      const result = yield* pruneInvocationDetails(db, {
        now: 20_000,
        maxRows: 5,
        maxAgeMs: 1_000_000,
        batchSize: 3,
        maxRowsPerPass: 100,
      })

      expect(result).toEqual({
        before: 12,
        after: 12,
        removed: 0,
        hitPassLimit: false,
      })
      const parents = yield* inspection.list()
      expect(parents).toHaveLength(1)
      expect(parents[0]?.call_count).toBe(12)
      const page = yield* inspection.invocations({
        activityID: parents[0]!.id,
        limit: 20,
      })
      expect(page.items).toHaveLength(12)
      for (const row of page.items) {
        const detail = yield* inspection.invocationDetail(row.id)
        expect(detail).toBeDefined()
      }
    }),
  )

  it.live(
    "still removes 0 rows under extreme old-age and over-limit options",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const { db } = yield* Database.Service

      for (let index = 0; index < 20; index++) {
        yield* activity.begin({
          correlation: {
            scheme: "mcp-session-id",
            digest: "bounded-pass-parent",
            scope: "unknown",
          },
          hostRunID: "host-bounded-pass",
          plane: "augmentation",
          tool: "process",
          startedAt: 1_000 + index,
          detail: { args: { ordinal: index } },
        })
      }

      const first = yield* pruneInvocationDetails(db, {
        now: 20_000,
        maxRows: 5,
        maxAgeMs: 1_000_000,
        batchSize: 2,
        maxRowsPerPass: 4,
      })
      expect(first).toEqual({
        before: 20,
        after: 20,
        removed: 0,
        hitPassLimit: false,
      })
    }),
  )
})