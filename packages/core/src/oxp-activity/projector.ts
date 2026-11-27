export * as OxpHistoryProjector from "./projector"

import { eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"
import { EventV2 } from "../event"
import { Database, type DatabaseShape } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { OxpActivitySchema } from "./schema"
import { OxpHistoryPayloadTable, OxpInvocationTable } from "./sql"

export class Service extends Context.Service<Service, object>()("@opencode/core/OxpHistoryProjector") {}

/**
 * This is a durable identity conflict, not a recoverable "no row" condition.
 * A projector runs before EventV2 inserts the event and advances its sequence;
 * failure must abort that same writer transaction, never partially update a
 * history pointer or silently accept a second logical execution.
 */
export class HistoryPointerConflict extends Error {
  readonly _tag = "OXP_HISTORY_POINTER_CONFLICT"
  constructor(readonly reason: string) {
    super("OXP history pointer conflict: " + reason)
    this.name = "HistoryPointerConflict"
  }
}

type Mutation = {
  readonly kind: "admitted" | "settled"
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly activityID: OxpActivitySchema.ActivityID
  readonly aggregateID: string
  readonly seq: number
  readonly provenance: OxpActivitySchema.HistoryProvenance
  readonly state: OxpActivitySchema.HistoryPayloadState
  readonly truncated: boolean
  readonly redacted: boolean
  readonly mediaOmitted: boolean
}

/**
 * EventV2 invokes this in its own BEGIN IMMEDIATE writer transaction.
 * Do not fall back to an unrelated db connection: such a fallback could
 * publish an event without its authoritative pointer (or vice versa).
 */
const writePointer = (writer: DatabaseShape | undefined, change: Mutation) =>
  Effect.gen(function* () {
    const conflict = (reason: string): Effect.Effect<never> =>
      Effect.die(new HistoryPointerConflict(reason))
    if (!writer) return yield* conflict("missing EventV2 writer transaction")
    if (change.aggregateID !== change.activityID ||
      !Number.isSafeInteger(change.seq) || change.seq < 0) {
      return yield* conflict("invalid durable aggregate or sequence")
    }

    // The invocation row, not a history event's untrusted activityID, owns the
    // activity relationship. Query with the SAME EventV2 transaction writer.
    const invocation = yield* writer
      .select({ activityID: OxpInvocationTable.activity_id })
      .from(OxpInvocationTable)
      .where(eq(OxpInvocationTable.id, change.invocationID))
      .get()
      .pipe(Effect.orDie)
    if (!invocation || invocation.activityID !== change.activityID) {
      return yield* conflict("invocation belongs to another activity or is missing")
    }

    const existing = yield* writer
      .select()
      .from(OxpHistoryPayloadTable)
      .where(eq(OxpHistoryPayloadTable.invocation_id, change.invocationID))
      .get()
      .pipe(Effect.orDie)
    if (existing && existing.activity_id !== change.activityID) {
      return yield* conflict("existing pointer belongs to another activity")
    }
    // Source provenance is a fact of the immutable admission event. Persist it
    // with that event and its pointer in the same writer transaction, rather
    // than in a later backfill UPDATE that can be lost across a crash.
    const migratedFrom = change.kind === "admitted"
      ? change.provenance === "legacy_transcript_v1" ? "transcript-v1"
        : change.provenance === "legacy_sqlite_detail" ? "sqlite-detail"
        : change.provenance === "summary_only" ? "summary-only"
        : undefined
      : undefined
    if (migratedFrom && existing?.migrated_from && existing.migrated_from !== migratedFrom) {
      return yield* conflict("durable admission migration provenance mismatch")
    }
    const ownSeq = change.kind === "admitted" ? existing?.admitted_seq : existing?.settled_seq
    const otherSeq = change.kind === "admitted" ? existing?.settled_seq : existing?.admitted_seq
    if (otherSeq === change.seq) return yield* conflict("same sequence cannot be admission and settlement")
    if (ownSeq !== null && ownSeq !== undefined) {
      if (ownSeq !== change.seq) return yield* conflict("multiple durable events for one invocation phase")
      // Reprojection of the exact same event is harmless; do not replace flags
      // or metadata with potentially different values on a repeated callback.
      const priorProvenance = change.kind === "admitted" ? existing!.request_provenance : existing!.outcome_provenance
      const priorState = change.kind === "admitted" ? existing!.request_state : existing!.outcome_state
      if (priorProvenance !== change.provenance || priorState !== change.state) {
        return yield* conflict("replayed event metadata differs from the first projection")
      }
      if (migratedFrom && !existing!.migrated_from) {
        yield* writer.update(OxpHistoryPayloadTable)
          .set({ migrated_from: migratedFrom })
          .where(eq(OxpHistoryPayloadTable.invocation_id, change.invocationID))
          .run().pipe(Effect.orDie)
      }
      return
    }

    const common = {
      truncated: (existing?.truncated ?? false) || change.truncated,
      redacted: (existing?.redacted ?? false) || change.redacted,
      media_omitted: (existing?.media_omitted ?? false) || change.mediaOmitted,
      ...(migratedFrom ? { migrated_from: migratedFrom } : {}),
    }
    const phase = change.kind === "admitted"
      ? {
          admitted_seq: change.seq,
          request_provenance: change.provenance,
          request_state: change.state,
        }
      : {
          settled_seq: change.seq,
          outcome_provenance: change.provenance,
          outcome_state: change.state,
        }
    if (!existing) {
      yield* writer
        .insert(OxpHistoryPayloadTable)
        .values({
          invocation_id: change.invocationID,
          activity_id: change.activityID,
          ...common,
          ...phase,
        })
        .run()
        .pipe(Effect.orDie)
      return
    }
    // The event's writer reservation serializes this row transition with any
    // competing publisher. Preserve the opposite phase and its immutable seq.
    yield* writer
      .update(OxpHistoryPayloadTable)
      .set({ ...common, ...phase })
      .where(eq(OxpHistoryPayloadTable.invocation_id, change.invocationID))
      .run()
      .pipe(Effect.orDie)
  })

const register = Effect.gen(function* () {
  const events = yield* EventV2.Service
  yield* events.project(
    OxpActivity.HistoryEvent.InvocationAdmitted,
    (event, writer) =>
      writePointer(writer, {
        kind: "admitted",
        invocationID: event.data.invocationID,
        activityID: event.data.activityID,
        aggregateID: event.durable?.aggregateID ?? "",
        seq: event.durable?.seq ?? -1,
        provenance: event.data.requestProvenance ?? "original",
        state: event.data.requestPayloadState ?? "inline",
        truncated: event.data.truncated ?? false,
        redacted: event.data.redacted ?? false,
        mediaOmitted: event.data.mediaOmitted ?? false,
      }),
    { writerAware: true },
  )
  yield* events.project(
    OxpActivity.HistoryEvent.InvocationSettled,
    (event, writer) =>
      writePointer(writer, {
        kind: "settled",
        invocationID: event.data.invocationID,
        activityID: event.data.activityID,
        aggregateID: event.durable?.aggregateID ?? "",
        seq: event.durable?.seq ?? -1,
        provenance: event.data.outcomeProvenance ?? "original",
        state: event.data.outcomePayloadState ?? "inline",
        truncated: event.data.truncated ?? false,
        redacted: event.data.redacted ?? false,
        mediaOmitted: event.data.mediaOmitted ?? false,
      }),
    { writerAware: true },
  )
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    yield* register
    return {} as object
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, EventV2.node] })
