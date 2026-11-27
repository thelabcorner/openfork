import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Cause, Effect, Exit } from "effect"
import { eq, sql } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { compressText } from "@opencode-ai/core/database/json-codec"
import { EventPayloadChunkTable, EventPayloadMetaTable, EventSequenceTable, EventTable, EventValueTable } from "@opencode-ai/core/event/sql"
import {
  OxpHistoryPayloadTable,
  OxpInvocationTable,
  OxpParentActivityTable,
} from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpActivity as OxpActivitySchema } from "@opencode-ai/schema/oxp-activity"
import { projectInvocationDetail, readHistoryPayload, resolveOxpInvocationDetailRow } from "../../src/server/routes/instance/httpapi/handlers/global"

const asRecord = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

const versionedTypeOf = (definition: {
  readonly type: string
  readonly durable?: { readonly version: number }
}) => {
  if (!definition.durable) throw new Error(`test event ${definition.type} is not durable`)
  return EventV2.versionedType(definition.type, definition.durable.version)
}

const admittedVersionedType = versionedTypeOf(OxpActivitySchema.HistoryEvent.InvocationAdmitted)

const failureText = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""

// Keep disposable databases under the repository-local ignored cache instead of
// the OS temp directory so Windows teardown and antivirus scanning are scoped.
const scratchRoot = join(
  process.cwd(),
  "node_modules",
  ".cache",
  "openfork-performance",
  "oxp-invocation-history",
)

const withDb = async <A>(body: (path: string) => Promise<A>) => {
  mkdirSync(scratchRoot, { recursive: true })
  const folder = mkdtempSync(join(scratchRoot, "run-"))
  try {
    return await body(join(folder, "events.db"))
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
}

const graph = (filename: string) =>
  AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node]), [
    [Database.node, Database.layerFromPath(filename)],
  ])

const insertInvocation = (
  activityID: ReturnType<typeof OxpActivitySchema.ActivityID.create>,
  invocationID: ReturnType<typeof OxpActivitySchema.InvocationID.create>,
  createParent = true,
) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    if (createParent) {
      yield* db
        .insert(OxpParentActivityTable)
        .values({ id: activityID, first_seen_at: 1, last_seen_at: 1 })
        .run()
        .pipe(Effect.orDie)
    }
    yield* db
      .insert(OxpInvocationTable)
      .values({
        id: invocationID,
        activity_id: activityID,
        host_run_id: "host-api-audit",
        plane: "augmentation",
        tool: "read",
        time_started: 1,
      })
      .run()
      .pipe(Effect.orDie)
  })

const admittedData = (
  activityID: ReturnType<typeof OxpActivitySchema.ActivityID.create>,
  invocationID: ReturnType<typeof OxpActivitySchema.InvocationID.create>,
  request: Record<string, unknown>,
) => ({
  activityID,
  invocationID,
  hostRunID: "host-api-audit",
  plane: "augmentation" as const,
  tool: "read",
  request,
  requestProvenance: "original" as const,
  requestPayloadState: "inline" as const,
  startedAt: 1,
  turnKind: "attributed" as const,
})

const settledData = (
  activityID: ReturnType<typeof OxpActivitySchema.ActivityID.create>,
  invocationID: ReturnType<typeof OxpActivitySchema.InvocationID.create>,
  outcome: Record<string, unknown>,
) => ({
  activityID,
  invocationID,
  status: "success" as const,
  outcome,
  outcomeProvenance: "original" as const,
  outcomePayloadState: "inline" as const,
  completedAt: 2,
})

const publishPair = (
  activityID: ReturnType<typeof OxpActivitySchema.ActivityID.create>,
  invocationID: ReturnType<typeof OxpActivitySchema.InvocationID.create>,
  request: Record<string, unknown>,
  outcome: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const admitted = yield* events.publish(
      OxpActivitySchema.HistoryEvent.InvocationAdmitted,
      admittedData(activityID, invocationID, request),
    )
    const settled = yield* events.publish(
      OxpActivitySchema.HistoryEvent.InvocationSettled,
      settledData(activityID, invocationID, outcome),
    )
    return {
      admitted: admitted.durable!.seq,
      settled: settled.durable!.seq,
    }
  })

const insertPointer = (
  activityID: ReturnType<typeof OxpActivitySchema.ActivityID.create>,
  invocationID: ReturnType<typeof OxpActivitySchema.InvocationID.create>,
  seqs: { admitted?: number; settled?: number },
) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(OxpHistoryPayloadTable)
      .values({
        invocation_id: invocationID,
        activity_id: activityID,
        ...(seqs.admitted === undefined ? {} : { admitted_seq: seqs.admitted }),
        ...(seqs.settled === undefined ? {} : { settled_seq: seqs.settled }),
      })
      .run()
      .pipe(Effect.orDie)
  })

const insertExternalValue = (
  activityID: ReturnType<typeof OxpActivitySchema.ActivityID.create>,
  valueID: string,
  declaredRawLen: number,
  recordedRawLen = declaredRawLen,
  seed = 0,
) =>
  Effect.gen(function* () {
    const json = JSON.stringify({ body: `seed-${seed}-` + "x".repeat(4096) })
    const frame = compressText(json)
    if (typeof frame === "string") throw new Error("expected a compressed event_value frame")
    const bytes = new Uint8Array(frame)
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(6, declaredRawLen, true)
    const { db } = yield* Database.Service
    yield* db
      .insert(EventValueTable)
      .values({
        aggregate_id: activityID,
        value_id: valueID,
        sha256: createHash("sha256").update(new TextEncoder().encode(json)).digest("hex"),
        raw_len: recordedRawLen,
        bytes,
        refs: 1,
        time_promoted: 1,
      })
      .run()
      .pipe(Effect.orDie)
  })

const deltaFrameMagic = (() => {
  const frame = compressText(JSON.stringify({ body: "x".repeat(4096) }))
  if (typeof frame === "string") throw new Error("expected a compressed frame")
  return new Uint8Array(frame.subarray(0, 4))
})()

const deltaFrame = (totalRawLen: number, baseValueID: string) => {
  const id = new TextEncoder().encode(baseValueID)
  const bytes = new Uint8Array(19 + id.byteLength)
  bytes.set(deltaFrameMagic, 0)
  bytes[4] = 5
  bytes[5] = 1
  const view = new DataView(bytes.buffer)
  view.setUint32(6, totalRawLen, true)
  view.setUint32(10, id.byteLength, true)
  bytes.set(id, 14)
  view.setUint32(14 + id.byteLength, 0, true)
  bytes[18 + id.byteLength] = 0
  return bytes
}

const insertStagedEventRow = (
  activityID: ReturnType<typeof OxpActivitySchema.ActivityID.create>,
  seq: number,
  type: string,
  payload: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const text = JSON.stringify(payload)
    const payloadID = createHash("sha256").update(text).digest("hex")
    const { db } = yield* Database.Service
    yield* db
      .insert(EventPayloadMetaTable)
      .values({ payload_id: payloadID, chunk_count: 1, refs: 1, time_touched: 1 })
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(EventPayloadChunkTable)
      .values({ payload_id: payloadID, chunk_index: 0, text, time_created: 1 })
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(EventSequenceTable)
      .values({ aggregate_id: activityID, seq })
      .onConflictDoUpdate({ target: EventSequenceTable.aggregate_id, set: { seq } })
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(EventTable)
      .values({
        id: EventV2.ID.create(),
        aggregate_id: activityID,
        seq,
        type,
        data: { $eventPayload: { id: payloadID, count: 1 } },
      })
      .run()
      .pipe(Effect.orDie)
  })

test("small versioned history is visible through exact event rehydration", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const seqs = yield* publishPair(
            activityID,
            invocationID,
            { path: "/small.txt", mode: "read" },
            { ok: true, bytes: 5 },
          )
          yield* insertPointer(activityID, invocationID, seqs)
          const { db } = yield* Database.Service
          const admittedRow = yield* db
            .select()
            .from(EventTable)
            .where(eq(EventTable.seq, seqs.admitted))
            .get()
            .pipe(Effect.orDie)
          expect(admittedRow?.type).toBe(admittedVersionedType)
          expect(yield* readHistoryPayload(invocationID)).toEqual({
            request: { path: "/small.txt", mode: "read" },
            outcome: { ok: true, bytes: 5 },
          })
          // Exact history is a read of durable OXP events; it must never
          // fabricate V1 Session/Message/Part rows.
          const counts = yield* db
            .all<{ table_name: string; count: number }>(sql`
              SELECT 'session' AS table_name, count(*) AS count FROM session
              UNION ALL SELECT 'message', count(*) FROM message
              UNION ALL SELECT 'part', count(*) FROM part
            `)
            .pipe(Effect.orDie)
          expect(counts.every((row) => row.count === 0)).toBe(true)
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("256KiB, 2MiB, and 16MiB original payloads survive versioned + external storage", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          for (const bytes of [256 * 1024 + 1, 2 * 1024 * 1024, 16 * 1024 * 1024]) {
            const activityID = OxpActivitySchema.ActivityID.create()
            const invocationID = OxpActivitySchema.InvocationID.create()
            yield* insertInvocation(activityID, invocationID)
            const body = "x".repeat(bytes)
            const seqs = yield* publishPair(
              activityID,
              invocationID,
              { path: "/jumbo.bin", body },
              { ok: true, body: body.slice(0, 64) },
            )
            yield* insertPointer(activityID, invocationID, seqs)
            const detail = yield* readHistoryPayload(invocationID)
            expect((detail?.request as { body?: string } | undefined)?.body).toBe(body)
            expect((detail?.outcome as { body?: string } | undefined)?.body).toBe(body.slice(0, 64))
          }
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("legacy/null pointer fallback uses the indexed versioned type query, not a whole-activity scan", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          yield* publishPair(
            activityID,
            invocationID,
            { path: "/fallback.txt" },
            { ok: true, source: "event" },
          )
          // No oxp_history_payload row: historical/pre-projector data must still
          // be visible through the bounded type-indexed fallback.
          expect(yield* readHistoryPayload(invocationID)).toEqual({
            request: { path: "/fallback.txt" },
            outcome: { ok: true, source: "event" },
          })

          const legacyActivity = OxpActivitySchema.ActivityID.create()
          const legacyInvocation = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(legacyActivity, legacyInvocation)
          // No durable event and no pointer: exact history returns undefined so
          // the existing safe/legacy detail path can be used.
          expect(yield* readHistoryPayload(legacyInvocation)).toBeUndefined()

          // A pointer may exist for the admission before the projectors have
          // observed settlement. The missing settled type must still be found
          // through the bounded type-indexed fallback.
          const partialActivity = OxpActivitySchema.ActivityID.create()
          const partialInvocation = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(partialActivity, partialInvocation)
          const partialSeqs = yield* publishPair(
            partialActivity,
            partialInvocation,
            { path: "/partial.txt" },
            { ok: true, source: "settled-event" },
          )
          yield* insertPointer(partialActivity, partialInvocation, { admitted: partialSeqs.admitted })
          expect(yield* readHistoryPayload(partialInvocation)).toEqual({
            request: { path: "/partial.txt" },
            outcome: { ok: true, source: "settled-event" },
          })
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("pointer identity is strict across invocations and missing/corrupt durable refs fail closed", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const first = OxpActivitySchema.InvocationID.create()
          const second = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, first)
          yield* insertInvocation(activityID, second, false)
          const firstSeqs = yield* publishPair(
            activityID,
            first,
            { path: "/first.txt" },
            { ok: true, value: "first" },
          )
          const secondSeqs = yield* publishPair(
            activityID,
            second,
            { path: "/second.txt" },
            { ok: true, value: "second" },
          )
          yield* insertPointer(activityID, first, firstSeqs)
          yield* insertPointer(activityID, second, secondSeqs)

          expect(yield* readHistoryPayload(second)).toEqual({
            request: { path: "/second.txt" },
            outcome: { ok: true, value: "second" },
          })

          const { db } = yield* Database.Service
          yield* db
            .update(OxpHistoryPayloadTable)
            .set({ admitted_seq: 999_999 })
            .where(eq(OxpHistoryPayloadTable.invocation_id, second))
            .run()
            .pipe(Effect.orDie)
          // A pointer to a missing durable event must fail, not silently fall
          // back to another invocation or legacy detail.
          expect(Exit.isFailure(yield* Effect.exit(readHistoryPayload(second)))).toBe(true)
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("corrupt external chunk fails closed instead of falling back", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const seqs = yield* publishPair(
            activityID,
            invocationID,
            { path: "/corrupt.bin", body: "z".repeat(300_000) },
            { ok: true },
          )
          yield* insertPointer(activityID, invocationID, seqs)

          const { db } = yield* Database.Service
          const admitted = yield* db
            .select()
            .from(EventTable)
            .where(eq(EventTable.seq, seqs.admitted))
            .get()
            .pipe(Effect.orDie)
          const ref = asRecord(admitted?.data)?.["$eventPayload"]
          const payloadID = typeof ref === "object" && ref !== null ? (ref as { id?: string }).id : undefined
          expect(payloadID).toBeString()
          yield* db
            .delete(EventPayloadChunkTable)
            .where(eq(EventPayloadChunkTable.payload_id, payloadID!))
            .run()
            .pipe(Effect.orDie)

          expect(Exit.isFailure(yield* Effect.exit(readHistoryPayload(invocationID)))).toBe(true)
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("fallback never hydrates unrelated progress events for the same activity", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          yield* publishPair(activityID, invocationID, { path: "/target.txt" }, { ok: true })

          // Malformed progress rows must not be selected by the bounded
          // admitted/settled type query. The old whole-activity scan would have
          // hydrated and failed on them.
          const { db } = yield* Database.Service
          yield* db
            .insert(EventSequenceTable)
            .values({ aggregate_id: activityID, seq: 5001 })
            .onConflictDoUpdate({ target: EventSequenceTable.aggregate_id, set: { seq: 5001 } })
            .run()
            .pipe(Effect.orDie)
          yield* db
            .run(sql`WITH RECURSIVE nums(n) AS (
                SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n < 4999
              )
              INSERT INTO event (id,aggregate_id,seq,type,data)
              SELECT printf('evt_oxp_history_bad_progress_%05d',n), ${activityID}, 2+n,
                ${EventV2.versionedType(OxpActivitySchema.HistoryEvent.InvocationProgress.type, 1)}, 'invalid-json'
              FROM nums`)
            .pipe(Effect.orDie)

          expect(yield* readHistoryPayload(invocationID)).toEqual({
            request: { path: "/target.txt" },
            outcome: { ok: true },
          })
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("legacy unversioned-type and pre-rehydration invocation filters cannot match durable rows", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const smallInvocation = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, smallInvocation)
          const smallSeqs = yield* publishPair(
            activityID,
            smallInvocation,
            { path: "/small-versioned.txt" },
            { ok: true },
          )

          const jumboInvocation = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, jumboInvocation, false)
          const body = "j".repeat(256 * 1024 + 1)
          const jumboSeqs = yield* publishPair(
            activityID,
            jumboInvocation,
            { path: "/jumbo-versioned.bin", body },
            { ok: true, body: body.slice(0, 8) },
          )

          const { db } = yield* Database.Service
          const smallRow = yield* db
            .select()
            .from(EventTable)
            .where(eq(EventTable.seq, smallSeqs.admitted))
            .get()
            .pipe(Effect.orDie)
          expect(smallRow?.type).toBe(admittedVersionedType)
          // The old reader compared the durable versioned type with this
          // unversioned schema string and therefore skipped every modern row.
          expect(smallRow?.type).not.toBe(OxpActivitySchema.HistoryEvent.InvocationAdmitted.type)

          const jumboRow = yield* db
            .select()
            .from(EventTable)
            .where(eq(EventTable.seq, jumboSeqs.admitted))
            .get()
            .pipe(Effect.orDie)
          const staged = asRecord(asRecord(jumboRow?.data)?.["$eventPayload"])
          expect(staged?.id).toBeString()
          // The old reader filtered data.invocationID before resolving the
          // staged ref, so a staged row could never satisfy its filter.
          expect(asRecord(jumboRow?.data)?.["invocationID"]).toBeUndefined()
          expect(yield* readHistoryPayload(jumboInvocation)).toEqual({
            request: { path: "/jumbo-versioned.bin", body },
            outcome: { ok: true, body: body.slice(0, 8) },
          })
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("pointerless duplicate admitted or settled events fail closed; verified pointers stay authoritative", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const duplicated = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, duplicated)
          const events = yield* EventV2.Service
          const firstAdmit = yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, duplicated, { path: "/first.txt" }),
          )
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, duplicated, { path: "/second.txt" }),
          )
          const firstSettle = yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationSettled,
            settledData(activityID, duplicated, { ok: true, value: "first" }),
          )
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationSettled,
            settledData(activityID, duplicated, { ok: true, value: "second" }),
          )

          // Two admitted and two settled events for one invocation are
          // ambiguous. Exact history must never silently pick the last one.
          const duplicatedExit = yield* Effect.exit(readHistoryPayload(duplicated))
          expect(failureText(duplicatedExit)).toContain("ambiguous admitted events")

          // A verified projector pointer selects one exact durable event pair.
          yield* insertPointer(activityID, duplicated, {
            admitted: firstAdmit.durable!.seq,
            settled: firstSettle.durable!.seq,
          })
          expect(yield* readHistoryPayload(duplicated)).toEqual({
            request: { path: "/first.txt" },
            outcome: { ok: true, value: "first" },
          })

          const duplicateSettled = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, duplicateSettled, false)
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, duplicateSettled, { path: "/settled.txt" }),
          )
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationSettled,
            settledData(activityID, duplicateSettled, { ok: true, attempt: 1 }),
          )
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationSettled,
            settledData(activityID, duplicateSettled, { ok: true, attempt: 2 }),
          )
          const duplicateSettledExit = yield* Effect.exit(readHistoryPayload(duplicateSettled))
          expect(failureText(duplicateSettledExit)).toContain("ambiguous settled events")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("pointerless fallback resolves exact events per invocation in a shared activity", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const first = OxpActivitySchema.InvocationID.create()
          const second = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, first)
          yield* insertInvocation(activityID, second, false)
          yield* publishPair(activityID, first, { path: "/one.txt" }, { ok: true, value: "one" })
          yield* publishPair(activityID, second, { path: "/two.txt" }, { ok: true, value: "two" })

          // No pointer rows exist, so both reads use the indexed versioned-type
          // fallback and must attribute each event by invocation identity.
          expect(yield* readHistoryPayload(first)).toEqual({
            request: { path: "/one.txt" },
            outcome: { ok: true, value: "one" },
          })
          expect(yield* readHistoryPayload(second)).toEqual({
            request: { path: "/two.txt" },
            outcome: { ok: true, value: "two" },
          })
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("16MiB request and 16MiB outcome stay exactly visible through a verified pointer", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const requestBody = "r".repeat(16 * 1024 * 1024)
          const outcomeBody = "o".repeat(16 * 1024 * 1024)
          const seqs = yield* publishPair(
            activityID,
            invocationID,
            { path: "/pair.bin", body: requestBody },
            { ok: true, body: outcomeBody },
          )
          yield* insertPointer(activityID, invocationID, seqs)
          const detail = yield* readHistoryPayload(invocationID)
          expect((detail?.request as { body?: string } | undefined)?.body).toBe(requestBody)
          expect((detail?.outcome as { body?: string } | undefined)?.body).toBe(outcomeBody)
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 180_000)

test("cumulative staged candidates over the byte budget fail closed before rehydration", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const target = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, target)
          const events = yield* EventV2.Service
          const body = "m".repeat(16 * 1024 * 1024)
          // Each 16MiB payload costs 65 chunks x 768KiB (the exact UTF-8 upper
          // bound) in the pre-rehydration estimate. Three candidates exceed the
          // 128MiB cumulative budget without materializing any of them.
          for (let index = 0; index < 3; index++) {
            yield* events.publish(
              OxpActivitySchema.HistoryEvent.InvocationAdmitted,
              admittedData(
                activityID,
                index === 0 ? target : OxpActivitySchema.InvocationID.create(),
                { path: `/budget-${index}.bin`, body },
              ),
            )
          }
          const budgetExit = yield* Effect.exit(readHistoryPayload(target))
          expect(failureText(budgetExit)).toContain("bounded byte budget")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 180_000)

test("candidate row cap rejects an oversized pointerless type-indexed set before decode", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const { db } = yield* Database.Service
          yield* db
            .insert(EventSequenceTable)
            .values({ aggregate_id: activityID, seq: 20_000 })
            .onConflictDoUpdate({ target: EventSequenceTable.aggregate_id, set: { seq: 20_000 } })
            .run()
            .pipe(Effect.orDie)
          // 4097 admitted rows exceed the 4096-row candidate cap. The rows are
          // valid JSON but not real history payloads: the cap must reject the
          // set before any identity check or rehydration.
          yield* db
            .run(sql`WITH RECURSIVE nums(n) AS (
                SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n < 4096
              )
              INSERT INTO event (id,aggregate_id,seq,type,data)
              SELECT printf('evt_oxp_history_cap_%05d',n), ${activityID}, 20001+n,
                ${admittedVersionedType}, '{}'
              FROM nums`)
            .pipe(Effect.orDie)
          const capExit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(capExit)).toContain("bounded candidate set")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("large inline candidates are budgeted page-by-page before full decode", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const target = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, target)
          const events = yield* EventV2.Service
          const body = "i".repeat(260_000)
          let firstSeq = 0
          // 600 inline admitted payloads (each just under the 256Ki staging
          // threshold) exceed the 128MiB cumulative budget. The reader must not
          // decode all 600 before budgeting; it pages the decoded set.
          for (let index = 0; index < 600; index++) {
            const admitted = yield* events.publish(
              OxpActivitySchema.HistoryEvent.InvocationAdmitted,
              admittedData(
                activityID,
                index === 0 ? target : OxpActivitySchema.InvocationID.create(),
                { body },
              ),
            )
            if (index === 0) firstSeq = admitted.durable!.seq
          }
          const { db } = yield* Database.Service
          // A malformed candidate in a later page would fail an all-at-once
          // SELECT with a JSON parse error. The paged reader must reject the
          // budget before it reaches (or decodes) this row.
          yield* db
            .insert(EventSequenceTable)
            .values({ aggregate_id: activityID, seq: 20_000 })
            .onConflictDoUpdate({ target: EventSequenceTable.aggregate_id, set: { seq: 20_000 } })
            .run()
            .pipe(Effect.orDie)
          yield* db
            .run(sql`INSERT INTO event (id,aggregate_id,seq,type,data)
              VALUES ('evt_oxp_history_inline_malformed', ${activityID}, 20000, ${admittedVersionedType}, 'invalid-json')`)
            .pipe(Effect.orDie)
          const firstRow = yield* db
            .select()
            .from(EventTable)
            .where(eq(EventTable.seq, firstSeq))
            .get()
            .pipe(Effect.orDie)
          const inline = asRecord(asRecord(firstRow?.data)?.request)
          expect(typeof inline?.body).toBe("string")
          const exit = yield* Effect.exit(readHistoryPayload(target))
          const text = failureText(exit)
          expect(text).toContain("bounded byte budget")
          expect(text).not.toContain("JSON Parse")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 240_000)

test("partial staged metadata cannot undercharge the byte budget", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const target = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, target)
          const events = yield* EventV2.Service
          const body = "c".repeat(16 * 1024 * 1024)
          for (let index = 0; index < 3; index++) {
            yield* events.publish(
              OxpActivitySchema.HistoryEvent.InvocationAdmitted,
              admittedData(
                activityID,
                index === 0 ? target : OxpActivitySchema.InvocationID.create(),
                { body },
              ),
            )
          }
          const { db } = yield* Database.Service
          // Simulate a partial/legacy lifecycle row: the stored ref count (65
          // chunks per 16MiB payload) must win over the corrupted meta count.
          yield* db
            .update(EventPayloadMetaTable)
            .set({ chunk_count: 1 })
            .run()
            .pipe(Effect.orDie)
          const exit = yield* Effect.exit(readHistoryPayload(target))
          expect(failureText(exit)).toContain("bounded byte budget")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 180_000)

test("external value metadata diverging from the stored representation fails closed", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const valueID = "val_cdb_header_mismatch"
          // Header declares 80MiB; the recorded raw_len is corrupt-low. The
          // canonical header/length divergence must fail closed before decode.
          yield* insertExternalValue(activityID, valueID, 80 * 1024 * 1024, 1, 0)
          const events = yield* EventV2.Service
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationAdmitted, {
            ...admittedData(activityID, invocationID, { $cdbRef: valueID }),
            tool: "t".repeat(300_000),
          })
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(exit)).toContain("metadata does not match the stored representation")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("cumulative external values below the per-value pre-cap are charged together", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const firstValue = "val_cdb_cumulative_a"
          const secondValue = "val_cdb_cumulative_b"
          yield* insertExternalValue(activityID, firstValue, 80 * 1024 * 1024, undefined, 1)
          yield* insertExternalValue(activityID, secondValue, 80 * 1024 * 1024, undefined, 2)
          const events = yield* EventV2.Service
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationAdmitted, {
            ...admittedData(activityID, invocationID, { $cdbRef: firstValue }),
            tool: "t".repeat(300_000),
          })
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationSettled, {
            ...settledData(activityID, invocationID, { $cdbRef: secondValue }),
            errorCode: "e".repeat(300_000),
          })
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(exit)).toContain("bounded byte budget")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("the exact cumulative budget boundary is enforced", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const valueID = "val_cdb_boundary"
          // The decoder admits exactly 128MiB; the staged envelope pushes the
          // cumulative estimate past the route budget.
          yield* insertExternalValue(activityID, valueID, 128 * 1024 * 1024, undefined, 3)
          const events = yield* EventV2.Service
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationAdmitted, {
            ...admittedData(activityID, invocationID, { $cdbRef: valueID }),
            tool: "t".repeat(300_000),
          })
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(exit)).toContain("bounded byte budget")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("a single external value above the per-value pre-cap is rejected by the canonical decoder", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const valueID = "val_cdb_pre_cap"
          yield* insertExternalValue(activityID, valueID, 129 * 1024 * 1024, undefined, 4)
          const events = yield* EventV2.Service
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationAdmitted, {
            ...admittedData(activityID, invocationID, { $cdbRef: valueID }),
            tool: "t".repeat(300_000),
          })
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(exit)).toContain("exceeds pre-cap")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("duplicate references to one external value are charged once", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const valueID = "val_cdb_dedup"
          yield* insertExternalValue(activityID, valueID, 80 * 1024 * 1024, undefined, 5)
          const events = yield* EventV2.Service
          // Two settled events reference the same external value. Both are
          // staged, and the unavailable outcome state prevents resolution, so
          // the only observable difference is whether the value was charged
          // once (proceed to ambiguity) or twice (trip the budget).
          const settle = (completedAt: number) =>
            events.publish(OxpActivitySchema.HistoryEvent.InvocationSettled, {
              ...settledData(activityID, invocationID, { $cdbRef: valueID }),
              outcomePayloadState: "unavailable" as const,
              errorCode: "e".repeat(300_000),
              completedAt,
            })
          yield* settle(1)
          yield* settle(2)
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          const text = failureText(exit)
          expect(text).toContain("ambiguous settled events")
          expect(text).not.toContain("bounded byte budget")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("divergent reference counts for one payload fail closed", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const target = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, target)
          const text = JSON.stringify({ body: "divergent" })
          const payloadID = createHash("sha256").update(text).digest("hex")
          const { db } = yield* Database.Service
          yield* db
            .insert(EventPayloadMetaTable)
            .values({ payload_id: payloadID, chunk_count: 1, refs: 1, time_touched: 1 })
            .run()
            .pipe(Effect.orDie)
          yield* db
            .insert(EventPayloadChunkTable)
            .values({ payload_id: payloadID, chunk_index: 0, text, time_created: 1 })
            .run()
            .pipe(Effect.orDie)
          yield* db
            .insert(EventSequenceTable)
            .values({ aggregate_id: activityID, seq: 2 })
            .onConflictDoUpdate({ target: EventSequenceTable.aggregate_id, set: { seq: 2 } })
            .run()
            .pipe(Effect.orDie)
          for (const [seq, count] of [[1, 1], [2, 2]] as const) {
            yield* db
              .insert(EventTable)
              .values({
                id: EventV2.ID.create(),
                aggregate_id: activityID,
                seq,
                type: admittedVersionedType,
                data: { $eventPayload: { id: payloadID, count } },
              })
              .run()
              .pipe(Effect.orDie)
          }
          // Core resolvePayloads skips later refs after the first resolved ID;
          // the reader must reject divergent counts before calling it.
          const exit = yield* Effect.exit(readHistoryPayload(target))
          expect(failureText(exit)).toContain("divergent reference counts")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("payloads beyond the bounded reference traversal fail closed", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const request = Object.fromEntries(
            Array.from({ length: 20_001 }, (_, index) => [`k${index}`, { [String(index)]: index }]),
          )
          const events = yield* EventV2.Service
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, invocationID, request),
          )
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(exit)).toContain("bounded reference traversal")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("v5 delta_ref base values are charged before decode", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const baseID = "val_delta_base"
          const childID = "val_delta_child"
          yield* insertExternalValue(activityID, baseID, 80 * 1024 * 1024, undefined, 6)
          const childBytes = deltaFrame(80 * 1024 * 1024, baseID)
          const { db } = yield* Database.Service
          yield* db
            .insert(EventValueTable)
            .values({
              aggregate_id: activityID,
              value_id: childID,
              sha256: createHash("sha256").update(childBytes).digest("hex"),
              raw_len: 80 * 1024 * 1024,
              bytes: childBytes,
              refs: 1,
              time_promoted: 1,
            })
            .run()
            .pipe(Effect.orDie)
          const events = yield* EventV2.Service
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationAdmitted, {
            ...admittedData(activityID, invocationID, { $cdbRef: childID }),
            tool: "t".repeat(300_000),
          })
          // Child 80MiB + hidden base 80MiB must both be charged; the base is
          // not present in the event JSON. Without base accounting the route
          // would proceed to decode both rows.
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(exit)).toContain("bounded byte budget")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("v5 delta_ref cycles fail closed", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const childID = "val_delta_cycle"
          const childBytes = deltaFrame(80 * 1024 * 1024, childID)
          const { db } = yield* Database.Service
          yield* db
            .insert(EventValueTable)
            .values({
              aggregate_id: activityID,
              value_id: childID,
              sha256: createHash("sha256").update(childBytes).digest("hex"),
              raw_len: 80 * 1024 * 1024,
              bytes: childBytes,
              refs: 1,
              time_promoted: 1,
            })
            .run()
            .pipe(Effect.orDie)
          const events = yield* EventV2.Service
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationAdmitted, {
            ...admittedData(activityID, invocationID, { $cdbRef: childID }),
            tool: "t".repeat(300_000),
          })
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(exit)).toContain("delta cycle")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("partial admitted pointer ignores unrelated settled fallback rows", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const target = OxpActivitySchema.InvocationID.create()
          const other = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, target)
          yield* insertInvocation(activityID, other, false)
          const events = yield* EventV2.Service
          // The unrelated settled event is a valid fallback candidate. It must
          // be skipped, not mistaken for a pointer identity mismatch.
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationSettled,
            settledData(activityID, other, { ok: true, value: "other" }),
          )
          const admitted = yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, target, { path: "/target" }),
          )
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationSettled,
            settledData(activityID, target, { ok: true, value: "target" }),
          )
          yield* insertPointer(activityID, target, { admitted: admitted.durable!.seq })
          expect(yield* readHistoryPayload(target)).toEqual({
            request: { path: "/target" },
            outcome: { ok: true, value: "target" },
          })
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("partial settled pointer ignores unrelated admitted fallback rows", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const target = OxpActivitySchema.InvocationID.create()
          const other = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, target)
          yield* insertInvocation(activityID, other, false)
          const events = yield* EventV2.Service
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, other, { path: "/other" }),
          )
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, target, { path: "/target" }),
          )
          const settled = yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationSettled,
            settledData(activityID, target, { ok: true, value: "target" }),
          )
          yield* insertPointer(activityID, target, { settled: settled.durable!.seq })
          expect(yield* readHistoryPayload(target)).toEqual({
            request: { path: "/target" },
            outcome: { ok: true, value: "target" },
          })
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("missing external value fails closed instead of using legacy fallback", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const events = yield* EventV2.Service
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, invocationID, { $cdbRef: "val_missing_direct" }),
          )
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(exit)).toContain("value is missing")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("missing v5 delta base fails closed before decode", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const childID = "val_delta_missing_base_child"
          const childBytes = deltaFrame(80 * 1024 * 1024, "val_delta_missing_base")
          const { db } = yield* Database.Service
          yield* db
            .insert(EventValueTable)
            .values({
              aggregate_id: activityID,
              value_id: childID,
              sha256: createHash("sha256").update(childBytes).digest("hex"),
              raw_len: 80 * 1024 * 1024,
              bytes: childBytes,
              refs: 1,
              time_promoted: 1,
            })
            .run()
            .pipe(Effect.orDie)
          const events = yield* EventV2.Service
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationAdmitted, {
            ...admittedData(activityID, invocationID, { $cdbRef: childID }),
            tool: "t".repeat(300_000),
          })
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          expect(failureText(exit)).toContain("delta base value is missing")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("staged top-level cdb ref is budgeted before rehydration", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const valueID = "val_staged_top_cdb"
          yield* insertExternalValue(activityID, valueID, 128 * 1024 * 1024, undefined, 10)
          yield* insertStagedEventRow(activityID, 1, admittedVersionedType, { $cdbRef: valueID })
          const exit = yield* Effect.exit(readHistoryPayload(invocationID))
          // The staged payload decodes to a whole-data $cdbRef. It must be
          // charged before rehydrateEvents can resolve the 128MiB value.
          expect(failureText(exit)).toContain("bounded byte budget")
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("raw JSON external value remains exactly visible", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const valueID = "val_raw_external"
          const rawObject = { path: "/raw", body: "r".repeat(32) }
          const raw = new TextEncoder().encode(JSON.stringify(rawObject))
          const { db } = yield* Database.Service
          yield* db
            .insert(EventValueTable)
            .values({
              aggregate_id: activityID,
              value_id: valueID,
              sha256: createHash("sha256").update(raw).digest("hex"),
              raw_len: raw.byteLength,
              bytes: raw,
              refs: 1,
              time_promoted: 1,
            })
            .run()
            .pipe(Effect.orDie)
          const events = yield* EventV2.Service
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationAdmitted, {
            ...admittedData(activityID, invocationID, { $cdbRef: valueID }),
            tool: "t".repeat(300_000),
          })
          expect(yield* readHistoryPayload(invocationID)).toEqual({
            request: rawObject,
            outcome: undefined,
          })
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("explicit unavailable outcome state uses the safe projection without resolving a missing ref", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const events = yield* EventV2.Service
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, invocationID, { path: "/safe" }),
          )
          yield* events.publish(OxpActivitySchema.HistoryEvent.InvocationSettled, {
            ...settledData(activityID, invocationID, { $cdbRef: "val_missing_unavailable" }),
            outcomePayloadState: "unavailable" as const,
          })
          expect(yield* readHistoryPayload(invocationID)).toEqual({
            request: { path: "/safe" },
            outcome: undefined,
          })
          const row = {
            invocation_id: invocationID,
            request: { source: "safe-request" },
            outcome: { source: "safe-outcome" },
          } as unknown as OxpActivityInspection.InvocationDetail
          expect(
            projectInvocationDetail({
              row,
              history: { request: { path: "/safe" }, outcome: undefined },
            }),
          ).toEqual({
            invocationID,
            request: { path: "/safe" },
            outcome: { source: "safe-outcome" },
          })
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }))

test("shared v5 delta base is charged once across children", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const baseID = "val_delta_shared_base"
          const childA = "val_delta_shared_a"
          const childB = "val_delta_shared_b"
          yield* insertExternalValue(activityID, baseID, 60 * 1024 * 1024, undefined, 11)
          const { db } = yield* Database.Service
          for (const [valueID, seed] of [[childA, 12], [childB, 13]] as const) {
            const bytes = deltaFrame(20 * 1024 * 1024, baseID)
            yield* db
              .insert(EventValueTable)
              .values({
                aggregate_id: activityID,
                value_id: valueID,
                sha256: createHash("sha256").update(bytes).update(String(seed)).digest("hex"),
                raw_len: 20 * 1024 * 1024,
                bytes,
                refs: 1,
                time_promoted: 1,
              })
              .run()
              .pipe(Effect.orDie)
          }
          // A synthetic staged event whose request is a plain record of refs:
          // identity is visible, but the main loop does not resolve nested refs.
          // The pre-scan must charge childA + childB + the shared base exactly
          // once; a second base charge would trip 128MiB.
          yield* insertStagedEventRow(activityID, 1, admittedVersionedType, {
            activityID,
            invocationID,
            hostRunID: "host-shared-base",
            plane: "augmentation",
            tool: "read",
            request: { a: { $cdbRef: childA }, b: { $cdbRef: childB }, base: { $cdbRef: baseID } },
            startedAt: 1,
          })
          expect(yield* readHistoryPayload(invocationID)).toEqual({
            request: { a: { $cdbRef: childA }, b: { $cdbRef: childB }, base: { $cdbRef: baseID } },
            outcome: undefined,
          })
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)

test("API detail projection prefers exact history, then legacy, then safe detail", () => {
  const row = {
    invocation_id: OxpActivitySchema.InvocationID.create(),
    request: { source: "safe" },
    outcome: { source: "safe" },
  } as unknown as OxpActivityInspection.InvocationDetail

  expect(
    projectInvocationDetail({
      row,
      history: { request: { source: "history-request" }, outcome: { source: "history-outcome" } },
      legacyRequest: { source: "legacy-request" },
      legacyOutcome: { source: "legacy-outcome" },
    }),
  ).toEqual({
    invocationID: row.invocation_id,
    request: { source: "history-request" },
    outcome: { source: "history-outcome" },
  })

  expect(
    projectInvocationDetail({
      row,
      legacyRequest: { source: "legacy-request" },
      legacyOutcome: { source: "legacy-outcome" },
    }),
  ).toEqual({
    invocationID: row.invocation_id,
    request: { source: "legacy-request" },
    outcome: { source: "legacy-outcome" },
  })

  expect(projectInvocationDetail({ row })).toEqual({
    invocationID: row.invocation_id,
    request: { source: "safe" },
    outcome: { source: "safe" },
  })
})
test("durable invocation detail remains accessible without optional legacy detail row", () =>
  withDb(async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activityID = OxpActivitySchema.ActivityID.create()
          const invocationID = OxpActivitySchema.InvocationID.create()
          yield* insertInvocation(activityID, invocationID)
          const { readDb } = yield* Database.Service
          const events = yield* EventV2.Service
          yield* events.publish(
            OxpActivitySchema.HistoryEvent.InvocationAdmitted,
            admittedData(activityID, invocationID, { sentinel: "permanent-without-legacy" }),
          )
          const row = yield* resolveOxpInvocationDetailRow(readDb, invocationID)
          expect(row).toEqual({
            invocation_id: invocationID,
            request: null,
            outcome: null,
          })
          const history = yield* readHistoryPayload(invocationID)
          expect(history?.request).toEqual({ sentinel: "permanent-without-legacy" })
          expect(projectInvocationDetail({ row: row!, history })).toEqual({
            invocationID,
            request: { sentinel: "permanent-without-legacy" },
          })
          const missing = yield* resolveOxpInvocationDetailRow(readDb, OxpActivitySchema.InvocationID.create())
          expect(missing).toBeUndefined()
        }).pipe(Effect.provide(graph(filename))),
      ),
    )
  }), 120_000)
