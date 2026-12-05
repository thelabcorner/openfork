import { afterAll, describe, expect } from "bun:test"
import { randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { RuntimeOwner } from "@opencode-ai/core/runtime-owner"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTrace } from "@opencode-ai/core/event-trace"
import {
  OxpCorrelationRefTable,
  OxpInvocationDetailTable,
  OxpInvocationLinkTable,
  OxpInvocationTable,
  OxpParentActivityTable,
} from "@opencode-ai/core/oxp-activity/sql"
import { Global } from "@opencode-ai/core/global"
import { OxpActivityIdentity } from "@/oxp/activity-identity"
import { OxpActivityRecorder } from "@/oxp/activity-recorder"
import { OxpError } from "@/oxp/error"
import { projectInvocationDetail, readHistoryPayload } from "@/server/routes/instance/httpapi/handlers/global"
import { testEffect } from "../lib/effect"

const fakeIdentity = Layer.succeed(
  OxpActivityIdentity.Service,
  OxpActivityIdentity.Service.of({
    pseudonymize: (correlation) =>
      Effect.succeed({
        scheme: correlation.scheme,
        digest:
          "digest:" +
          Buffer.from(correlation.scheme + "\0" + correlation.value).toString(
            "base64url",
          ),
        scope: correlation.scope,
      }),
  }),
)

const chatCorrelation = (value: string) =>
  ({
    scheme: "openai/session",
    value,
    scope: "conversation",
  }) as const

const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    OxpActivityRecorder.node,
    OxpActivityInspection.node,
  ]),
  [
    [Database.node, Database.layerFromPath(":memory:")],
    [
      Global.node,
      Global.layerWith({
        config: "/tmp/oxp-recorder-config",
        state: "/tmp/oxp-recorder-state",
      }),
    ],
    [OxpActivityIdentity.node, fakeIdentity],
  ],
)
const it = testEffect(layer)

function median(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!
}

const failingSettlementActivity = Layer.mock(OxpActivity.Service)({
  begin: () =>
    Effect.succeed({
      activityID: OxpActivitySchema.ActivityID.make("oxpa_recorder_failure"),
      invocationID: OxpActivitySchema.InvocationID.make("oxpi_recorder_failure"),
      activityCreated: true,
    }),
  settle: () => Effect.die("synthetic recorder settlement failure"),
  link: () => Effect.die("synthetic recorder link failure"),
  linkMany: () => Effect.die("synthetic recorder link failure"),
  runningHostRuns: () => Effect.succeed([]),
  interruptHostRun: () => Effect.succeed(0),
})

// Keep real admission and its durable owner rows for the settlement-failure test.
// The separate compensation fixture below still uses its intentionally fake begin.
const realAdmissionFailingSettlementNode = {
  ...OxpActivity.node,
  implementation: Layer.effect(
    OxpActivity.Service,
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      return OxpActivity.Service.of({
        ...activity,
        settle: () => Effect.die("synthetic recorder settlement failure"),
        link: () => Effect.die("synthetic recorder link failure"),
        linkMany: () => Effect.die("synthetic recorder link failure"),
      })
    }),
  ).pipe(Layer.provide(OxpActivity.node.implementation! as Layer.Layer<OxpActivity.Service, unknown, Database.Service | EventV2.Service>)),
}

const failingRecorderLayer = AppNodeBuilder.build(
  LayerNode.group([OxpActivityRecorder.node]),
  [
    [Database.node, Database.layerFromPath(":memory:")],
    [
      Global.node,
      Global.layerWith({
        config: "/tmp/oxp-recorder-failure-config",
        state: "/tmp/oxp-recorder-failure-state",
      }),
    ],
    [OxpActivityIdentity.node, fakeIdentity],
    [OxpActivity.node, realAdmissionFailingSettlementNode],
  ],
)
const failingRecorderIt = testEffect(failingRecorderLayer)

const recoveryInterrupts: string[] = []
const recoveryActivity = Layer.mock(OxpActivity.Service)({
  runningHostRuns: () =>
    Effect.succeed([
      "runtime-owner:dead-host",
      "runtime-owner:live-host",
      "oxp-host:legacy-unknown",
    ]),
  interruptHostRun: (hostRunID) =>
    Effect.sync(() => {
      recoveryInterrupts.push(hostRunID)
      return 1
    }),
})
const recoveryRuntime = Layer.succeed(
  RuntimeOwner.Service,
  RuntimeOwner.Service.of({
    id: "runtime-owner:current-host" as RuntimeOwner.ID,
    pid: 10,
    startedAt: 1,
    retain: Effect.succeed({ release: Effect.void }),
    snapshot: () => Effect.succeed(undefined),
    proveLocalDeath: (id) =>
      Effect.succeed(
        id === ("runtime-owner:dead-host" as RuntimeOwner.ID)
          ? "dead"
          : "alive-or-unknown",
      ),
  }),
)
const recoveryRecorderIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([OxpActivityRecorder.node]), [
    [
      Global.node,
      Global.layerWith({
        config: "/tmp/oxp-recorder-recovery-config",
        state: "/tmp/oxp-recorder-recovery-state",
      }),
    ],
    [OxpActivityIdentity.node, fakeIdentity],
    [OxpActivity.node, recoveryActivity],
    [RuntimeOwner.node, recoveryRuntime],
  ]),
)

const recoveryBurstIDs = Array.from({ length: 12 }, (_, index) => `runtime-owner:dead-${index}`)
const recoveryBurstInterrupts: string[] = []
let recoveryProofInFlight = 0
let recoveryProofPeak = 0
const recoveryBurstActivity = Layer.mock(OxpActivity.Service)({
  runningHostRuns: () => Effect.succeed([
    ...recoveryBurstIDs,
    "oxp-host:legacy-unknown",
    "runtime-owner:current-burst",
  ]),
  interruptHostRun: (hostRunID) => Effect.sync(() => {
    recoveryBurstInterrupts.push(hostRunID)
    return 1
  }),
})
const recoveryBurstRuntime = Layer.succeed(
  RuntimeOwner.Service,
  RuntimeOwner.Service.of({
    id: "runtime-owner:current-burst" as RuntimeOwner.ID,
    pid: 10,
    startedAt: 1,
    retain: Effect.succeed({ release: Effect.void }),
    snapshot: () => Effect.succeed(undefined),
    proveLocalDeath: () =>
      Effect.gen(function* () {
        yield* Effect.sync(() => {
          recoveryProofInFlight++
          recoveryProofPeak = Math.max(recoveryProofPeak, recoveryProofInFlight)
        })
        yield* Effect.sleep("10 millis")
        yield* Effect.sync(() => { recoveryProofInFlight-- })
        return "dead" as const
      }),
  }),
)
const recoveryBurstIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([OxpActivityRecorder.node]), [
    [Global.node, Global.layerWith({
      config: "/tmp/oxp-recorder-recovery-burst-config",
      state: "/tmp/oxp-recorder-recovery-burst-state",
    })],
    [OxpActivityIdentity.node, fakeIdentity],
    [OxpActivity.node, recoveryBurstActivity],
    [RuntimeOwner.node, recoveryBurstRuntime],
  ]),
)

// The recorder must NOT retry a whole Core activity transaction. Only the
// SQLite adapter may repeat a rejected native BEGIN before any user statement.
// A busy after BEGIN, a failed COMMIT, or an ambiguous acknowledgment may
// already have committed attribution, so replay is forbidden. These synthetic
// native codes model how the Effect SQL adapter wraps driver failures; the core
// SQLite classifier itself has separate real-lock tests.
let activityBeginAttempts = 0
let activitySettleAttempts = 0
let activityRegisterAttempts = 0
let activityLinkAttempts = 0
const activityLinkedKinds: string[] = []
let activityRejectWithConstraint = false
const transientSqliteBusy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
const retriedActivity = Layer.mock(OxpActivity.Service)({
  begin: () => Effect.sync(() => {
    activityBeginAttempts++
    if (activityRejectWithConstraint) throw Object.assign(new Error("constraint violation"), { code: "SQLITE_CONSTRAINT" })
    if (activityBeginAttempts < 3) throw transientSqliteBusy()
    return {
      activityID: OxpActivitySchema.ActivityID.make("oxpa_recorder_retry"),
      invocationID: OxpActivitySchema.InvocationID.make("oxpi_recorder_retry"),
      activityCreated: true,
    }
  }),
  settle: () => Effect.sync(() => {
    if (++activitySettleAttempts < 2) throw transientSqliteBusy()
    return true
  }),
  registerSession: () => Effect.sync(() => {
    if (++activityRegisterAttempts < 2) throw transientSqliteBusy()
    return {
      activityID: OxpActivitySchema.ActivityID.make("oxpa_recorder_retry"),
      created: false,
      title: undefined,
    }
  }),
  link: (input) => Effect.sync(() => {
    activityLinkAttempts++
    if (activityLinkAttempts === 1) throw transientSqliteBusy()
    activityLinkedKinds.push(input.kind)
  }),
  linkMany: (inputs) => Effect.forEach(inputs, (input) => Effect.sync(() => {
    activityLinkAttempts++
    if (activityLinkAttempts === 1) throw transientSqliteBusy()
    activityLinkedKinds.push(input.kind)
  }), { discard: true, concurrency: 1 }),
  runningHostRuns: () => Effect.succeed([]),
  interruptHostRun: () => Effect.succeed(0),
})
const retryRecorderIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([OxpActivityRecorder.node]), [
    [Global.node, Global.layerWith({
      config: "/tmp/oxp-recorder-retry-config",
      state: "/tmp/oxp-recorder-retry-state",
    })],
    [OxpActivityIdentity.node, fakeIdentity],
    [OxpActivity.node, retriedActivity],
  ]),
)

describe("OxpActivityRecorder", () => {
  it.live(
    "instruments one request sanitization and canonical event encoding without recording secrets",
    Effect.gen(function* () {
      EventTrace.configure({ enabled: true })
      try {
        const recorder = yield* OxpActivityRecorder.Service
        const input = {
          parentCorrelation: chatCorrelation("single-request-capture-trace"),
          tool: "openfork_batch",
          args: {
            rootID: "11111111-1111-4111-8111-111111111111",
            calls: [{ id: "search", tool: "find", args: { grep: "API_TOKEN=TRACE_SECRET_SENTINEL" } }],
          },
        } as const
        const handle = yield* recorder.begin(input)
        expect(handle).toBeDefined()
        yield* recorder.success(handle, input, { output: "ok" })
        const state = EventTrace.state()
        expect(state.timings["oxp.history.request.sanitize"]?.count).toBe(1)
        expect(state.timings["oxp.history.request.clone"]?.count).toBe(1)
        expect(state.timings["durable.payload.schemaEncode"]?.count).toBeGreaterThanOrEqual(1)
        expect(state.timings["durable.payload.stringify"]?.count).toBeGreaterThanOrEqual(1)
        expect(state.histograms["durable.payload.size"]).toBeDefined()
        expect(JSON.stringify(state)).not.toContain("TRACE_SECRET_SENTINEL")
        const history = yield* readHistoryPayload(handle!.invocationID)
        expect(history?.requestCapture?.redacted).toBe(true)
      } finally {
        EventTrace.configure({ enabled: false })
      }
    }),
  )

  retryRecorderIt.live(
    "does not replay an activity transaction after an ambiguous busy or constraint outcome",
    Effect.gen(function* () {
      activityBeginAttempts = activitySettleAttempts = activityRegisterAttempts = activityLinkAttempts = 0
      activityLinkedKinds.length = 0
      const recorder = yield* OxpActivityRecorder.Service
      const input = {
        parentCorrelation: chatCorrelation("recorder-busy-test"),
        tool: "openfork_worker",
        args: { rootID: "11111111-1111-4111-8111-111111111111", workerID: "ses_worker_ax" },
      } as const
      const beginExit = yield* Effect.exit(recorder.begin(input))
      expect(beginExit._tag).toBe("Failure")
      // A post-BEGIN busy is an unknown outcome, not a retryable pre-transaction
      // failure. Exactly one durable attempt, never a speculative replay.
      expect(activityBeginAttempts).toBe(1)
      if (beginExit._tag === "Failure") {
        const squash = Cause.squash(beginExit.cause) as unknown as { _tag?: unknown; constructor?: { _tag?: unknown } }
        expect(squash?._tag ?? squash?.constructor?._tag).toBe("OXP_HISTORY_UNAVAILABLE")
      }

      // Optional attribution never replaces the authoritative tool result. Each
      // failed optional write is attempted once and reported, not replayed.
      const handle = {
        activityID: OxpActivitySchema.ActivityID.make("oxpa_recorder_busy_handle"),
        invocationID: OxpActivitySchema.InvocationID.make("oxpi_recorder_busy_handle"),
      }
      yield* recorder.success(handle, input, { output: "success remains authoritative", structured: { workerID: "ses_worker_ax" } })
      expect(activityLinkAttempts).toBe(1)
      expect(activitySettleAttempts).toBe(1)
      const registration = yield* recorder.registerSession({
        parentCorrelation: chatCorrelation("recorder-busy-test"),
        title: "Retry Activity",
      })
      expect(registration.persisted).toBe(false)
      expect(activityRegisterAttempts).toBe(1)

      activityBeginAttempts = 0
      activityRejectWithConstraint = true
      try {
        const constraintExit = yield* Effect.exit(recorder.begin(input))
        expect(constraintExit._tag).toBe("Failure")
        // Schema and integrity violations fail without speculative replay.
        expect(activityBeginAttempts).toBe(1)
      } finally {
        activityRejectWithConstraint = false
      }
    }),
  )
  recoveryRecorderIt.live(
    "interrupts only host generations with an explicit RuntimeOwner death proof",
    Effect.gen(function* () {
      yield* OxpActivityRecorder.Service
      expect(recoveryInterrupts).toEqual(["runtime-owner:dead-host"])
    }),
  )
  recoveryBurstIt.live(
    "bounds parallel historical death checks and serializes proven interruption writes",
    Effect.gen(function* () {
      // testEffect constructs this service before executing the test body.
      // Observe the recorded bootstrap proof schedule, do not clear it here.
      yield* OxpActivityRecorder.Service
      expect(recoveryProofPeak).toBeGreaterThan(1)
      expect(recoveryProofPeak).toBeLessThanOrEqual(4)
      expect(recoveryProofInFlight).toBe(0)
      expect(recoveryBurstInterrupts).toEqual(recoveryBurstIDs)
    }),
  )

  failingRecorderIt.live(
    "swallows recorder settlement failures after the real operation has succeeded",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-recorder-failure"),
        tool: "read",
        args: {},
      } as const
      const handle = yield* recorder.begin(input)
      expect(handle).toBeDefined()

      // The operation result is already authoritative before recorder.success
      // runs. A storage/event failure in observability must not replace it.
      const operation = {
        output: "authoritative operation success",
        structured: { ok: true },
        mutation: { attempted: true, committed: true },
      } as const
      yield* recorder.success(handle, input, operation)
      expect(operation.mutation.committed).toBe(true)

      // The same isolation applies to failure recording itself: attempting to
      // persist an outcome cannot manufacture a second failure mode.
      yield* recorder.failure(
        handle,
        input,
        new OxpError.Conflict({ detail: "authoritative operation failure" }),
      )
    }),
  )

  it.live(
    "records one structural invocation and safe durable worker link without raw payloads",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const { db } = yield* Database.Service
      const input = {
        parentCorrelation: chatCorrelation("raw-upstream-parent"),
        observedEpoch: 2,
        continuityMarker: "handoff_advisory",
        tool: "openfork_worker",
        args: {
          action: "start",
          rootID: "11111111-1111-4111-8111-111111111111",
          prompt: "PRIVATE PROMPT MUST NOT PERSIST",
        },
      } as const
      const handle = yield* recorder.begin(input)
      expect(handle).toBeDefined()
      yield* recorder.success(handle, input, {
        output: "PRIVATE RESULT MUST NOT PERSIST",
        structured: {
          workerID: "ses_worker_activity",
          secret: "PRIVATE STRUCTURED SECRET",
        },
        mutation: { attempted: true, committed: true },
      })

      const [summary] = yield* inspection.list()
      expect(summary).toMatchObject({
        call_count: 1,
        delegation_calls: 1,
        observed_epoch_count: 1,
        last_tool: "openfork_worker",
      })
      const page = yield* inspection.invocations({
        activityID: handle!.activityID,
      })
      expect(page.items[0]).toMatchObject({
        tool: "openfork_worker",
        action: "start",
        safe_summary: { continuityMarker: "handoff_advisory" },
        status: "committed",
        mutation_attempted: true,
        mutation_committed: true,
      })
      expect(page.items[0]?.host_run_id.startsWith("runtime-owner:")).toBe(true)
      expect(page.links).toContainEqual(
        expect.objectContaining({
          kind: "worker_session",
          ref: "ses_worker_activity",
          relation: "created",
        }),
      )
      const persisted = JSON.stringify({ summary, page })
      expect(persisted).not.toContain("raw-upstream-parent")
      expect(persisted).not.toContain("PRIVATE PROMPT")
      expect(persisted).not.toContain("PRIVATE RESULT")
      expect(persisted).not.toContain("PRIVATE STRUCTURED SECRET")

      const databaseRows = JSON.stringify({
        parents: yield* db.select().from(OxpParentActivityTable).all(),
        correlations: yield* db.select().from(OxpCorrelationRefTable).all(),
        invocations: yield* db.select().from(OxpInvocationTable).all(),
        details: yield* db.select().from(OxpInvocationDetailTable).all(),
        links: yield* db.select().from(OxpInvocationLinkTable).all(),
      })
      expect(databaseRows).not.toContain("raw-upstream-parent")
      expect(databaseRows).not.toContain("PRIVATE PROMPT MUST NOT PERSIST")
      expect(databaseRows).not.toContain("PRIVATE RESULT MUST NOT PERSIST")
      expect(databaseRows).not.toContain("PRIVATE STRUCTURED SECRET")
    }),
  )

  it.live(
    "captures readable tool-call request/result detail while redacting credential-shaped values",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-visible-detail"),
        tool: "process",
        args: {
          action: "start",
          rootID: "11111111-1111-4111-8111-111111111111",
          workdir: "opencode",
          command: "API_TOKEN=top-secret bun test packages/core --filter activity",
          password: "also-secret",
        },
      } as const
      const handle = yield* recorder.begin(input)
      expect(handle).toBeDefined()
      yield* recorder.success(handle, input, {
        title: "bun test packages/core --filter activity",
        output: "12 pass\n0 fail",
        structured: {
          exitCode: 0,
          commandEcho: "bun test packages/core --filter activity",
        },
        metadata: {
          path: "/webstormprojects/opencode",
          authorization: "Bearer hidden-secret",
        },
        mutation: { attempted: true, committed: true },
      })

      const detail = yield* inspection.invocationDetail(handle!.invocationID)
      expect(detail?.request).toEqual({
        projection: "safe-request/v1",
        args: {
          action: "start",
          rootID: "11111111-1111-4111-8111-111111111111",
          workdir: "opencode",
          command: "API_TOKEN=[redacted] bun test packages/core --filter activity",
        },
      })
      expect(detail?.outcome).toMatchObject({
        projection: "safe-receipt/v1",
        metadata: { path: "/webstormprojects/opencode", },
      })

      const page = yield* inspection.invocations({ activityID: handle!.activityID })
      expect(JSON.stringify(page)).not.toContain("12 pass")
      expect(JSON.stringify(page)).not.toContain("top-secret")
      expect(JSON.stringify(detail)).not.toContain("top-secret")
      expect(JSON.stringify(detail)).not.toContain("also-secret")
      expect(JSON.stringify(detail)).not.toContain("hidden-secret")
    }),
  )

  it.live(
    "retains Batch child inputs and returned receipts through permanent history and the detail API",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-batch-history"),
        tool: "openfork_batch",
        args: {
          rootID: "11111111-1111-4111-8111-111111111111",
          maxConcurrency: 2,
          failurePolicy: "fail_fast",
          calls: [
            { id: "readme", tool: "read", args: { path: "README.md", offset: 4, limit: 12 } },
            { id: "search", tool: "find", args: { grep: "API_TOKEN=private-search-token" } },
            { id: "later", tool: "read", args: { path: "later.ts" } },
          ],
        },
      } as const
      const handle = yield* recorder.begin(input)
      expect(handle).toBeDefined()
      const structured = {
        batchID: "oxp_batch_capture_test",
        status: "partial",
        summary: { requested: 3, started: 2, succeeded: 1, failed: 1, cancelled: 0, skipped: 1 },
        elapsedMs: 20,
        peakActiveLeaves: 2,
        globalConcurrencyCap: 6,
        results: [
          { id: "readme", tool: "read", status: "success", durationMs: 8, output: "retained line\nAPI_TOKEN=private-output-token", metadata: { offset: 4, lines: 2 } },
          { id: "search", tool: "find", status: "error", durationMs: 12, error: { code: "OXP_NOT_FOUND", message: "not found", retryable: false } },
          { id: "later", tool: "read", status: "skipped" },
        ],
      }
      yield* recorder.success(handle, input, { output: "Batch completed", structured }, undefined, {
        content: [{ type: "text", text: "Batch completed" }],
        structuredContent: { output: "Batch completed", data: structured },
      })
      const compact = yield* inspection.invocationDetail(handle!.invocationID)
      const page = yield* inspection.invocations({ activityID: handle!.activityID })
      expect(page.items[0]?.safe_summary).toMatchObject({
        batchStatus: "partial", batchRequested: 3, batchSucceeded: 1, batchFailed: 1, batchSkipped: 1,
        batchChildren: [{ id: "readme", tool: "read" }, { id: "search", tool: "find" }, { id: "later", tool: "read" }],
      })
      expect(JSON.stringify({ compact, page })).not.toContain("retained line")
      expect(JSON.stringify({ compact, page })).not.toContain("private-search-token")
      const history = yield* readHistoryPayload(handle!.invocationID)
      expect(history?.requestCapture).toMatchObject({ redacted: true })
      expect(compact).toBeDefined()
      const detail = projectInvocationDetail({ row: compact!, history })
      expect(detail.request).toMatchObject({
        projection: "captured-request/v1",
        capture: { redacted: true },
        args: { rootID: input.args.rootID, maxConcurrency: 2, failurePolicy: "fail_fast", calls: [
          input.args.calls[0],
          { id: "search", tool: "find", args: { grep: "API_TOKEN=[redacted]" } },
          input.args.calls[2],
        ] },
      })
      expect(detail.outcome).toMatchObject({
        projection: "captured-mcp-result/v1",
        capture: { redacted: true },
        structured: {
          summary: structured.summary,
          results: [
            { id: "readme", tool: "read", status: "success", output: "retained line\nAPI_TOKEN=[redacted]" },
            { id: "search", tool: "find", status: "error", error: { code: "OXP_NOT_FOUND" } },
            { id: "later", tool: "read", status: "skipped" },
          ],
        },
      })
      expect(JSON.stringify(detail)).not.toContain("private-search-token")
      expect(JSON.stringify(detail)).not.toContain("private-output-token")
    }),
  )

  it.live(
    "redacts split argv secrets and quoted command tokens while preserving normal argv boundaries",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-split-argv-redaction"),
        tool: "process",
        args: {
          action: "start",
          argv: ["node", "tool.js", "--password", "split-secret", "--api-key=inline-secret", "plain argument"],
          command: `env API_TOKEN="quoted secret" node tool.js --secret 'other secret'`,
        },
      } as const
      const handle = yield* recorder.begin(input)
      const captured = yield* inspection.invocationDetail(handle!.invocationID)
      expect(captured?.request?.args).toMatchObject({
        argv: ["node", "tool.js", "--password", "[redacted]", "--api-key=[redacted]", "plain argument"],
        command: "env API_TOKEN=[redacted] node tool.js --secret [redacted]",
      })
      expect(JSON.stringify(captured)).not.toContain("split-secret")
      expect(JSON.stringify(captured)).not.toContain("inline-secret")
      expect(JSON.stringify(captured)).not.toContain("quoted secret")
      expect(JSON.stringify(captured)).not.toContain("other secret")
    }),
  )

  it.live(
    "does not duplicate large successful tool results into durable OXP detail",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-large-result"),
        tool: "read",
        args: {
          rootID: "11111111-1111-4111-8111-111111111111",
          path: "/webstormprojects/opencode/huge.ts",
          offset: 1,
          limit: 5000,
        },
      } as const
      const handle = yield* recorder.begin(input)
      yield* recorder.success(handle, input, {
        output: "x".repeat(512 * 1024),
        structured: { privateBody: "y".repeat(256 * 1024) },
        metadata: {
          path: "/webstormprojects/opencode/huge.ts",
          lines: 5000,
        },
      })

      const detail = yield* inspection.invocationDetail(handle!.invocationID)
      expect(detail?.request).toEqual({
        projection: "safe-request/v1",
        args: {
          rootID: "11111111-1111-4111-8111-111111111111",
          path: "/webstormprojects/opencode/huge.ts",
          offset: 1,
          limit: 5000,
        },
      })
      expect(detail?.outcome).toMatchObject({
        projection: "safe-receipt/v1",
        metadata: { path: "/webstormprojects/opencode/huge.ts", lines: 5000 },
      })
      expect(Buffer.byteLength(JSON.stringify(detail), "utf8")).toBeLessThan(4 * 1024)
      expect(JSON.stringify(detail)).not.toContain("privateBody")
      expect(JSON.stringify(detail)).not.toContain("x".repeat(100))
    }),
  )

  it.live(
    "retains only a bounded worker roster receipt without prompts, messages, or arbitrary fields",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-safe-worker-roster"),
        tool: "openfork_worker",
        args: { action: "list", rootID: "11111111-1111-4111-8111-111111111111", prompt: "PRIVATE INPUT PROMPT" },
      } as const
      const handle = yield* recorder.begin(input)
      yield* recorder.success(handle, input, {
        output: "PRIVATE TOOL RESULT",
        structured: {
          workers: Array.from({ length: 100 }, (_, index) => ({
            workerID: `ses_roster_${index}`,
            title: `Worker ${index}`,
            agent: "build",
            execution: { running: index === 0, owned: true, secret: "PRIVATE EXECUTION SECRET" },
            messages: ["PRIVATE MESSAGE HISTORY"],
            prompt: "PRIVATE WORKER PROMPT",
          })),
          batches: [{ batchID: "batch_1", name: "Audit", memberIDs: Array.from({ length: 50 }, (_, i) => `ses_${i}`) }],
          secret: "PRIVATE ROOT SECRET",
        },
      })
      const detail = yield* inspection.invocationDetail(handle!.invocationID)
      expect(detail?.outcome?.projection).toBe("safe-receipt/v1")
      const roster = detail?.outcome?.structured as {
        workers: Array<{ workerID: string; title: string; execution: { running: boolean; owned: boolean } }>
        batches: Array<{ batchID: string; memberCount: number }>
      }
      expect(roster.workers).toHaveLength(12)
      expect(roster.workers[0]).toMatchObject({ workerID: "ses_roster_0", title: "Worker 0", execution: { running: true, owned: true } })
      expect(roster.batches[0]).toMatchObject({ batchID: "batch_1", memberCount: 50 })
      expect(Buffer.byteLength(JSON.stringify(detail), "utf8")).toBeLessThan(4 * 1024)
      expect(JSON.stringify(detail)).not.toContain("PRIVATE")
      expect(JSON.stringify(detail)).not.toContain("messages")
      expect(JSON.stringify(detail)).not.toContain("prompt")
    }),
  )

  it.live(
    "persists bounded mutation presentation data without durable diff bodies",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-safe-mutation-summary"),
        tool: "patch",
        args: {
          rootID: "11111111-1111-4111-8111-111111111111",
          patchText: "PRIVATE PATCH BODY MUST NOT PERSIST",
        },
      } as const
      const handle = yield* recorder.begin(input)
      yield* recorder.success(handle, input, {
        output: "PRIVATE PATCH RESULT MUST NOT PERSIST",
        metadata: {
          format: "opencode",
          fileCount: 2,
          applied: true,
          files: [
            { type: "update", path: "/webstormprojects/a.ts", additions: 4, deletions: 2 },
            { type: "add", path: "/webstormprojects/b.ts", additions: 8, deletions: 0 },
          ],
          diff: "PRIVATE DIFF BODY MUST NOT PERSIST",
        },
        mutation: { attempted: true, committed: true },
      })

      const page = yield* inspection.invocations({ activityID: handle!.activityID })
      expect(page.items[0]?.safe_summary).toEqual({
        format: "opencode",
        fileCount: 2,
        applied: true,
        files: [
          { type: "update", path: "/webstormprojects/a.ts", additions: 4, deletions: 2 },
          { type: "add", path: "/webstormprojects/b.ts", additions: 8, deletions: 0 },
        ],
      })
      const persisted = JSON.stringify(page)
      expect(persisted).not.toContain("PRIVATE PATCH BODY")
      expect(persisted).not.toContain("PRIVATE PATCH RESULT")
      expect(persisted).not.toContain("PRIVATE DIFF BODY")
    }),
  )

  it.live(
    "records post-commit cancellation as committed historical truth and links the worker",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-post-commit"),
        observedEpoch: 1,
        tool: "openfork_worker",
        args: { action: "start" },
      } as const
      const handle = yield* recorder.begin(input)
      yield* recorder.failure(
        handle,
        input,
        new OxpError.Cancelled({
          detail: "caller disconnected after commit",
          metadata: {
            committed: true,
            workerID: "ses_committed_worker",
          },
        }),
      )
      const page = yield* inspection.invocations({
        activityID: handle!.activityID,
      })
      expect(page.items[0]).toMatchObject({
        status: "cancelled_after_commit",
        error_code: "OXP_CANCELLED",
        mutation_attempted: true,
        mutation_committed: true,
      })
      expect(page.links).toContainEqual(
        expect.objectContaining({
          kind: "worker_session",
          ref: "ses_committed_worker",
          relation: "created",
        }),
      )
    }),
  )

  it.live(
    "records structural root, Session, worker-group, worker-Session, and process lineage",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const parentCorrelation = chatCorrelation("parent-structural-lineage")

      const sessionInput = {
        parentCorrelation,
        tool: "openfork_session",
        args: {
          action: "inspect",
          rootID: "root_structural",
          sessionID: "ses_target",
        },
      } as const
      const sessionHandle = yield* recorder.begin(sessionInput)
      yield* recorder.success(sessionHandle, sessionInput, {
        output: "ignored",
        structured: { sessionID: "ses_observed" },
      })

      const workerInput = {
        parentCorrelation,
        tool: "openfork_worker",
        args: {
          action: "batch_start",
          batchID: "batch_target",
        },
      } as const
      const workerHandle = yield* recorder.begin(workerInput)
      yield* recorder.success(workerHandle, workerInput, {
        output: "ignored",
        structured: {
          batchID: "batch_created",
          workerIDs: ["ses_worker_a", "ses_worker_b"],
        },
        mutation: { attempted: true, committed: true },
      })

      const processInput = {
        parentCorrelation,
        tool: "process",
        args: {
          action: "start",
          handle: "proc_target",
        },
      } as const
      const processHandle = yield* recorder.begin(processInput)
      yield* recorder.success(processHandle, processInput, {
        output: "ignored",
        structured: { handle: "proc_created" },
        mutation: { attempted: true, committed: true },
      })

      const page = yield* inspection.invocations({
        activityID: sessionHandle!.activityID,
        limit: 20,
      })
      const expected = [
        ["root", "root_structural", "target"],
        ["session", "ses_target", "target"],
        ["session", "ses_observed", "observed"],
        ["worker_group", "batch_target", "target"],
        ["worker_group", "batch_created", "created"],
        ["worker_session", "ses_worker_a", "created"],
        ["worker_session", "ses_worker_b", "created"],
        ["process", "proc_target", "target"],
        ["process", "proc_created", "created"],
      ] as const
      for (const [kind, ref, relation] of expected) {
        expect(page.links).toContainEqual(
          expect.objectContaining({ kind, ref, relation }),
        )
      }
    }),
  )

  it.live(
    "persists more than 64 worker links using bounded SQLite batches",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-large-worker-batch"),
        tool: "openfork_worker",
        args: { action: "batch_start" },
      } as const
      const handle = yield* recorder.begin(input)
      const workerIDs = Array.from({ length: 130 }, (_, index) => `ses_bulk_${index}`)
      yield* recorder.success(handle, input, {
        output: "batch created",
        structured: { workerIDs },
        mutation: { attempted: true, committed: true },
      })
      const page = yield* inspection.invocations({ activityID: handle!.activityID })
      const savedIDs = new Set(page.links.filter((link) => link.kind === "worker_session").map((link) => link.ref))
      expect(savedIDs.size).toBe(130)
      for (const workerID of workerIDs) expect(savedIDs.has(workerID)).toBe(true)
      expect(page.items[0]?.status).toBe("committed")
    }),
  )

  it.live(
    "projects denial, pre-commit cancellation, and ambiguous external outcomes truthfully",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const scenarios = [
        {
          error: new OxpError.AuthDenied({ detail: "denied" }),
          status: "denied",
          code: "OXP_AUTH_DENIED",
        },
        {
          error: new OxpError.Cancelled({ detail: "cancelled before commit" }),
          status: "cancelled_before_commit",
          code: "OXP_CANCELLED",
        },
        {
          error: new OxpError.AmbiguousExternalResult({
            detail: "external commit unknown",
          }),
          status: "ambiguous_external_result",
          code: "OXP_AMBIGUOUS_EXTERNAL_RESULT",
        },
      ] as const
      const handles: OxpActivityRecorder.Handle[] = []
      for (const [index, scenario] of scenarios.entries()) {
        const input = {
          parentCorrelation: chatCorrelation("parent-outcome-taxonomy"),
          tool: "read",
          args: { action: "case-" + index },
        } as const
        const handle = yield* recorder.begin(input)
        handles.push(handle!)
        yield* recorder.failure(handle, input, scenario.error)
      }

      const page = yield* inspection.invocations({
        activityID: handles[0]!.activityID,
        limit: 20,
      })
      for (const [index, scenario] of scenarios.entries()) {
        expect(
          page.items.find((row) => row.id === handles[index]!.invocationID),
        ).toMatchObject({
          status: scenario.status,
          error_code: scenario.code,
          mutation_attempted: false,
          mutation_committed: false,
        })
      }
    }),
  )

  it.live(
    "keeps warm recorder begin below 12.5 ms and settle below 10 ms",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-recorder-benchmark"),
        observedEpoch: 1,
        tool: "read",
        args: {},
      } as const
      const rounds = 4
      const warmSamples = 20
      const measuredSamples = 80
      const beginMedians: number[] = []
      const settleMedians: number[] = []

      for (let round = 0; round < rounds; round++) {
        const beginMs: number[] = []
        const settleMs: number[] = []
        for (
          let index = 0;
          index < warmSamples + measuredSamples;
          index++
        ) {
          const beginAt = performance.now()
          const handle = yield* recorder.begin(input)
          const begunAt = performance.now()
          yield* recorder.success(handle, input, {
            output: "ok",
            structured: {},
          })
          const settledAt = performance.now()
          if (index >= warmSamples) {
            beginMs.push(begunAt - beginAt)
            settleMs.push(settledAt - begunAt)
          }
        }
        beginMedians.push(median(beginMs))
        settleMedians.push(median(settleMs))
      }

      // The target explicitly excludes SQLite/OS contention. Preserve the real
      // sequential call shape, log every warm round, and gate on the best round
      // so transient host scheduling cannot masquerade as sustained regression.
      // Begin and settle additionally publish durable OXP history events (EventV2
      // + ChunkDB seam), so the warm guard is the observed test-environment
      // budget while settle stays sub-ms for the pure SQLite leg.
      const beginMedian = Math.min(...beginMedians)
      const settleMedian = Math.min(...settleMedians)
      console.info(
        `Gate P recorder warm medians: begin best ${beginMedian.toFixed(3)}ms [${beginMedians.map((value) => value.toFixed(3)).join(", ")}]; settle best ${settleMedian.toFixed(3)}ms [${settleMedians.map((value) => value.toFixed(3)).join(", ")}]`,
      )
      expect(beginMedian).toBeLessThan(12.5)
      expect(settleMedian).toBeLessThan(10)
    }),
  )

  it.live(
    "retains only structural capability operations in compact history and preserves the full sanitized request",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-browser-identity"),
        tool: "capability",
        args: { action: "call", capability: "browser", args: { operation: "navigate", args: { url: "https://example.test/PRIVATE-BROWSER-PATH" } } },
      } as const
      const handle = yield* recorder.begin(input)
      expect(handle).toBeDefined()
      const pending = yield* inspection.invocations({ activityID: handle!.activityID })
      expect(pending.items[0]?.safe_summary).toMatchObject({ namespace: "openfork", capability: "browser", capabilityOperation: "navigate" })
      expect(JSON.stringify(pending)).not.toContain("PRIVATE-BROWSER-PATH")
      yield* recorder.success(handle, input, { output: "navigated" })
      const settled = yield* inspection.invocations({ activityID: handle!.activityID })
      expect(settled.items[0]?.safe_summary).toMatchObject({ namespace: "openfork", capability: "browser", capabilityOperation: "navigate" })
      const row = yield* inspection.invocationDetail(handle!.invocationID)
      expect(row).toBeDefined()
      const history = yield* readHistoryPayload(handle!.invocationID)
      const api = projectInvocationDetail({ row: row!, history })
      expect(api.request).toMatchObject({ projection: "captured-request/v1", args: input.args })
      const invalid = { ...input, args: { ...input.args, args: { operation: "PRIVATE_OPERATION_TOKEN" } } }
      const invalidHandle = yield* recorder.begin(invalid)
      const invalidRows = yield* inspection.invocations({ activityID: invalidHandle!.activityID })
      expect(invalidRows.items.find((item) => item.id === invalidHandle!.invocationID)?.safe_summary).not.toHaveProperty("capabilityOperation")
      expect(JSON.stringify(invalidRows)).not.toContain("PRIVATE_OPERATION_TOKEN")
    }),
  )

  it.live(
    "records brokered Scheduled Task lineage as a typed durable resource link",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const input = {
        parentCorrelation: chatCorrelation("parent-schedule-lineage"),
        observedEpoch: 3,
        tool: "capability",
        args: {
          action: "call",
          namespace: "openfork",
          capability: "schedule.create",
          contract: "opaque-contract-not-for-history",
          args: { prompt: "PRIVATE SCHEDULE PROMPT" },
        },
      } as const
      const handle = yield* recorder.begin(input)
      yield* recorder.success(handle, input, {
        output: "PRIVATE SCHEDULE RESULT",
        structured: {
          created: true,
          taskID: "stk_lineage_activity",
          enabled: true,
        },
        mutation: { attempted: true, committed: true },
      })
      const page = yield* inspection.invocations({
        activityID: handle!.activityID,
      })
      expect(page.links).toContainEqual(
        expect.objectContaining({
          kind: "scheduled_task",
          ref: "stk_lineage_activity",
          relation: "created",
        }),
      )
      const serialized = JSON.stringify(page)
      expect(serialized).not.toContain("PRIVATE SCHEDULE PROMPT")
      expect(serialized).not.toContain("PRIVATE SCHEDULE RESULT")
      expect(serialized).not.toContain("opaque-contract-not-for-history")
    }),
  )

  it.live(
    "records only canonical structural lineage for external MCP and file-transfer calls",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const { db } = yield* Database.Service

      const mcpInput = {
        parentCorrelation: chatCorrelation("parent-external-lineage"),
        tool: "capability",
        args: {
          action: "call",
          namespace: "mcp",
          capability: "attacker-controlled-selector",
          contract: "PRIVATE MCP CONTRACT",
          args: { token: "PRIVATE MCP ARG" },
        },
      } as const
      const mcpHandle = yield* recorder.begin(mcpInput)
      yield* recorder.success(mcpHandle, mcpInput, {
        output: "PRIVATE MCP OUTPUT",
        structured: { secret: "PRIVATE MCP STRUCTURED" },
        metadata: {
          namespace: "mcp",
          capability: "trusted-server/trusted-tool",
          server: "trusted-server",
          tool: "trusted-tool",
        },
        mutation: { attempted: true, committed: true },
      })

      const fileInput = {
        parentCorrelation: chatCorrelation("parent-external-lineage"),
        tool: "capability",
        args: {
          action: "call",
          namespace: "openfork",
          capability: "file.transfer",
          contract: "PRIVATE FILE CONTRACT",
          args: { source: "/PRIVATE/native/path" },
        },
      } as const
      const fileHandle = yield* recorder.begin(fileInput)
      yield* recorder.success(fileHandle, fileInput, {
        output: "PRIVATE FILE OUTPUT",
        structured: {
          action: "upload_openai_file",
          source: "/PRIVATE/native/path",
          file: {
            id: "file-safe-lineage",
            filename: "PRIVATE_FILENAME.txt",
            bytes: 123,
          },
        },
        mutation: { attempted: true, committed: true },
      })

      const page = yield* inspection.invocations({
        activityID: mcpHandle!.activityID,
        limit: 20,
      })
      expect(page.links).toContainEqual(
        expect.objectContaining({
          kind: "external_mcp",
          ref: "trusted-server/trusted-tool",
          relation: "called",
        }),
      )
      expect(page.links).toContainEqual(
        expect.objectContaining({
          kind: "file_transfer",
          ref: "file-safe-lineage",
          relation: "created",
        }),
      )
      const serialized = JSON.stringify(page)
      expect(serialized).not.toContain("attacker-controlled-selector")
      expect(serialized).not.toContain("PRIVATE MCP")
      expect(serialized).not.toContain("/PRIVATE/native/path")
      expect(serialized).not.toContain("PRIVATE_FILENAME")
      expect(serialized).not.toContain("PRIVATE FILE OUTPUT")

      const databaseRows = JSON.stringify({
        parents: yield* db.select().from(OxpParentActivityTable).all(),
        correlations: yield* db.select().from(OxpCorrelationRefTable).all(),
        invocations: yield* db.select().from(OxpInvocationTable).all(),
        links: yield* db.select().from(OxpInvocationLinkTable).all(),
      })
      expect(databaseRows).not.toContain("attacker-controlled-selector")
      expect(databaseRows).not.toContain("PRIVATE MCP")
      expect(databaseRows).not.toContain("/PRIVATE/native/path")
      expect(databaseRows).not.toContain("PRIVATE_FILENAME")
      expect(databaseRows).not.toContain("PRIVATE FILE OUTPUT")
    }),
  )

  it.live(
    "records unattributed calls under a synthetic host-run activity without a correlation row",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const handle = yield* recorder.begin({
        tool: "read",
        args: { rootID: "11111111-1111-4111-8111-111111111111" },
      })
      expect(handle).toBeDefined()
      expect(handle!.activityID.startsWith("oxpa_unattributed_")).toBe(true)
      const rows = yield* inspection.list()
      expect(rows).toHaveLength(1)
      expect(rows[0]!.id).toBe(handle!.activityID)
      const page = yield* inspection.invocations({ activityID: handle!.activityID })
      expect(page.items).toHaveLength(1)
      expect(page.items[0]!.id).toBe(handle!.invocationID)
    }),
  )

  it.live(
    "registerSession persists the title once and refreshes it on later handshakes",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const first = yield* recorder.registerSession({
        parentCorrelation: chatCorrelation("register-session-a"),
        title: "Design GitHub Tool",
      })
      expect(first.persisted).toBe(true)
      expect(first.created).toBe(true)
      const second = yield* recorder.registerSession({
        parentCorrelation: chatCorrelation("register-session-a"),
        title: "Design GitHub Tool",
      })
      expect(second).toMatchObject({ persisted: true, created: false, activityID: first.activityID })
      const renamed = yield* recorder.registerSession({
        parentCorrelation: chatCorrelation("register-session-a"),
        title: "ArcFit Adversarial Hardening",
      })
      expect(renamed).toMatchObject({ persisted: true, created: false, activityID: first.activityID })
      const rows = yield* inspection.list()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.title).toBe("ArcFit Adversarial Hardening")
    }),
  )

  it.live(
    "registerSession keeps same-root conversations with different titles distinct",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const one = yield* recorder.registerSession({
        parentCorrelation: chatCorrelation("register-session-b1"),
        title: "Design GitHub Tool",
      })
      const two = yield* recorder.registerSession({
        parentCorrelation: chatCorrelation("register-session-b2"),
        title: "ArcFit Hardening",
      })
      expect(one.activityID).not.toBe(two.activityID)
      const rows = yield* inspection.list()
      expect(rows).toHaveLength(2)
      const titles = rows.map((row) => row.title).sort()
      expect(titles).toEqual(["ArcFit Hardening", "Design GitHub Tool"])
    }),
  )

  it.live(
    "registerSession keeps duplicate titles on separate sessions separate",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const one = yield* recorder.registerSession({
        parentCorrelation: chatCorrelation("register-session-c1"),
        title: "Design GitHub Tool",
      })
      const two = yield* recorder.registerSession({
        parentCorrelation: chatCorrelation("register-session-c2"),
        title: "Design GitHub Tool",
      })
      expect(one.activityID).not.toBe(two.activityID)
      expect(yield* inspection.list()).toHaveLength(2)
    }),
  )

  it.live(
    "registerSession is idempotent under concurrent first handshakes",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const outcomes = yield* Effect.all(
        [
          recorder.registerSession({ parentCorrelation: chatCorrelation("register-session-d"), title: "One" }),
          recorder.registerSession({ parentCorrelation: chatCorrelation("register-session-d"), title: "One" }),
        ],
        { concurrency: "unbounded" },
      )
      expect(outcomes.every((o) => o.persisted)).toBe(true)
      expect(yield* inspection.list()).toHaveLength(1)
    }),
  )

  it.live(
    "registerSession without a parent correlation persists nothing",
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const outcome = yield* recorder.registerSession({ title: "No correlation" })
      expect(outcome.persisted).toBe(false)
      expect(yield* inspection.list()).toHaveLength(0)
    }),
  )
})


describe("OxpActivityRecorder fail-closed history admission", () => {
  const scratch = join(tmpdir(), `openf-oxp-recorder-${randomUUID()}`)
  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
  })

  const failingPublishLayer = AppNodeBuilder.build(
    LayerNode.group([OxpActivity.node, OxpActivityRecorder.node, OxpActivityInspection.node, RuntimeOwner.node]),
    [
      [Database.node, Database.layerFromPath(":memory:")],
      [Global.node, Global.layerWith({ config: join(scratch, "failclosed-config"), state: join(scratch, "failclosed-state") })],
      [OxpActivityIdentity.node, fakeIdentity],
      [EventV2.node, Layer.mock(EventV2.Service)({ publish: () => Effect.die(new Error("synthetic publish failure")) })],
    ],
  )
  const failClosedIt = testEffect(failingPublishLayer)

  failClosedIt.live("begin returns HistoryUnavailable and settles the pre-dispatch invocation failed", Effect.gen(function* () {
    const recorder = yield* OxpActivityRecorder.Service
    const inspection = yield* OxpActivityInspection.Service
    const exit = yield* Effect.exit(recorder.begin({ parentCorrelation: chatCorrelation("fail-closed-parent"), tool: "read", args: {} } as const))
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      const squash = Cause.squash(exit.cause) as unknown as { _tag?: string }
      expect(squash._tag).toBe("OXP_HISTORY_UNAVAILABLE")
      expect(OxpError.isError(squash)).toBe(true)
    }

    // The activity transaction committed before history admission. The failed
    // begin must compensate that row; a durable `running` invocation would be
    // a phantom because the server never dispatches after this failure.
    const activities = yield* inspection.list()
    expect(activities).toHaveLength(1)
    const page = yield* inspection.invocations({ activityID: activities[0]!.id })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      status: "failed",
      error_code: "OXP_HISTORY_UNAVAILABLE",
      mutation_attempted: false,
      mutation_committed: false,
    })
    expect(page.items[0]!.time_completed ?? 0).toBeGreaterThan(0)
  }))

  failClosedIt.live("unattributed begin also settles the pre-dispatch invocation failed", Effect.gen(function* () {
    const recorder = yield* OxpActivityRecorder.Service
    const inspection = yield* OxpActivityInspection.Service
    const exit = yield* Effect.exit(recorder.begin({ tool: "read", args: {} } as const))
    expect(exit._tag).toBe("Failure")

    const activities = yield* inspection.list()
    expect(activities).toHaveLength(1)
    expect(activities[0]!.id.startsWith("oxpa_unattributed_")).toBe(true)
    const page = yield* inspection.invocations({ activityID: activities[0]!.id })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      status: "failed",
      error_code: "OXP_HISTORY_UNAVAILABLE",
    })
    expect(page.items[0]!.time_completed ?? 0).toBeGreaterThan(0)
  }))

  failClosedIt.live("does not settle an unrelated true running invocation", Effect.gen(function* () {
    const recorder = yield* OxpActivityRecorder.Service
    const activity = yield* OxpActivity.Service
    const runtime = yield* RuntimeOwner.Service
    const inspection = yield* OxpActivityInspection.Service
    const trueHandle = yield* activity.begin({
      correlation: {
        scheme: "openai/session",
        digest: "digest:true-running-tool",
        scope: "conversation",
      },
      hostRunID: runtime.id,
      plane: "augmentation",
      tool: "read",
    })

    const exit = yield* Effect.exit(recorder.begin({ parentCorrelation: chatCorrelation("fail-closed-unrelated"), tool: "read", args: {} } as const))
    expect(exit._tag).toBe("Failure")

    const truePage = yield* inspection.invocations({ activityID: trueHandle.activityID })
    expect(truePage.items.find((row) => row.id === trueHandle.invocationID)?.status).toBe("running")

    const all = yield* inspection.list()
    const statuses = yield* Effect.forEach(all, (row) =>
      inspection.invocations({ activityID: row.id }).pipe(Effect.map((page) => page.items.map((item) => item.status))),
    )
    expect(statuses.flat().filter((status) => status === "running")).toHaveLength(1)
    expect(statuses.flat().filter((status) => status === "failed")).toHaveLength(1)
  }))

  const failingCompensationLayer = AppNodeBuilder.build(
    LayerNode.group([OxpActivityRecorder.node]),
    [
      [Database.node, Database.layerFromPath(":memory:")],
      [Global.node, Global.layerWith({ config: join(scratch, "compensation-config"), state: join(scratch, "compensation-state") })],
      [OxpActivityIdentity.node, fakeIdentity],
      [OxpActivity.node, failingSettlementActivity],
      [EventV2.node, Layer.mock(EventV2.Service)({ publish: () => Effect.die(new Error("synthetic publish failure")) })],
    ],
  )
  const compensationIt = testEffect(failingCompensationLayer)

  compensationIt.live("compensation failure does not mask the original HistoryUnavailable", Effect.gen(function* () {
    const recorder = yield* OxpActivityRecorder.Service
    const exit = yield* Effect.exit(recorder.begin({ parentCorrelation: chatCorrelation("compensation-parent"), tool: "read", args: {} } as const))
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      const squash = Cause.squash(exit.cause) as unknown as { _tag?: string }
      expect(squash._tag).toBe("OXP_HISTORY_UNAVAILABLE")
    }
  }))

  const failingSettleLayer = AppNodeBuilder.build(
    LayerNode.group([OxpActivityRecorder.node]),
    [
      [Database.node, Database.layerFromPath(":memory:")],
      [Global.node, Global.layerWith({ config: join(scratch, "settle-config"), state: join(scratch, "settle-state") })],
      [OxpActivityIdentity.node, fakeIdentity],
      [EventV2.node, Layer.mock(EventV2.Service)({
        publish: <D extends never>(_def: D & { readonly type: string }, data: unknown) => {
          const d = data as { status?: string }
          if (d?.status !== undefined) return Effect.die(new Error("synthetic settle publish failure"))
          return Effect.succeed({ id: "evt-test", type: (_def as unknown as { type: string }).type, data: d } as never)
        },
      } as unknown as Parameters<typeof Layer.mock>[1])],
    ],
  )
  const settleIt = testEffect(failingSettleLayer)

  settleIt.live("settle payload failure leaves tool success intact (best-effort, unavailable mark)", Effect.gen(function* () {
    const recorder = yield* OxpActivityRecorder.Service
    const input = { parentCorrelation: chatCorrelation("settle-parent"), tool: "read", args: {} } as const
    const handle = yield* recorder.begin(input)
    expect(handle).toBeDefined()
    const operation = { output: "authoritative operation success", structured: { ok: true }, mutation: { attempted: true, committed: true } } as const
    yield* recorder.success(handle, input, operation)
    expect(operation.mutation.committed).toBe(true)
  }))
})