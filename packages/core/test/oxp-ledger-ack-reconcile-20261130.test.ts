import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpLedgerAdmissionReconcile } from "@opencode-ai/core/oxp-activity/ledger-admission-reconcile"
import { OxpHistoryPayloadTable } from "@opencode-ai/core/oxp-activity/sql"
import { eq } from "drizzle-orm"

const layer = () =>
  AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]), [
    [Database.node, Database.layerFromPath(":memory:")],
  ])

const attributed = () => ({
  invocationID: OxpActivitySchema.nextInvocationID(),
  startedAt: Date.now(),
  hostRunID: "reserving-host-1",
  correlation: { scheme: "mcp-session-id", digest: "reserved-ack-correlation", scope: "unknown" as const },
  plane: "augmentation" as const,
  tool: "read",
  action: "read",
  rootID: "approved-root",
})
const request = { input: "original transcript", nested: { stable: true } }

describe("P4 caller-reserved immutable OXP admission and uncertain COMMIT reconciliation", () => {
  test("acknowledged COMMIT lost to caller: exact proof, no duplicate, divergent request rejected", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        const input = attributed()
        let notified = 0
        const unsubscribe = yield* events.listenType(Contract.HistoryEvent.InvocationAdmitted, () =>
          Effect.sync(() => {
            notified++
          }),
        )
        const publish = (handle: OxpActivity.BeginResult) =>
          OxpHistoryRecorder.admitDeferred(events, {
            ...handle,
            ...input,
            request,
            turnKind: "attributed",
          })
        // Simulate a dropped HTTP/client ACK AFTER the database transaction
        // committed, before the host could trust or receive the receipt.
        const lostAck = yield* Effect.exit(
          activity
            .beginReservedWithHistory(input, publish)
            .pipe(Effect.flatMap(() => Effect.fail(new Error("injected-lost-ack-after-commit")))),
        )
        expect(lostAck._tag).toBe("Failure")
        const proven = yield* OxpLedgerAdmissionReconcile.reconcile(db, { ...input, request, turnKind: "attributed" })
        expect(proven).toMatchObject({ status: "admitted", invocationID: input.invocationID, dispatchPermitted: false })
        expect(notified).toBe(1)
        const repeat = yield* Effect.exit(activity.beginReservedWithHistory(input, publish))
        expect(repeat._tag).toBe("Failure")
        expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation"))?.count).toBe(1)
        expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event"))?.count).toBe(1)
        expect((yield* db.get<{ count: number }>("SELECT call_count AS count FROM oxp_parent_activity"))?.count).toBe(1)
        expect(notified).toBe(1)
        const wrongBody = yield* OxpLedgerAdmissionReconcile.reconcile(db, {
          ...input,
          request: { input: "different" },
          turnKind: "attributed",
        })
        expect(wrongBody).toEqual({ status: "conflict", dispatchPermitted: false })
        const wrongRoot = yield* OxpLedgerAdmissionReconcile.reconcile(db, {
          ...input,
          rootID: "wrong-root",
          request,
          turnKind: "attributed",
        })
        expect(wrongRoot).toEqual({ status: "conflict", dispatchPermitted: false })
        yield* unsubscribe
      }).pipe(Effect.provide(layer()), Effect.timeout("15 seconds")),
    )
  }, 20_000)

  test("rolled-back admission has no event, pointer or counter; explicit re-admission with SAME reserved ID is possible", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        const input = attributed()
        const publish = (handle: OxpActivity.BeginResult) =>
          OxpHistoryRecorder.admitDeferred(events, {
            ...handle,
            ...input,
            request,
            turnKind: "attributed",
          })
        const aborted = yield* Effect.exit(
          activity.beginReservedWithHistory(input, (handle) =>
            Effect.gen(function* () {
              yield* publish(handle)
              return yield* Effect.fail(new Error("before-outer-commit"))
            }),
          ),
        )
        expect(aborted._tag).toBe("Failure")
        const absent = yield* OxpLedgerAdmissionReconcile.reconcile(db, { ...input, request, turnKind: "attributed" })
        expect(absent).toEqual({ status: "absent", dispatchPermitted: false })
        expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation"))?.count).toBe(0)
        expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM event"))?.count).toBe(0)
        yield* activity.beginReservedWithHistory(input, publish)
        const proven = yield* OxpLedgerAdmissionReconcile.reconcile(db, { ...input, request, turnKind: "attributed" })
        expect(proven.status).toBe("admitted")
      }).pipe(Effect.provide(layer()), Effect.timeout("15 seconds")),
    )
  }, 20_000)

  test("unattributed parity, broken history pointer and invalid reserved ID fail closed", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        const input = {
          invocationID: OxpActivitySchema.nextInvocationID(),
          startedAt: Date.now(),
          hostRunID: "unattributed-ack",
          plane: "delegation" as const,
          tool: "worker",
        }
        const publish = (handle: OxpActivity.BeginResult) =>
          OxpHistoryRecorder.admitDeferred(events, {
            ...handle,
            ...input,
            request,
            turnKind: "unattributed",
          })
        yield* activity.beginReservedUnattributedWithHistory(input, publish)
        const proof = yield* OxpLedgerAdmissionReconcile.reconcile(db, { ...input, request, turnKind: "unattributed" })
        expect(proof).toMatchObject({ status: "admitted", dispatchPermitted: false })
        const duplicate = yield* Effect.exit(activity.beginReservedUnattributedWithHistory(input, publish))
        expect(duplicate._tag).toBe("Failure")
        yield* db
          .delete(OxpHistoryPayloadTable)
          .where(eq(OxpHistoryPayloadTable.invocation_id, input.invocationID))
          .run()
          .pipe(Effect.orDie)
        const broken = yield* OxpLedgerAdmissionReconcile.reconcile(db, { ...input, request, turnKind: "unattributed" })
        expect(broken).toEqual({ status: "incomplete", dispatchPermitted: false })
        const badID = yield* Effect.exit(
          activity.beginReservedUnattributedWithHistory(
            {
              ...input,
              invocationID: "unsafe-id" as never,
            },
            publish,
          ),
        )
        expect(badID._tag).toBe("Failure")
        expect((yield* db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oxp_invocation"))?.count).toBe(1)
      }).pipe(Effect.provide(layer()), Effect.timeout("15 seconds")),
    )
  }, 20_000)

  test("large original EventV2 request remains fully verifiable after external payload staging", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const events = yield* EventV2.Service
        const { db } = yield* Database.Service
        const input = attributed()
        const jumbo = { fullTranscript: "🧠".repeat(300_000), marker: "original-1.2MiB-payload" }
        yield* activity.beginReservedWithHistory(input, (handle) =>
          OxpHistoryRecorder.admitDeferred(events, { ...handle, ...input, request: jumbo, turnKind: "attributed" }),
        )
        expect(
          yield* OxpLedgerAdmissionReconcile.reconcile(db, { ...input, request: jumbo, turnKind: "attributed" }),
        ).toMatchObject({ status: "admitted", dispatchPermitted: false })
        expect(
          yield* OxpLedgerAdmissionReconcile.reconcile(db, {
            ...input,
            request: { ...jumbo, marker: "tampered" },
            turnKind: "attributed",
          }),
        ).toMatchObject({ status: "conflict", dispatchPermitted: false })
      }).pipe(Effect.provide(layer()), Effect.timeout("30 seconds")),
    )
  }, 40_000)
})
