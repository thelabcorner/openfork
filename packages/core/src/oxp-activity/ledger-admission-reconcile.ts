/** Read-only proof for an uncertain OXP admission COMMIT. Only call with an
 * externally fenced active ledger, never the native Session DB. No result from
 * this function permits tool redispatch or automatically retrying a mutation. */
export * as OxpLedgerAdmissionReconcile from "./ledger-admission-reconcile"
import { isDeepStrictEqual } from "node:util"
import { and, eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { DatabaseShape } from "../database/database"
import { EventV2 } from "../event"
import { EventTable } from "../event/sql"
import { admittedData, type AdmitInput } from "./history-envelope"
import { phaseEventID } from "./history-event-id"
import { OxpLedgerMigrationPlan } from "./ledger-migration-plan"
import { OxpActivitySchema } from "./schema"
import { OxpCorrelationRefTable, OxpHistoryPayloadTable, OxpInvocationTable } from "./sql"

export type Input = Omit<AdmitInput, "activityID" | "startedAt"> & {
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly startedAt: number
  readonly correlation?: {
    readonly scheme: string
    readonly digest: string
    readonly scope: OxpActivitySchema.CorrelationScope
  }
}
export type Result =
  | { readonly status: "absent" | "incomplete" | "conflict"; readonly dispatchPermitted: false }
  | {
      readonly status: "admitted"
      readonly dispatchPermitted: false
      readonly activityID: OxpActivitySchema.ActivityID
      readonly invocationID: OxpActivitySchema.InvocationID
      readonly invocationStatus: OxpActivitySchema.Status
      readonly admittedSequence: number
    }

const refused = (status: "absent" | "incomplete" | "conflict"): Result => ({ status, dispatchPermitted: false })
const optionalEq = (a: unknown, b: unknown) => (a ?? undefined) === (b ?? undefined)

/** Exact identity, phase pointer, original request and correlation proof in
 * one SQLite read snapshot. Missing rows might have been deleted AFTER real
 * execution: "absent" is NOT a safe retry signal. Read failures fail closed. */
export function reconcile(db: DatabaseShape, input: Input): Effect.Effect<Result> {
  return Effect.gen(function* () {
    Schema.decodeUnknownSync(OxpActivitySchema.InvocationID)(input.invocationID)
    if (Buffer.byteLength(input.invocationID, "utf8") > 128) {
      throw new Error("Reconciliation reserved invocation ID exceeds 128 bytes")
    }
    if (!Number.isSafeInteger(input.startedAt) || input.startedAt <= 0)
      throw new Error("Reconciliation requires the original positive integer startedAt")
    if ((input.turnKind === "attributed") !== (input.correlation !== undefined)) return refused("conflict")
    return yield* db
      .transaction(
        (reader) =>
          Effect.gen(function* () {
            const id = input.invocationID
            const eventID = phaseEventID(id, "admitted")
            const invocation = yield* reader
              .select()
              .from(OxpInvocationTable)
              .where(eq(OxpInvocationTable.id, id))
              .get()
              .pipe(Effect.orDie)
            const pointer = yield* reader
              .select()
              .from(OxpHistoryPayloadTable)
              .where(eq(OxpHistoryPayloadTable.invocation_id, id))
              .get()
              .pipe(Effect.orDie)
            const event = yield* reader
              .select()
              .from(EventTable)
              .where(eq(EventTable.id, eventID))
              .get()
              .pipe(Effect.orDie)
            if (!invocation && !pointer && !event) return refused("absent")
            if (!invocation || !pointer || !event || pointer.admitted_seq == null) return refused("incomplete")
            if (
              event.aggregate_id !== invocation.activity_id ||
              event.seq !== pointer.admitted_seq ||
              pointer.activity_id !== invocation.activity_id ||
              !OxpLedgerMigrationPlan.PHASE_TYPES.admitted.some((type) => type === event.type)
            )
              return refused("conflict")
            if (input.correlation) {
              const owner = yield* reader
                .select()
                .from(OxpCorrelationRefTable)
                .where(
                  and(
                    eq(OxpCorrelationRefTable.scheme, input.correlation.scheme),
                    eq(OxpCorrelationRefTable.digest, input.correlation.digest),
                  ),
                )
                .get()
                .pipe(Effect.orDie)
              if (!owner || owner.activity_id !== invocation.activity_id || owner.scope !== input.correlation.scope)
                return refused("conflict")
            } else if (String(invocation.activity_id) !== "oxpa_unattributed_" + input.hostRunID)
              return refused("conflict")
            if (
              invocation.host_run_id !== input.hostRunID ||
              invocation.observed_epoch !== (input.observedEpoch ?? null) ||
              invocation.plane !== input.plane ||
              invocation.tool !== input.tool ||
              !optionalEq(invocation.action, input.action) ||
              !optionalEq(invocation.root_id, input.rootID) ||
              !optionalEq(invocation.root_alias, input.rootAlias) ||
              invocation.time_started !== input.startedAt
            )
              return refused("conflict")
            const actual = (yield* EventV2.rehydrateEvents(reader, String(invocation.activity_id), [event]))[0]
            if (!actual) return refused("incomplete")
            if (
              !isDeepStrictEqual(
                actual.data,
                admittedData({ ...input, activityID: invocation.activity_id }, input.startedAt),
              )
            )
              return refused("conflict")
            return {
              status: "admitted" as const,
              dispatchPermitted: false as const,
              activityID: invocation.activity_id,
              invocationID: id,
              invocationStatus: invocation.status,
              admittedSequence: pointer.admitted_seq,
            }
          }),
        { behavior: "deferred" },
      )
      .pipe(Effect.orDie)
  })
}
