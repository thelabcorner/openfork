/**
 * Regression coverage for the S0/default-off history publisher split.
 *
 * Normal OxpHistoryRecorder.admit/settle must remain the historical, uncapped
 * EventV2 producer: exact legacy object shape/order, shared request/outcome
 * references, no canonicalization, no digest, no deep clone, and no 1MiB cap.
 * The bounded canonical snapshot API is outbox-only and must keep rejecting
 * jumbo payloads.
 */
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { OxpParentActivityTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"
import {
  HistoryEnvelopeError,
  admittedData,
  buildAdmittedSnapshot,
  buildSettledSnapshot,
  settledData,
} from "../src/oxp-activity/history-envelope"
import { OxpHistoryRecorder } from "../src/oxp-activity/history-recorder"

const activityID = OxpActivity.ActivityID.make("oxpa_jumbo_parity")
const invocationID = OxpActivity.InvocationID.make("oxpi_jumbo_parity")
const KiB = 1024
const MiB = 1024 * KiB

const ADMITTED_KEYS = [
  "activityID",
  "invocationID",
  "hostRunID",
  "observedEpoch",
  "plane",
  "tool",
  "action",
  "rootID",
  "rootAlias",
  "request",
  "requestProvenance",
  "requestPayloadState",
  "truncated",
  "redacted",
  "mediaOmitted",
  "startedAt",
  "turnKind",
] as const

const SETTLED_KEYS = [
  "activityID",
  "invocationID",
  "status",
  "errorCode",
  "mutationAttempted",
  "mutationCommitted",
  "outcome",
  "outcomeProvenance",
  "outcomePayloadState",
  "truncated",
  "redacted",
  "mediaOmitted",
  "completedAt",
] as const

type PublishCall = {
  definition: { type: string }
  data: Record<string, unknown>
  options: { id?: string }
}

const spyEvents = () => {
  const calls: PublishCall[] = []
  const events = {
    publish: (definition: unknown, data: unknown, options: unknown) =>
      Effect.sync(() => {
        calls.push({
          definition: definition as PublishCall["definition"],
          data: data as PublishCall["data"],
          options: (options ?? {}) as PublishCall["options"],
        })
        return { durable: { seq: calls.length - 1 } } as never
      }),
  } as unknown as EventV2.Interface
  return { events, calls }
}

const admittedInput = (request: Record<string, unknown>) => ({
  activityID,
  invocationID,
  hostRunID: "host-jumbo",
  observedEpoch: 7,
  plane: "augmentation" as const,
  tool: "read",
  action: "read",
  rootID: "root-jumbo",
  rootAlias: "root",
  request,
  turnKind: "attributed" as const,
  truncated: true,
  redacted: false,
  mediaOmitted: true,
  startedAt: 1_700_000_000_000,
})

const settledInput = (outcome: Record<string, unknown>) => ({
  activityID,
  invocationID,
  status: "failed" as const,
  errorCode: "TOOL_ERROR",
  mutationAttempted: true,
  mutationCommitted: false,
  outcome,
  truncated: false,
  redacted: true,
  mediaOmitted: true,
  payloadState: "inline" as const,
  completedAt: 1_700_000_000_100,
})

const errorCode = (fn: () => unknown) => {
  try {
    fn()
    return undefined
  } catch (error) {
    return error instanceof HistoryEnvelopeError ? error.code : "UNKNOWN"
  }
}

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

const exactID = (value: string | undefined) => {
  expect(typeof value).toBe("string")
  expect(value!.startsWith("evt_")).toBe(true)
  expect(value!.length).toBeGreaterThan(4)
}

const sizes = [
  { label: "64KiB", bytes: 64 * KiB },
  { label: "1MiB", bytes: 1 * MiB },
  { label: "2MiB", bytes: 2 * MiB },
  { label: "16MiB", bytes: 16 * MiB },
] as const

describe("normal history publisher remains uncapped and non-canonical", () => {
  for (const size of sizes) {
    test(`admit preserves exact ${size.label} payload, order, provenance, time, and event ID`, async () => {
      const request = { blob: "x".repeat(size.bytes), tail: "END" }
      const input = admittedInput(request)
      const { events, calls } = spyEvents()
      const started = performance.now()
      await Effect.runPromise(OxpHistoryRecorder.admit(events, input))
      const elapsed = performance.now() - started

      expect(calls).toHaveLength(1)
      const call = calls[0]!
      expect(call.definition.type).toBe(OxpActivity.HistoryEvent.InvocationAdmitted.type)
      expect(Object.keys(call.data)).toEqual([...ADMITTED_KEYS])
      expect(call.data.activityID).toBe(activityID)
      expect(call.data.invocationID).toBe(invocationID)
      expect(call.data.hostRunID).toBe("host-jumbo")
      expect(call.data.observedEpoch).toBe(7)
      expect(call.data.plane).toBe("augmentation")
      expect(call.data.tool).toBe("read")
      expect(call.data.action).toBe("read")
      expect(call.data.rootID).toBe("root-jumbo")
      expect(call.data.rootAlias).toBe("root")
      expect(call.data.request).toBe(request)
      expect(call.data.requestProvenance).toBe("original")
      expect(call.data.requestPayloadState).toBe("inline")
      expect(call.data.truncated).toBe(true)
      expect(call.data.redacted).toBe(false)
      expect(call.data.mediaOmitted).toBe(true)
      expect(call.data.startedAt).toBe(input.startedAt)
      expect(call.data.turnKind).toBe("attributed")
      expect(Object.isFrozen(call.data)).toBe(false)
      expect(Object.isFrozen(request)).toBe(false)
      expect("canonicalBytes" in call.data).toBe(false)
      expect("canonicalText" in call.data).toBe(false)
      expect("digest" in call.data).toBe(false)
      expect("payloadDigest" in call.data).toBe(false)
      expect("bytes" in call.data).toBe(false)
      exactID(call.options.id)

      const encodeStarted = performance.now()
      const encoded = Schema.encodeUnknownSync(OxpActivity.HistoryEvent.InvocationAdmitted.data)(call.data)
      const encodeMs = performance.now() - encodeStarted
      const serializeStarted = performance.now()
      const serialized = JSON.stringify(encoded)
      const serializeMs = performance.now() - serializeStarted
      const reference = admittedData(input, input.startedAt)
      const referenceSerialized = JSON.stringify(Schema.encodeUnknownSync(OxpActivity.HistoryEvent.InvocationAdmitted.data)(reference))
      expect(createHash("sha256").update(serialized).digest("hex"))
        .toBe(createHash("sha256").update(referenceSerialized).digest("hex"))
      const blob = (call.data.request as { blob: string }).blob
      expect(blob.length).toBe(size.bytes)
      expect(blob.slice(0, 3)).toBe("xxx")
      expect(blob.slice(-3)).toBe("xxx")

      if (size.bytes === 16 * MiB) {
        // Diagnostic, not a p95 or installed-app claim. The spy publisher does
        // no storage work; the second number is the default producer's object
        // path, the third is the synchronous schema encode + JSON serialization.
        console.log(`[jumbo-history] 16MiB normal admit spy latency ${elapsed.toFixed(1)}ms, schema-encode ${encodeMs.toFixed(1)}ms, json-serialize ${serializeMs.toFixed(1)}ms`)
        expect(elapsed).toBeLessThan(2_000)
      }
    })
  }

  for (const size of sizes) {
    test(`settle preserves exact ${size.label} payload, order, provenance, time, and event ID`, async () => {
      const outcome = { blob: "y".repeat(size.bytes), tail: "END" }
      const input = settledInput(outcome)
      const { events, calls } = spyEvents()
      const started = performance.now()
      await Effect.runPromise(OxpHistoryRecorder.settle(events, input))
      const elapsed = performance.now() - started

      expect(calls).toHaveLength(1)
      const call = calls[0]!
      expect(call.definition.type).toBe(OxpActivity.HistoryEvent.InvocationSettled.type)
      expect(Object.keys(call.data)).toEqual([...SETTLED_KEYS])
      expect(call.data.activityID).toBe(activityID)
      expect(call.data.invocationID).toBe(invocationID)
      expect(call.data.status).toBe("failed")
      expect(call.data.errorCode).toBe("TOOL_ERROR")
      expect(call.data.mutationAttempted).toBe(true)
      expect(call.data.mutationCommitted).toBe(false)
      expect(call.data.outcome).toBe(outcome)
      expect(call.data.outcomeProvenance).toBe("original")
      expect(call.data.outcomePayloadState).toBe("inline")
      expect(call.data.truncated).toBe(false)
      expect(call.data.redacted).toBe(true)
      expect(call.data.mediaOmitted).toBe(true)
      expect(call.data.completedAt).toBe(input.completedAt)
      expect(Object.isFrozen(call.data)).toBe(false)
      expect(Object.isFrozen(outcome)).toBe(false)
      expect("canonicalBytes" in call.data).toBe(false)
      expect("digest" in call.data).toBe(false)
      exactID(call.options.id)

      const encodeStarted = performance.now()
      const encoded = Schema.encodeUnknownSync(OxpActivity.HistoryEvent.InvocationSettled.data)(call.data)
      const encodeMs = performance.now() - encodeStarted
      const serializeStarted = performance.now()
      const serialized = JSON.stringify(encoded)
      const serializeMs = performance.now() - serializeStarted
      const reference = settledData(input, input.completedAt)
      const referenceSerialized = JSON.stringify(Schema.encodeUnknownSync(OxpActivity.HistoryEvent.InvocationSettled.data)(reference))
      expect(createHash("sha256").update(serialized).digest("hex"))
        .toBe(createHash("sha256").update(referenceSerialized).digest("hex"))
      const blob = (call.data.outcome as { blob: string }).blob
      expect(blob.length).toBe(size.bytes)

      if (size.bytes === 16 * MiB) {
        console.log(`[jumbo-history] 16MiB normal settle spy latency ${elapsed.toFixed(1)}ms, schema-encode ${encodeMs.toFixed(1)}ms, json-serialize ${serializeMs.toFixed(1)}ms`)
        expect(elapsed).toBeLessThan(2_000)
      }
    })
  }

  test("bounded outbox snapshot still rejects 2MiB and 16MiB while accepting 64KiB", () => {
    const small = { blob: "x".repeat(64 * KiB) }
    const admittedSmall = buildAdmittedSnapshot(admittedInput(small), {
      eventID: EventV2.ID.create(),
      startedAt: 1,
    })
    expect(admittedSmall.bytes).toBeLessThanOrEqual(1 * MiB)
    const settledSmall = buildSettledSnapshot(settledInput(small), {
      eventID: EventV2.ID.create(),
      completedAt: 1,
    })
    expect(settledSmall.bytes).toBeLessThanOrEqual(1 * MiB)

    for (const bytes of [2 * MiB, 16 * MiB]) {
      const request = { blob: "x".repeat(bytes) }
      const admittedBig = admittedInput(request)
      const settledBig = settledInput({ blob: "y".repeat(bytes) })
      expect(errorCode(() => buildAdmittedSnapshot(admittedBig, { eventID: EventV2.ID.create(), startedAt: 1 }))).toBe("PAYLOAD_TOO_LARGE")
      expect(errorCode(() => buildSettledSnapshot(settledBig, { eventID: EventV2.ID.create(), completedAt: 1 }))).toBe("PAYLOAD_TOO_LARGE")
    }
  })

  test("normal publisher does not traverse or canonicalize request/outcome; snapshot builder does", async () => {
    const request: Record<string, unknown> = { blob: "x".repeat(64 * KiB) }
    const outcome: Record<string, unknown> = { blob: "y".repeat(64 * KiB) }
    Object.defineProperty(request, "booby", {
      enumerable: true,
      get() {
        throw new Error("normal publisher canonicalized the request")
      },
    })
    Object.defineProperty(outcome, "booby", {
      enumerable: true,
      get() {
        throw new Error("normal publisher canonicalized the outcome")
      },
    })
    const { events, calls } = spyEvents()
    await Effect.runPromise(OxpHistoryRecorder.admit(events, admittedInput(request)))
    await Effect.runPromise(OxpHistoryRecorder.settle(events, settledInput(outcome)))
    expect(calls).toHaveLength(2)
    expect(calls[0]!.data.request).toBe(request)
    expect(calls[1]!.data.outcome).toBe(outcome)
    expect("canonicalBytes" in calls[0]!.data).toBe(false)
    expect("digest" in calls[1]!.data).toBe(false)

    // The bounded outbox snapshot must traverse/canonicalize (or schema-encode)
    // the same hostile object and fail closed rather than silently accepting it.
    expect(errorCode(() => buildAdmittedSnapshot(admittedInput(request), {
      eventID: EventV2.ID.create(),
      startedAt: 1,
    }))).toBeDefined()
    expect(errorCode(() => buildSettledSnapshot(settledInput(outcome), {
      eventID: EventV2.ID.create(),
      completedAt: 1,
    }))).toBeDefined()
  })

  test("real EventV2 2MiB admit/settle round-trip preserves exact jumbo payload", async () => {
    const layer = AppNodeBuilder.build(
      LayerNode.group([Database.node, EventV2.node]),
      [[Database.node, Database.layerFromPath(":memory:")]],
    )
    const request = { blob: "R".repeat(2 * MiB), tail: "REQ-END" }
    const outcome = { blob: "S".repeat(2 * MiB), tail: "SET-END" }
    const originalRequest = { ...request }
    const originalOutcome = { ...outcome }
    const admitted = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* EventV2.Service
          const database = yield* Database.Service
          // The real event publisher requires a canonical invocation owner.
          // Establish that prerequisite without changing the jumbo payload shape.
          yield* database.db.insert(OxpParentActivityTable).values({
            id: activityID, first_seen_at: 1, last_seen_at: 1,
          }).run().pipe(Effect.orDie)
          yield* database.db.insert(OxpInvocationTable).values({
            id: invocationID, activity_id: activityID, host_run_id: "host-jumbo",
            plane: "augmentation", tool: "read", time_started: 1,
          }).run().pipe(Effect.orDie)
          yield* OxpHistoryRecorder.admit(events, admittedInput(request))
          yield* OxpHistoryRecorder.settle(events, settledInput(outcome))
          // Legacy ownership boundary: the producer shares the caller's
          // reference until publish encodes it. Mutating the source after the
          // Effect returns must not change the durable event bytes.
          request.blob = "MUTATED"
          outcome.blob = "MUTATED"
          const rows = yield* database.db.select().from(EventTable)
            .where(eq(EventTable.aggregate_id, String(activityID))).all().pipe(Effect.orDie)
          return yield* EventV2.rehydrateEvents(database.readDb, String(activityID), rows)
        }),
      ).pipe(Effect.provide(layer)),
    )

    const decode = (stored: unknown) => {
      if (typeof stored === "string") return JSON.parse(stored) as Record<string, unknown>
      if (stored instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(stored)) as Record<string, unknown>
      return stored as Record<string, unknown>
    }
    const admittedRow = admitted.find((row) => row.type.startsWith(OxpActivity.HistoryEvent.InvocationAdmitted.type))
    const settledRow = admitted.find((row) => row.type.startsWith(OxpActivity.HistoryEvent.InvocationSettled.type))
    expect(admittedRow).toBeDefined()
    expect(settledRow).toBeDefined()
    const admittedData = decode(admittedRow!.data)
    const settledData = decode(settledRow!.data)
    expect(admittedData.startedAt).toBe(1_700_000_000_000)
    expect(settledData.completedAt).toBe(1_700_000_000_100)
    const storedRequest = admittedData.request as { blob: string; tail: string }
    const storedOutcome = settledData.outcome as { blob: string; tail: string }
    expect(storedRequest).toEqual(originalRequest)
    expect(storedOutcome).toEqual(originalOutcome)
    expect(storedRequest.blob.length).toBe(2 * MiB)
    expect(storedOutcome.blob.length).toBe(2 * MiB)
    expect(sha256(storedRequest)).toBe(sha256(originalRequest))
    expect(sha256(storedOutcome)).toBe(sha256(originalOutcome))
  })
})
