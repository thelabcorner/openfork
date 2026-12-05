export * as OxpHistoryRecorder from "./history-recorder"

import { Cause, Effect } from "effect"
import { eq } from "drizzle-orm"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"
import { EventV2 } from "../event"
import type { DatabaseShape } from "../database/database"
import type { OxpActivitySchema } from "./schema"
import { admittedData, settledData, type AdmitInput, type SettleInput } from "./history-envelope"
import { phaseEventID } from "./history-event-id"
import { OxpHistoryPayloadTable, OxpInvocationTable } from "./sql"

export type { AdmitInput, SettleInput } from "./history-envelope"

export interface HistoryHandle {
  readonly activityID: OxpActivitySchema.ActivityID
  readonly invocationID: OxpActivitySchema.InvocationID
}

export class HistoryUnavailableError extends Error {
  readonly _tag = "OXP_HISTORY_UNAVAILABLE"
  readonly detail: string
  constructor(detail = "OXP history unavailable; identity admission failed", cause?: unknown) {
    super(detail)
    this.detail = detail
    if (cause !== undefined) {
      ;(this as unknown as { cause?: unknown }).cause = cause
    }
  }
}

export function historyUnavailable(cause?: unknown): HistoryUnavailableError {
  return new HistoryUnavailableError(undefined, cause)
}

/**
 * A late or foreign producer cannot recreate history after an authoritative
 * invocation has been deleted. This PK owner proof executes inside the same
 * EventV2 BEGIN IMMEDIATE transaction as event/sequence insertion, not from
 * an earlier independently stale SQLite reader snapshot.
 *
 * It does NOT enforce one event per invocation/phase; that requires the
 * canonical durable phase claim shared with backfill and the outbox drainer.
 */
const proveInvocationOwner = (input: Pick<AdmitInput, "activityID" | "invocationID">) =>
  (_seq: number, writer: DatabaseShape) =>
    Effect.gen(function* () {
      const owner = yield* writer
        .select({ activityID: OxpInvocationTable.activity_id })
        .from(OxpInvocationTable)
        .where(eq(OxpInvocationTable.id, input.invocationID))
        .get()
        .pipe(Effect.orDie)
      if (!owner || owner.activityID !== input.activityID) {
        return yield* Effect.die(new HistoryUnavailableError(
          "OXP history invocation missing or belongs to a different activity",
        ))
      }
    })

/**
 * Publish durable history events on the normal/default EventV2 path.
 *
 * This is the historical producer: exact original data shape, shared
 * request/outcome references, no canonicalization, no digest, no clone, and no
 * 1MiB outbox cap. Jumbo 16MiB sanitized transcripts must remain accepted when
 * the history outbox is disabled. Bounded snapshots are built separately by
 * history-envelope's buildAdmittedSnapshot/buildSettledSnapshot.
 */
export const admit = Effect.fn("OxpHistoryRecorder.admit")(function* (
  events: EventV2.Interface,
  input: AdmitInput,
) {
  const data = admittedData(input, input.startedAt ?? Date.now())
  yield* events
    .publish(OxpActivity.HistoryEvent.InvocationAdmitted, data as never, {
      id: phaseEventID(input.invocationID, "admitted"),
      admit: proveInvocationOwner(input),
    })
    .pipe(Effect.mapError((cause) => historyUnavailable(Cause.squash(cause))))
})

/**
 * Internal atomic-begin counterpart. The Activity producer must call this
 * INSIDE its own SQLite writer transaction and deliver the returned Effect
 * only after that transaction's durable COMMIT. Failure discards the
 * delivery; no phantom EventV2 notification or running invocation remains.
 *
 * Uses the same source-of-truth envelope, phase identity, and exact owner
 * proof as normal publish; no duplicate surrogate event representation.
 */
export const admitDeferred = Effect.fn("OxpHistoryRecorder.admitDeferred")(function* (
  events: EventV2.Interface,
  input: AdmitInput,
) {
  const data = admittedData(input, input.startedAt ?? Date.now())
  return yield* events
    .publishDeferred(OxpActivity.HistoryEvent.InvocationAdmitted, data as never, {
      id: phaseEventID(input.invocationID, "admitted"),
      admit: proveInvocationOwner(input),
    })
    .pipe(Effect.mapError((cause) => historyUnavailable(Cause.squash(cause))))
})

export const settle = Effect.fn("OxpHistoryRecorder.settle")(function* (
  events: EventV2.Interface,
  input: SettleInput,
) {
  const data = settledData(input, input.completedAt ?? Date.now())
  yield* events.publish(OxpActivity.HistoryEvent.InvocationSettled, data as never, {
    id: phaseEventID(input.invocationID, "settled"),
    admit: proveInvocationOwner(input),
  })
})

/** Optional ledger-only analogue of admitDeferred: the caller already owns
 * the Activity BEGIN IMMEDIATE writer, so the original terminal EventV2 phase
 * and pointer use its nested savepoint and defer ALL publication until COMMIT.
 * The ordinary legacy native-DB `settle` producer is unchanged. */
export const settleDeferred = Effect.fn("OxpHistoryRecorder.settleDeferred")(function* (
  events: EventV2.Interface,
  input: SettleInput & { readonly completedAt: number },
) {
  const data = settledData(input, input.completedAt)
  return yield* events.publishDeferred(OxpActivity.HistoryEvent.InvocationSettled, data as never, {
    id: phaseEventID(input.invocationID, "settled"),
    admit: proveInvocationOwner(input),
  }).pipe(Effect.mapError((cause) => historyUnavailable(Cause.squash(cause))))
})

export { OxpHistoryPayloadTable }
