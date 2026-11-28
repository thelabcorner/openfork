import { describe, expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpCorrelationRefTable, OxpInvocationLinkTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { Effect, Layer } from "effect"
import { testEffect } from "./lib/effect"

const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    EventV2.node,
    OxpActivity.node,
    OxpActivityInspection.node,
  ]),
  [[Database.node, Database.layerFromPath(":memory:")]],
)
const it = testEffect(layer)

const failingEventLayer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    OxpActivity.node,
    OxpActivityInspection.node,
  ]),
  [
    [Database.node, Database.layerFromPath(":memory:")],
    [
      EventV2.node,
      Layer.mock(EventV2.Service)({
        publish: () => Effect.die("synthetic live projection failure"),
      }),
    ],
  ],
)
const failingEventIt = testEffect(failingEventLayer)

describe("OxpActivity", () => {
  it.live(
    "looks up OXP handshake titles by pseudonymized session without creating missing rows",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const correlation = { scheme: "openai/session", digest: "conversation-a", scope: "conversation" as const }
      expect(yield* activity.sessionTitle(correlation)).toBeUndefined()
      expect(yield* inspection.list()).toHaveLength(0)
      yield* activity.registerSession({ correlation, title: "Silica Research" })
      expect(yield* activity.sessionTitle(correlation)).toBe("Silica Research")
      expect(yield* activity.sessionTitle({ ...correlation, digest: "conversation-b" })).toBeUndefined()
      yield* activity.registerSession({ correlation, title: "Silica Fidelity" })
      expect(yield* activity.sessionTitle(correlation)).toBe("Silica Fidelity")
      expect(yield* inspection.list()).toHaveLength(1)
    }),
  )
  failingEventIt.live(
    "keeps durable truth successful when live projection publication fails",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const started = yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "event-failure-parent",
          scope: "unknown",
        },
        hostRunID: "host-event-failure",
        plane: "augmentation",
        tool: "read",
        startedAt: 500,
      })
      expect((yield* inspection.get(started.activityID))?.call_count).toBe(1)
      expect(
        yield* activity.settle({
          invocationID: started.invocationID,
          status: "committed",
          mutationAttempted: true,
          mutationCommitted: true,
          completedAt: 550,
        }),
      ).toBe(true)
      const page = yield* inspection.invocations({
        activityID: started.activityID,
      })
      expect(page.items[0]).toMatchObject({
        status: "committed",
        mutation_attempted: true,
        mutation_committed: true,
        time_completed: 550,
      })
    }),
  )

  it.live(
    "rejects safe summaries above the 8 KiB persistence budget before writing history",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const exit = yield* Effect.exit(
        activity.begin({
          correlation: {
            scheme: "mcp-session-id",
            digest: "oversized-summary-parent",
            scope: "unknown",
          },
          hostRunID: "host-summary-budget",
          plane: "augmentation",
          tool: "read",
          summary: { payload: "x".repeat(9 * 1024) },
        }),
      )
      expect(exit._tag).toBe("Failure")
      expect(yield* inspection.list()).toEqual([])
    }),
  )

  it.live(
    "stores request/outcome detail separately from compact invocation rows and cascades it with history deletion",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const started = yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "detail-parent",
          scope: "unknown",
        },
        hostRunID: "host-detail",
        plane: "augmentation",
        tool: "process",
        action: "start",
        detail: {
          args: {
            command: "bun test packages/core",
            workdir: "packages/core",
          },
        },
      })
      yield* activity.settle({
        invocationID: started.invocationID,
        status: "success",
        detail: {
          output: "42 pass",
          metadata: { exitCode: 0 },
        },
      })

      const page = yield* inspection.invocations({ activityID: started.activityID })
      expect(page.items).toHaveLength(1)
      expect(JSON.stringify(page.items[0])).not.toContain("bun test packages/core")
      expect(JSON.stringify(page.items[0])).not.toContain("42 pass")

      expect(yield* inspection.invocationDetail(started.invocationID)).toEqual({
        invocation_id: started.invocationID,
        request: {
          args: {
            command: "bun test packages/core",
            workdir: "packages/core",
          },
        },
        outcome: {
          output: "42 pass",
          metadata: { exitCode: 0 },
        },
      })

      expect(yield* activity.deleteHistory(started.activityID)).toBe(true)
      expect(yield* inspection.invocationDetail(started.invocationID)).toBeUndefined()
    }),
  )

  it.live(
    "recreates a deleted parent when the same correlation is observed again",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const correlation = {
        scheme: "mcp-session-id",
        digest: "digest-recreated-parent",
        scope: "unknown",
      } as const

      const first = yield* activity.begin({
        correlation,
        hostRunID: "host-recreate",
        observedEpoch: 1,
        plane: "augmentation",
        tool: "read",
      })
      yield* activity.settle({
        invocationID: first.invocationID,
        status: "success",
      })
      expect(yield* activity.deleteHistory(first.activityID)).toBe(true)

      const second = yield* activity.begin({
        correlation,
        hostRunID: "host-recreate",
        observedEpoch: 2,
        plane: "augmentation",
        tool: "read",
      })

      expect(second.activityID).not.toBe(first.activityID)
      expect(second.activityCreated).toBe(true)
      expect(yield* inspection.get(second.activityID)).toMatchObject({
        id: second.activityID,
        call_count: 1,
      })
    }),
  )

  it.live(
    "deduplicates one correlation into one durable parent while preserving concurrent spans",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const starts = yield* Effect.all(
        Array.from({ length: 6 }, (_, index) =>
          activity.begin({
            correlation: {
              scheme: "mcp-session-id",
              digest: "digest-parent-a",
              scope: "unknown",
            },
            hostRunID: "host-a",
            observedEpoch: 1,
            plane: index % 2 === 0 ? "augmentation" : "delegation",
            tool: index % 2 === 0 ? "read" : "openfork_worker",
            action: index % 2 === 0 ? undefined : "start",
            rootID: "root-a",
            rootAlias: "opencode",
            startedAt: 1000 + index,
          }),
        ),
        { concurrency: "unbounded" },
      )
      expect(new Set(starts.map((item) => item.activityID)).size).toBe(1)
      expect(new Set(starts.map((item) => item.invocationID)).size).toBe(6)

      const [summary] = yield* inspection.list()
      expect(summary).toMatchObject({
        call_count: 6,
        augmentation_calls: 3,
        delegation_calls: 3,
        observed_epoch_count: 1,
        last_root_alias: "opencode",
      })
      const page = yield* inspection.invocations({
        activityID: starts[0]!.activityID,
      })
      expect(page.items).toHaveLength(6)
      expect(page.items.every((item) => item.status === "running")).toBe(true)
    }),
  )

  it.live(
    "settles exactly once and preserves committed-vs-failed truth",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const started = yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "digest-parent-b",
          scope: "unknown",
        },
        hostRunID: "host-a",
        plane: "delegation",
        tool: "openfork_worker",
        action: "start",
        startedAt: 2000,
      })
      expect(
        yield* activity.settle({
          invocationID: started.invocationID,
          status: "cancelled_after_commit",
          mutationAttempted: true,
          mutationCommitted: true,
          errorCode: "OXP_CANCELLED",
          completedAt: 2100,
        }),
      ).toBe(true)
      expect(
        yield* activity.settle({
          invocationID: started.invocationID,
          status: "failed",
          completedAt: 2200,
        }),
      ).toBe(false)

      const summary = yield* inspection.get(started.activityID)
      expect(summary?.failure_count).toBe(1)
      const page = yield* inspection.invocations({
        activityID: started.activityID,
      })
      expect(page.items[0]).toMatchObject({
        status: "cancelled_after_commit",
        mutation_attempted: true,
        mutation_committed: true,
        time_completed: 2100,
      })
    }),
  )

  it.live(
    "stores causal links without coupling native resource deletion",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const started = yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "digest-parent-c",
          scope: "unknown",
        },
        hostRunID: "host-a",
        plane: "delegation",
        tool: "openfork_worker",
        action: "start",
      })
      yield* activity.link({
        invocationID: started.invocationID,
        kind: "worker_session",
        ref: "ses_worker_123",
        relation: "created",
        label: "build",
      })
      yield* activity.link({
        invocationID: started.invocationID,
        kind: "worker_session",
        ref: "ses_worker_123",
        relation: "created",
        label: "build",
      })
      yield* activity.link({
        invocationID: started.invocationID,
        kind: "worker_session",
        ref: "ses_worker_123",
        relation: "created",
        label: "build",
      })
      const page = yield* inspection.invocations({
        activityID: started.activityID,
      })
      expect(page.links).toEqual([
        expect.objectContaining({
          ref: "ses_worker_123",
          kind: "worker_session",
          relation: "created",
        }),
      ])
      expect(
        yield* inspection.resource({
          kind: "worker_session",
          ref: "ses_worker_123",
        }),
      ).toEqual([
        expect.objectContaining({
          activityID: started.activityID,
          invocationID: started.invocationID,
          kind: "worker_session",
          relation: "created",
          tool: "openfork_worker",
        }),
      ])
      expect(yield* activity.deleteHistory(started.activityID)).toBe(true)
      expect(
        yield* inspection.get(started.activityID),
      ).toBeUndefined()
      expect(
        yield* inspection.resource({
          kind: "worker_session",
          ref: "ses_worker_123",
        }),
      ).toEqual([])

      const { readDb } = yield* Database.Service
      const foreignKeys = yield* readDb.all<{
        table: string
        from: string
        to: string
      }>(sql.raw("PRAGMA foreign_key_list(oxp_invocation_link)"))
      expect(foreignKeys).toEqual([
        expect.objectContaining({
          table: "oxp_invocation",
          from: "invocation_id",
          to: "id",
        }),
      ])
    }),
  )

  it.live(
    "emits link-added only for a newly inserted causal link",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const started = yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "link-event-dedup",
          scope: "unknown",
        },
        hostRunID: "host-link-events",
        plane: "delegation",
        tool: "openfork_worker",
      })
      let linkEvents = 0
      const unsubscribe = yield* events.listenType(
        OxpActivityContract.Event.LinkAdded,
        () =>
          Effect.sync(() => {
            linkEvents += 1
          }),
      )
      const link = {
        invocationID: started.invocationID,
        kind: "worker_session" as const,
        ref: "ses_same_worker",
        relation: "created",
      }
      yield* activity.link(link)
      yield* activity.link(link)
      yield* unsubscribe
      expect(linkEvents).toBe(1)
    }),
  )

  it.live(
    "inserts causal links idempotently in one batch with one invalidation",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const events = yield* EventV2.Service
      const started = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "batch-links", scope: "unknown" },
        hostRunID: "host-batch-links",
        plane: "delegation",
        tool: "openfork_worker",
      })
      let publishes = 0
      const unsubscribe = yield* events.listenType(OxpActivityContract.Event.LinkAdded,
        () => Effect.sync(() => { publishes++ }))
      const links = [
        { invocationID: started.invocationID, kind: "root" as const, ref: "root_batched", relation: "target" },
        { invocationID: started.invocationID, kind: "worker_session" as const, ref: "ses_batched_1", relation: "created" },
        { invocationID: started.invocationID, kind: "worker_session" as const, ref: "ses_batched_2", relation: "created" },
      ]
      yield* activity.linkMany(links)
      yield* activity.linkMany(links)
      yield* unsubscribe
      const page = yield* inspection.invocations({ activityID: started.activityID })
      expect(page.links.map((link) => link.ref).toSorted()).toEqual(["root_batched", "ses_batched_1", "ses_batched_2"])
      expect(publishes).toBe(1)
      const oversized = yield* Effect.exit(activity.linkMany(Array.from({ length: 65 }, () => links[0]!)))
      expect(oversized._tag).toBe("Failure")
      expect((yield* inspection.invocations({ activityID: started.activityID })).links).toHaveLength(3)
    }),
  )

  it.live(
    "atomically admits initial links with the invocation and publishes one invalidation",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const events = yield* EventV2.Service
      let added = 0
      const unsubscribe = yield* events.listenType(OxpActivityContract.Event.LinkAdded,
        () => Effect.sync(() => { added++ }))
      const started = yield* activity.beginWithLinks({
        correlation: { scheme: "mcp-session-id", digest: "inline-begin", scope: "unknown" },
        hostRunID: "host-inline",
        plane: "delegation",
        tool: "openfork_worker",
        initialLinks: [
          { kind: "root", ref: "root-inline", relation: "target" },
          { kind: "worker_group", ref: "batch-inline", relation: "target" },
        ],
      })
      const page = yield* inspection.invocations({ activityID: started.activityID })
      expect(page.links.map((link) => link.ref).toSorted()).toEqual(["batch-inline", "root-inline"])
      expect(page.items[0]?.status).toBe("running")
      expect(added).toBe(1)
      const bad = yield* Effect.exit(activity.beginWithLinks({
        correlation: { scheme: "mcp-session-id", digest: "inline-bad", scope: "unknown" },
        hostRunID: "host-inline",
        plane: "augmentation",
        tool: "read",
        initialLinks: [{ kind: "root", ref: "x".repeat(1024), relation: "target" }],
      }))
      expect(bad._tag).toBe("Failure")
      expect(yield* inspection.list()).toHaveLength(1)
      yield* unsubscribe
    }),
  )

  it.live(
    "preserves invocation and link cardinality at 1/5/10/25/50/100 concurrent admissions",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const { db } = yield* Database.Service
      let completed = 0
      const observations: Array<{ concurrency: number; admissionsMs: number; settledMs: number }> = []
      for (const concurrency of [1, 5, 10, 25, 50, 100]) {
        const startedAt = performance.now()
        const started = yield* Effect.forEach(
          Array.from({ length: concurrency }, (_, index) => index),
          (index) => activity.beginWithLinks({
            correlation: { scheme: "mcp-session-id", digest: "concurrent-admission-cohort", scope: "unknown" },
            hostRunID: "host-concurrent-cohort",
            plane: "delegation",
            tool: "openfork_worker",
            initialLinks: [
              { kind: "root", ref: "root-concurrent", relation: "target" },
              { kind: "worker_session", ref: `worker-${completed + index}`, relation: "created" },
            ],
          }),
          { concurrency },
        )
        const admissionElapsed = performance.now() - startedAt
        expect(new Set(started.map((item) => item.invocationID)).size).toBe(concurrency)
        const settlingAt = performance.now()
        const settled = yield* Effect.forEach(
          started,
          (item) => activity.settle({
            invocationID: item.invocationID,
            status: "committed",
            mutationAttempted: true,
            mutationCommitted: true,
          }),
          { concurrency },
        )
        expect(settled.every(Boolean)).toBe(true)
        completed += concurrency
        const invocationCount = yield* db.select({ count: sql<number>`count(*)` }).from(OxpInvocationTable).get()
        const linkCount = yield* db.select({ count: sql<number>`count(*)` }).from(OxpInvocationLinkTable).get()
        expect(invocationCount?.count).toBe(completed)
        expect(linkCount?.count).toBe(completed * 2)
        observations.push({
          concurrency,
          admissionsMs: Math.round(admissionElapsed * 100) / 100,
          settledMs: Math.round((performance.now() - settlingAt) * 100) / 100,
        })
      }
      console.info("OXP 1/5/10/25/50/100 in-memory writer-lane evidence", JSON.stringify(observations))
    }),
  )

  it.live(
    "measures atomic-versus-separate OXP link admission without timing-based assertions",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const elapsed: { atomic: number[]; separate: number[] } = { atomic: [], separate: [] }
      for (let round = 0; round < 4; round++) {
        // Alternate order to mitigate temperature and cache warmup bias.
        for (const mode of (round % 2 === 0 ? ["atomic", "separate"] : ["separate", "atomic"]) as Array<"atomic" | "separate">) {
          const start = performance.now()
          yield* Effect.forEach(
            Array.from({ length: 100 }, (_, index) => index),
            (index) => Effect.gen(function* () {
              const links = [
                { kind: "root" as const, ref: "root-measured", relation: "target" },
                { kind: "worker_session" as const, ref: `worker-${round}-${mode}-${index}`, relation: "created" },
              ]
              const common = {
                correlation: { scheme: "mcp-session-id", digest: `benchmark-${round}-${mode}`, scope: "unknown" as const },
                hostRunID: "host-atomic-measurement",
                plane: "delegation" as const,
                tool: "openfork_worker",
              }
              if (mode === "atomic") {
                yield* activity.beginWithLinks({ ...common, initialLinks: links })
              } else {
                const admitted = yield* activity.begin(common)
                yield* activity.linkMany(links.map((link) => ({ invocationID: admitted.invocationID, ...link })))
              }
            }),
            { concurrency: 100, discard: true },
          )
          elapsed[mode].push(Math.round((performance.now() - start) * 100) / 100)
        }
      }
      const median = (times: number[]) => {
        const values = [...times].toSorted((a, b) => a - b)
        return (values[1]! + values[2]!) / 2
      }
      console.info("OXP 100-way atomic vs separate admission (in-memory, milliseconds)", JSON.stringify({
        ...elapsed,
        atomicMedianMs: median(elapsed.atomic),
        separateMedianMs: median(elapsed.separate),
      }))
      expect(elapsed.atomic).toHaveLength(4)
      expect(elapsed.separate).toHaveLength(4)
    }),
  )

  it.live(
    "never exposes the correlation digest through parent summaries",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "raw-never-egresses",
          scope: "unknown",
        },
        hostRunID: "host-a",
        plane: "augmentation",
        tool: "read",
      })
      const summaries = yield* inspection.list()
      expect(JSON.stringify(summaries)).not.toContain("raw-never-egresses")
    }),
  )

  it.live(
    "publishes compact post-commit invalidations without private activity payloads",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const events = yield* EventV2.Service
      const seen: Array<{ type: string; data: unknown }> = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (!event.type.startsWith("oxpActivity.")) return
          seen.push({ type: event.type, data: event.data })
        }),
      )

      const started = yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "private-digest-events",
          scope: "unknown",
        },
        hostRunID: "host-events",
        plane: "delegation",
        tool: "openfork_worker",
        action: "start",
      })
      yield* activity.link({
        invocationID: started.invocationID,
        kind: "worker_session",
        ref: "ses_private_link_payload",
        relation: "created",
      })
      yield* activity.settle({
        invocationID: started.invocationID,
        status: "committed",
        mutationAttempted: true,
        mutationCommitted: true,
      })
      yield* activity.rename(started.activityID, "Local title")
      yield* activity.deleteHistory(started.activityID)
      yield* unsubscribe

      expect(seen.map((event) => event.type)).toEqual([
        "oxpActivity.created",
        "oxpActivity.invocation.started",
        "oxpActivity.link.added",
        "oxpActivity.updated",
        "oxpActivity.invocation.settled",
        "oxpActivity.updated",
        "oxpActivity.removed",
      ])
      const serialized = JSON.stringify(seen)
      expect(serialized).not.toContain("private-digest-events")
      expect(serialized).not.toContain("ses_private_link_payload")
      expect(serialized).not.toContain("openfork_worker")
    }),
  )

  it.live(
    "interrupts only still-running spans from the selected host generation",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const first = yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "host-recovery-parent",
          scope: "unknown",
        },
        hostRunID: "runtime-owner:dead-host",
        plane: "augmentation",
        tool: "read",
        startedAt: 3000,
      })
      const settled = yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "host-recovery-parent",
          scope: "unknown",
        },
        hostRunID: "runtime-owner:dead-host",
        plane: "supervision",
        tool: "openfork_session",
        startedAt: 3001,
      })
      yield* activity.settle({
        invocationID: settled.invocationID,
        status: "success",
        completedAt: 3010,
      })
      const foreignLive = yield* activity.begin({
        correlation: {
          scheme: "mcp-session-id",
          digest: "host-recovery-other-parent",
          scope: "unknown",
        },
        hostRunID: "runtime-owner:live-host",
        plane: "augmentation",
        tool: "grep",
        startedAt: 3002,
      })

      expect(new Set(yield* activity.runningHostRuns())).toEqual(
        new Set(["runtime-owner:dead-host", "runtime-owner:live-host"]),
      )
      expect(yield* activity.interruptHostRun("runtime-owner:dead-host", 3020)).toBe(1)
      expect(yield* activity.interruptHostRun("runtime-owner:dead-host", 3030)).toBe(0)

      const page = yield* inspection.invocations({ activityID: first.activityID })
      expect(page.items.find((item) => item.id === first.invocationID)).toMatchObject({
        status: "interrupted",
        error_code: "OXP_HOST_INTERRUPTED",
        mutation_attempted: false,
        mutation_committed: false,
        time_completed: 3020,
      })
      expect(page.items.find((item) => item.id === settled.invocationID)?.status).toBe("success")
      expect((yield* inspection.get(first.activityID))?.failure_count).toBe(1)

      const livePage = yield* inspection.invocations({ activityID: foreignLive.activityID })
      expect(livePage.items[0]?.status).toBe("running")
    }),
  )

  it.live(
    "paginates parents and invocation spans without gaps or duplicates across timestamp ties",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const parents = yield* Effect.all(
        Array.from({ length: 5 }, (_, index) =>
          activity.begin({
            correlation: {
              scheme: "mcp-session-id",
              digest: `pagination-parent-${index}`,
              scope: "unknown",
            },
            hostRunID: "host-pagination",
            plane: "augmentation",
            tool: "read",
            startedAt: 10_000,
          }),
        ),
      )

      const seenParents: string[] = []
      let parentCursor:
        | { lastSeenAt: number; id: (typeof parents)[number]["activityID"] }
        | undefined
      for (;;) {
        const page = yield* inspection.list({
          limit: 2,
          ...(parentCursor ? { before: parentCursor } : {}),
        })
        seenParents.push(...page.map((row) => row.id))
        const tail = page.at(-1)
        if (page.length < 2 || !tail) break
        parentCursor = { lastSeenAt: tail.last_seen_at, id: tail.id }
      }
      expect(seenParents).toHaveLength(5)
      expect(new Set(seenParents).size).toBe(5)
      expect(new Set(seenParents)).toEqual(
        new Set(parents.map((parent) => parent.activityID)),
      )

      const parent = parents[0]!
      const tied = yield* Effect.all(
        Array.from({ length: 7 }, () =>
          activity.begin({
            correlation: {
              scheme: "mcp-session-id",
              digest: "pagination-parent-0",
              scope: "unknown",
            },
            hostRunID: "host-pagination",
            plane: "supervision",
            tool: "openfork_session",
            startedAt: 20_000,
          }),
        ),
      )
      const seenInvocations: string[] = []
      let invocationCursor:
        | { startedAt: number; id: (typeof tied)[number]["invocationID"] }
        | undefined
      for (;;) {
        const page = yield* inspection.invocations({
          activityID: parent.activityID,
          limit: 3,
          ...(invocationCursor ? { before: invocationCursor } : {}),
        })
        seenInvocations.push(...page.items.map((row) => row.id))
        if (!page.more || !page.before) break
        invocationCursor = page.before
      }
      // The activity already owns its initial parent-creation invocation plus
      // the seven tied rows created above.
      expect(seenInvocations).toHaveLength(8)
      expect(new Set(seenInvocations).size).toBe(8)
      for (const row of tied)
        expect(seenInvocations).toContain(row.invocationID)
    }),
  )

  it.live(
    "preserves exact cardinality and settlement counters under 96 concurrent parent calls",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const starts = yield* Effect.all(
        Array.from({ length: 96 }, (_, index) =>
          activity.begin({
            correlation: {
              scheme: "mcp-session-id",
              digest: "concurrency-parent-96",
              scope: "unknown",
            },
            hostRunID: "host-concurrency-96",
            observedEpoch: 4,
            plane:
              index % 3 === 0
                ? "augmentation"
                : index % 3 === 1
                  ? "supervision"
                  : "delegation",
            tool: index % 3 === 2 ? "openfork_worker" : "read",
            startedAt: 30_000 + index,
          }),
        ),
        { concurrency: "unbounded" },
      )
      expect(new Set(starts.map((row) => row.activityID)).size).toBe(1)
      expect(new Set(starts.map((row) => row.invocationID)).size).toBe(96)

      yield* Effect.all(
        starts.map((row, index) =>
          activity.settle({
            invocationID: row.invocationID,
            status: index % 5 === 0 ? "failed" : "success",
            completedAt: 31_000 + index,
          }),
        ),
        { concurrency: "unbounded" },
      )

      const summary = yield* inspection.get(starts[0]!.activityID)
      expect(summary).toMatchObject({
        call_count: 96,
        failure_count: 20,
        augmentation_calls: 32,
        supervision_calls: 32,
        delegation_calls: 32,
        observed_epoch_count: 1,
      })
      const page = yield* inspection.invocations({
        activityID: starts[0]!.activityID,
        limit: 200,
      })
      expect(page.items).toHaveLength(96)
      expect(page.items.filter((row) => row.status === "failed")).toHaveLength(20)
      expect(page.items.filter((row) => row.status === "success")).toHaveLength(76)
    }),
  )

  it.live(
    "counts observed epoch segments across host generations instead of taking the maximum epoch number",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const correlation = {
        scheme: "mcp-session-id",
        digest: "epoch-segment-parent",
        scope: "unknown" as const,
      }
      const inputs = [
        { hostRunID: "runtime-owner:host-a", observedEpoch: 1 },
        { hostRunID: "runtime-owner:host-a", observedEpoch: 1 },
        { hostRunID: "runtime-owner:host-a", observedEpoch: 2 },
        { hostRunID: "runtime-owner:host-b", observedEpoch: 1 },
        { hostRunID: "runtime-owner:host-b", observedEpoch: 1 },
      ] as const

      const rows = []
      for (const input of inputs) {
        rows.push(
          yield* activity.begin({
            correlation,
            ...input,
            plane: "augmentation",
            tool: "read",
          }),
        )
      }
      const summary = yield* inspection.get(rows[0]!.activityID)
      expect(summary?.call_count).toBe(5)
      expect(summary?.observed_epoch_count).toBe(3)
    }),
  )
})


describe("OxpActivity unattributed path (no fabricated Sessions)", () => {
  it.live(
    "beginUnattributed groups under oxpa_unattributed_<hostRunID> WITHOUT OxpCorrelationRef row and WITHOUT Session row",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const { db } = yield* Database.Service
      const started = yield* activity.beginUnattributed({
        hostRunID: "runtime-owner:host-unattributed",
        plane: "augmentation",
        tool: "read",
        startedAt: 42,
      })
      expect(String(started.activityID)).toBe("oxpa_unattributed_runtime-owner:host-unattributed")
      expect(started.activityCreated).toBe(true)
      const correlations = yield* db.select().from(OxpCorrelationRefTable).all().pipe(Effect.orDie)
      expect(correlations).toHaveLength(0)
      const sessions = yield* db.all<{ id: string }>(sql`SELECT id FROM session WHERE id = ${String(started.activityID)}`).pipe(Effect.orDie)
      expect(sessions).toHaveLength(0)
    }),
  )

  it.live(
    "keeps one host-run parent for repeated tool calls without inventing a correlation",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const { db } = yield* Database.Service
      const hostRunID = "runtime-owner:bounded-unattributed"
      const first = yield* activity.beginUnattributed({
        hostRunID, observedEpoch: 7, plane: "augmentation", tool: "read", startedAt: 100,
      })
      const second = yield* activity.beginUnattributed({
        hostRunID, observedEpoch: 7, plane: "augmentation", tool: "process", startedAt: 101,
      })
      const third = yield* activity.beginUnattributed({
        hostRunID, observedEpoch: 8, plane: "delegation", tool: "worker", startedAt: 102,
      })
      expect(first.activityCreated).toBe(true)
      expect(second.activityCreated).toBe(false)
      expect(third.activityCreated).toBe(false)
      expect(second.activityID).toBe(first.activityID)
      expect(third.activityID).toBe(first.activityID)
      expect(first.invocationID).not.toBe(second.invocationID)
      expect(second.invocationID).not.toBe(third.invocationID)
      const parent = yield* inspection.get(first.activityID)
      expect(parent?.call_count).toBe(3)
      expect(parent?.augmentation_calls).toBe(2)
      expect(parent?.delegation_calls).toBe(1)
      expect(parent?.observed_epoch_count).toBe(2)
      const invocations = yield* inspection.invocations({ activityID: first.activityID, limit: 10 })
      expect(invocations.items).toHaveLength(3)
      expect(yield* db.select().from(OxpCorrelationRefTable).all().pipe(Effect.orDie)).toHaveLength(0)
      const another = yield* activity.beginUnattributed({
        hostRunID: "runtime-owner:different-host", plane: "augmentation", tool: "read",
      })
      expect(another.activityID).not.toBe(first.activityID)
    }),
  )
})

describe("OxpActivity permanent history deletion cascade", () => {
  it.live(
    "deleteHistory removes event_sequence, oxp rows, and preserves archive semantics",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service
      const { db } = yield* Database.Service
      const { EventTable, EventSequenceTable } = yield* Effect.promise(() => import("../src/event/sql"))
      const { OxpHistoryRecorder } = yield* Effect.promise(() => import("../src/oxp-activity/history-recorder"))
      const events = yield* EventV2.Service
      const started = yield* activity.begin({
        correlation: { scheme: "mcp-session-id", digest: "cascade-parent", scope: "unknown" as const },
        hostRunID: "host-cascade",
        plane: "augmentation",
        tool: "read",
        detail: { args: { path: "src/index.ts" } },
      })
      yield* OxpHistoryRecorder.admit(events, {
        activityID: started.activityID,
        invocationID: started.invocationID,
        hostRunID: "host-cascade",
        plane: "augmentation",
        tool: "read",
        request: { path: "src/index.ts" },
        turnKind: "attributed",
      })
      yield* OxpHistoryRecorder.settle(events, {
        activityID: started.activityID,
        invocationID: started.invocationID,
        status: "success",
        outcome: { output: "ok" },
      })
      yield* activity.settle({ invocationID: started.invocationID, status: "success" })
      const eventsBefore = yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, String(started.activityID))).all().pipe(Effect.orDie)
      expect(eventsBefore.length).toBeGreaterThan(0)
      // Archive preserves history: flag only.
      expect(yield* activity.archive(started.activityID, true)).toBe(true)
      expect(yield* inspection.get(started.activityID)).toBeDefined()
      expect(yield* activity.archive(started.activityID, false)).toBe(true)
      expect(yield* activity.deleteHistory(started.activityID)).toBe(true)
      const eventsAfter = yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, String(started.activityID))).all().pipe(Effect.orDie)
      expect(eventsAfter).toHaveLength(0)
      const sequencesAfter = yield* db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, String(started.activityID))).all().pipe(Effect.orDie)
      expect(sequencesAfter).toHaveLength(0)
      expect(yield* inspection.get(started.activityID)).toBeUndefined()
      expect(yield* inspection.invocationDetail(started.invocationID)).toBeUndefined()
    }),
  )
})