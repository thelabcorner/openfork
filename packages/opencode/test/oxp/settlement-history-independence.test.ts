/**
 * Independent regression oracle for OXP settlement history independence.
 *
 * The real OXP dispatcher, recorder, Core activity owner, EventV2 publisher,
 * history projector, and disposable SQLite database are exercised together.
 * Only the capability leaf's known outcome and the precise recording faults
 * are injected. The leaf counter therefore observes actual dispatcher entry,
 * not a counter incremented beside a recorder-only call.
 *
 * This suite does not certify native/OFXP/ACP/MCP parity or production reload.
 * The optional activity row can remain running after its injected write
 * failure; the authoritative assertion is the durable terminal history event
 * and its settled pointer, not that stale observability status.
 */
import { afterAll, describe, expect } from "bun:test"
import { randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { and, eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { Global } from "@opencode-ai/core/global"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryPayloadTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivity as ActivityContract } from "@opencode-ai/schema/oxp-activity"
import { OxpActivityIdentity } from "@/oxp/activity-identity"
import { OxpActivityRecorder } from "@/oxp/activity-recorder"
import { OxpAdmissionDiagnostics } from "@/oxp/admission-diagnostics"
import { OxpAgentCatalog } from "@/oxp/agent-catalog"
import { OxpCapability } from "@/oxp/capability"
import { OxpConfig } from "@/oxp/config"
import { OxpError } from "@/oxp/error"
import { OxpMcpControl } from "@/oxp/mcp-control"
import { OxpModelCatalog } from "@/oxp/model-catalog"
import { OxpRequestControl } from "@/oxp/request-control"
import { OxpServer } from "@/oxp/server"
import { OxpSessionControl } from "@/oxp/session-control"
import { OxpSystemOneControl } from "@/oxp/system-one-control"
import { OxpWorkerControl } from "@/oxp/worker-control"
import { testEffect } from "../lib/effect"

type OptionalFault = "none" | "typed" | "defect" | "deadline" | "once-defect"
type PublisherFault = "none" | "first" | "both"
type Outcome = "success" | "committed" | "failure" | "cancelled-before" | "cancelled-after"

interface Scenario {
  readonly label: string
  readonly optional: OptionalFault
  readonly publisher: PublisherFault
  readonly outcome: Outcome
}

const suite = join(tmpdir(), `openfork-oxp-settlement-independent-${randomUUID()}`)
const originalOutput = "authoritative fixture outcome"
const originalFailure = "authoritative fixture failure"

afterAll(async () => {
  await rm(suite, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
})

const identity = Layer.mock(OxpActivityIdentity.Service)({
  pseudonymize: (correlation) => Effect.succeed({
    scheme: correlation.scheme,
    digest: "fixture:" + Buffer.from(correlation.scheme + "\0" + correlation.value).toString("base64url"),
    scope: correlation.scope,
  }),
})

function fixture(scenario: Scenario) {
  const state = {
    leafCalls: 0,
    optionalCalls: 0,
    historyAttempts: [] as Record<string, unknown>[],
  }
  const originalResult = Object.freeze({
    output: originalOutput,
    structured: Object.freeze({ fixture: scenario.label }),
    mutation: Object.freeze({
      attempted: scenario.outcome === "committed",
      committed: scenario.outcome === "committed",
    }),
  })
  const operationError = scenario.outcome === "failure"
    ? new OxpError.NotFound({ detail: originalFailure })
    : scenario.outcome === "cancelled-before" || scenario.outcome === "cancelled-after"
      ? new OxpError.Cancelled({
          detail: originalFailure,
          metadata: { committed: scenario.outcome === "cancelled-after" },
        })
      : undefined

  // Decorate the real implementation while retaining its real dependency graph.
  // No synthetic invocation IDs or fake Core begin operations are used.
  const activityNode = {
    ...OxpActivity.node,
    implementation: Layer.effect(
      OxpActivity.Service,
      Effect.gen(function* () {
        const original = yield* OxpActivity.Service
        const settle: OxpActivity.Interface["settle"] = (input) => Effect.suspend(() => {
          state.optionalCalls++
          if (scenario.optional === "typed") {
            // Deliberately exercise the typed failure channel at this boundary.
            return Effect.fail(new OxpError.DependencyUnavailable({ detail: "fixture optional typed failure" })) as never
          }
          if (scenario.optional === "defect" ||
            (scenario.optional === "once-defect" && state.optionalCalls === 1)) {
            return Effect.die(new Error("fixture optional settlement defect"))
          }
          if (scenario.optional === "deadline") {
            // The delay IS the fault under test, not a readiness synchronization.
            // Recorder's real 650ms deadline must cancel this before delegation.
            return Effect.sleep("2 seconds").pipe(Effect.andThen(original.settle(input)))
          }
          return original.settle(input)
        })
        return OxpActivity.Service.of({ ...original, settle })
      }),
    ).pipe(Layer.provide(OxpActivity.node.implementation! as Layer.Layer<OxpActivity.Service, unknown, Database.Service | EventV2.Service>)),
  }

  const eventNode = {
    ...EventV2.node,
    implementation: Layer.effect(
      EventV2.Service,
      Effect.gen(function* () {
        const original = yield* EventV2.Service
        const publish: EventV2.Interface["publish"] = (definition, data, options) => Effect.suspend(() => {
          if (definition.type === ActivityContract.HistoryEvent.InvocationSettled.type) {
            state.historyAttempts.push(data as Record<string, unknown>)
            if (scenario.publisher === "both" ||
              (scenario.publisher === "first" && state.historyAttempts.length === 1)) {
              // Reject BEFORE calling the real publisher; no unknown-commit
              // replay is introduced by the fixture's fallback intervention.
              return Effect.die(new Error("fixture canonical publisher rejection before commit"))
            }
          }
          return original.publish(definition, data, options)
        })
        return EventV2.Service.of({ ...original, publish })
      }),
    ).pipe(Layer.provide(EventV2.node.implementation! as ReturnType<typeof EventV2.layerWith>)),
  }

  const capability = Layer.mock(OxpCapability.Service)({
    execute: () => Effect.suspend(() => {
      state.leafCalls++
      return operationError ? Effect.fail(operationError) : Effect.succeed(originalResult)
    }),
  })

  const layer = AppNodeBuilder.build(
    LayerNode.group([
      CrossSpawnSpawner.node,
      Database.node,
      EventV2.node,
      OxpHistoryProjector.node,
      OxpActivity.node,
      OxpActivityRecorder.node,
      OxpConfig.node,
      OxpServer.node,
    ]),
    [
      [Database.node, Database.layerFromPath(join(suite, scenario.label, "fixture.sqlite"))],
      [Global.node, Global.layerWith({
        config: join(suite, scenario.label, "config"),
        state: join(suite, scenario.label, "state"),
      })],
      [OxpActivityIdentity.node, identity],
      [OxpActivity.node, activityNode],
      [EventV2.node, eventNode],
      [OxpCapability.node, capability],
      [OxpSessionControl.node, Layer.mock(OxpSessionControl.Service)({})],
      [OxpRequestControl.node, Layer.mock(OxpRequestControl.Service)({})],
      [OxpWorkerControl.node, Layer.mock(OxpWorkerControl.Service)({})],
      [OxpMcpControl.node, Layer.mock(OxpMcpControl.Service)({})],
      [OxpAgentCatalog.node, Layer.mock(OxpAgentCatalog.Service)({})],
      [OxpModelCatalog.node, Layer.mock(OxpModelCatalog.Service)({})],
      [OxpSystemOneControl.node, Layer.mock(OxpSystemOneControl.Service)({})],
    ],
  )
  return { it: testEffect(layer), state, originalResult, operationError }
}

const cases: readonly Scenario[] = [
  { label: "healthy-success", optional: "none", publisher: "none", outcome: "success" },
  { label: "typed-failure-success", optional: "typed", publisher: "none", outcome: "success" },
  { label: "defect-success", optional: "defect", publisher: "none", outcome: "success" },
  { label: "deadline-success", optional: "deadline", publisher: "none", outcome: "success" },
  { label: "defect-committed-success", optional: "defect", publisher: "none", outcome: "committed" },
  { label: "defect-known-failure", optional: "defect", publisher: "none", outcome: "failure" },
  { label: "defect-cancelled-before-commit", optional: "defect", publisher: "none", outcome: "cancelled-before" },
  { label: "defect-cancelled-after-commit", optional: "defect", publisher: "none", outcome: "cancelled-after" },
  { label: "defect-canonical-fallback", optional: "defect", publisher: "first", outcome: "success" },
  { label: "defect-both-canonical-attempts-fail", optional: "defect", publisher: "both", outcome: "success" },
  // Separate defect: these use a HEALTHY optional writer so the historical
  // fallback's omission of known mutation flags has an independent red oracle.
  { label: "fallback-preserves-committed-success", optional: "none", publisher: "first", outcome: "committed" },
  { label: "fallback-preserves-cancelled-after-commit", optional: "none", publisher: "first", outcome: "cancelled-after" },
]

describe("OXP canonical settlement survives optional activity failure", () => {
  for (const scenario of cases) {
    const { it, state, originalResult, operationError } = fixture(scenario)
    it.live(scenario.label, () => Effect.gen(function* () {
      const server = yield* OxpServer.Service
      const config = yield* OxpConfig.Service
      const database = yield* Database.Service
      yield* config.setEnabled(true)
      yield* config.setGrant({ read: true } as never)
      OxpAdmissionDiagnostics.reset()

      const executed = yield* Effect.promise(() =>
        server.execute("capability", { action: "list" }, undefined, new AbortController().signal),
      )
      const result = executed.result.structuredContent as {
        output?: string
        error?: { code: string; message: string }
        mutation?: { attempted: boolean; committed: boolean }
      }
      expect(state.leafCalls).toBe(1)
      expect(state.optionalCalls).toBe(1)
      expect(executed.result.isError === true).toBe(operationError !== undefined)
      if (operationError) {
        expect(result.error?.code).toBe(operationError._tag)
        expect(result.error?.message).toBe(originalFailure)
      } else {
        expect(result.output).toBe(originalOutput)
        expect(result.mutation).toEqual(originalResult.mutation)
      }

      const snapshot = OxpAdmissionDiagnostics.snapshot()
      expect(snapshot.counters.settleCalls).toBe(1)
      expect(snapshot.counters.settleFailure).toBe(scenario.optional === "none" ? 0 : 1)
      expect(snapshot.counters.beginFailure).toBe(0)
      expect(state.historyAttempts).toHaveLength(scenario.publisher === "none" ? 1 : 2)

      const invocations = yield* database.readDb.select().from(OxpInvocationTable).all().pipe(Effect.orDie)
      expect(invocations).toHaveLength(1)
      const invocation = invocations[0]!
      const pointer = yield* database.readDb.select().from(OxpHistoryPayloadTable)
        .where(eq(OxpHistoryPayloadTable.invocation_id, invocation.id)).get().pipe(Effect.orDie)
      expect(pointer).toBeDefined()
      expect(pointer!.activity_id).toBe(invocation.activity_id)
      expect(pointer!.admitted_seq).not.toBeNull()

      if (scenario.publisher === "both") {
        expect(pointer!.settled_seq).toBeNull()
        const settledRows = yield* database.readDb.select().from(EventTable)
          .where(and(
            eq(EventTable.aggregate_id, invocation.activity_id),
            eq(EventTable.type, EventV2.versionedType(ActivityContract.HistoryEvent.InvocationSettled.type, 1)),
          )).all().pipe(Effect.orDie)
        expect(settledRows).toHaveLength(0)
        expect(state.historyAttempts[1]!.outcomePayloadState).toBe("unavailable")
        return
      }

      expect(pointer!.settled_seq).not.toBeNull()
      const rows = yield* database.readDb.select().from(EventTable)
        .where(and(
          eq(EventTable.aggregate_id, invocation.activity_id),
          eq(EventTable.seq, pointer!.settled_seq!),
        )).all().pipe(Effect.orDie)
      expect(rows).toHaveLength(1)
      const hydrated = yield* EventV2.rehydrateEvents(database.readDb, invocation.activity_id, rows)
      const terminal = hydrated[0]!.data
      const status = scenario.outcome === "committed" ? "committed"
        : scenario.outcome === "failure" ? "failed"
        : scenario.outcome === "cancelled-before" ? "cancelled_before_commit"
        : scenario.outcome === "cancelled-after" ? "cancelled_after_commit"
        : "success"
      expect(terminal.invocationID).toBe(invocation.id)
      expect(terminal.activityID).toBe(invocation.activity_id)
      expect(terminal.status).toBe(status)
      expect(terminal.outcomeProvenance).toBe("original")
      expect(Number(terminal.completedAt)).toBeGreaterThan(0)

      if (scenario.publisher === "first") {
        expect(pointer!.outcome_state).toBe("unavailable")
        expect(terminal.outcomePayloadState).toBe("unavailable")
        expect(terminal.outcome).toEqual({})
        if (scenario.outcome === "committed" || scenario.outcome === "cancelled-after") {
          expect(terminal.mutationAttempted).toBe(true)
          expect(terminal.mutationCommitted).toBe(true)
          if (operationError) expect(terminal.errorCode).toBe(operationError._tag)
        }
      } else {
        const committed = scenario.outcome === "committed" || scenario.outcome === "cancelled-after"
        expect(pointer!.outcome_state).toBe("inline")
        expect(terminal.outcomePayloadState).toBe("inline")
        expect(terminal.mutationAttempted).toBe(committed)
        expect(terminal.mutationCommitted).toBe(committed)
        if (operationError) {
          expect(terminal.errorCode).toBe(operationError._tag)
          expect(terminal.outcome).toEqual({ error: { code: operationError._tag, message: originalFailure } })
        } else {
          expect(terminal.outcome).toMatchObject({
            projection: "captured-mcp-result/v1",
            output: originalOutput,
            structured: originalResult.structured,
            content: [{ type: "text", text: originalOutput }],
            structuredContent: { data: originalResult.structured },
            capture: { truncated: false, redacted: false },
          })
        }
      }
    }), { timeout: 30_000 })
  }

  const reuse = fixture({
    label: "reused-effect-counter-isolation",
    optional: "once-defect",
    publisher: "none",
    outcome: "success",
  })
  reuse.it.live("a reused recording Effect does not retain a prior optional failure flag", () =>
    Effect.gen(function* () {
      const recorder = yield* OxpActivityRecorder.Service
      const database = yield* Database.Service
      const input = { tool: "capability", args: { action: "list" } } as const
      const handle = yield* recorder.begin(input)
      expect(handle).toBeDefined()
      OxpAdmissionDiagnostics.reset()
      const recording = recorder.success(handle, input, reuse.originalResult)
      // Existing settleCalls is construction-scoped; this test preserves that
      // meaning while checking execution-local failure state.
      expect(OxpAdmissionDiagnostics.snapshot().counters.settleCalls).toBe(1)
      yield* recording
      expect(reuse.state.optionalCalls).toBe(1)
      expect(OxpAdmissionDiagnostics.snapshot().counters.settleFailure).toBe(1)
      const first = yield* database.readDb.select().from(OxpHistoryPayloadTable)
        .where(eq(OxpHistoryPayloadTable.invocation_id, handle!.invocationID)).get().pipe(Effect.orDie)
      expect(first!.settled_seq).not.toBeNull()

      yield* recording
      expect(reuse.state.optionalCalls).toBe(2)
      expect(OxpAdmissionDiagnostics.snapshot().counters.settleCalls).toBe(1)
      expect(OxpAdmissionDiagnostics.snapshot().counters.settleFailure).toBe(1)
      const after = yield* database.readDb.select().from(OxpHistoryPayloadTable)
        .where(eq(OxpHistoryPayloadTable.invocation_id, handle!.invocationID)).get().pipe(Effect.orDie)
      expect(after!.settled_seq).toBe(first!.settled_seq)
      // This direct-recorder reuse test makes no dispatcher-execution claim;
      // the cases above separately count the real dispatcher's injected leaf.
      expect(reuse.state.leafCalls).toBe(0)
    }), { timeout: 30_000 })
})
