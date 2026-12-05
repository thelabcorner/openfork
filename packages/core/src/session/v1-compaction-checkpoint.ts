export * as SessionV1CompactionCheckpoint from "./v1-compaction-checkpoint"

import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import { createHash } from "node:crypto"
import { Cause, Effect, Exit } from "effect"
import type { DatabaseShape } from "../database/database"
import { EventV2, resolveProjectionRef } from "../event"
import { MessageTable, PartTable } from "./sql"
import { SessionV1 } from "../v1/session"

export type PromotionInput = {
  readonly sessionID: string
  readonly messageID: SessionV1.MessageID
  readonly part: SessionV1.CompactionPart
  readonly checkpointMessageID: SessionV1.MessageID
  readonly tailStartID?: SessionV1.MessageID
  readonly historyMessageIDs: readonly SessionV1.MessageID[]
  readonly historyDigest: string
  readonly latestMessageID: SessionV1.MessageID
  readonly latestUserMessageID: SessionV1.MessageID
  /** Candidate output to persist atomically with the marker transition. */
  readonly checkpoint?: {
    readonly assistant: SessionV1.Assistant
    readonly parts: readonly SessionV1.Part[]
  }
}

export type PromotionResult = "promoted" | "already-promoted" | "conflict"

export class PromotionConflict extends Error {
  readonly _tag = "SessionV1CompactionCheckpoint.PromotionConflict"
  constructor(readonly result: "already-promoted" | "conflict" | "stale-source") {
    super(result)
  }
}

function usableCheckpoint(message: SessionV1.WithParts): boolean {
  return (
    message.info.role === "assistant" &&
    message.info.summary === true &&
    (message.info.finish === "stop" || message.info.finish === "end_turn") &&
    !message.info.error &&
    !message.parts.some((part) => part.type === "tool" || part.type === "file") &&
    message.parts.some(
      (part) => part.type === "text" && !part.ignored && typeof part.text === "string" && part.text.trim().length > 0,
    )
  )
}

// Preserve the canonical JSON digest byte-for-byte without building a second
// full-history JSON string. Large tool output, images and repeated compactions
// must not require a contiguous serialized copy of every source message.
function updateStableJson(hash: ReturnType<typeof createHash>, value: unknown): void {
  if (value === null || typeof value !== "object") {
    hash.update(JSON.stringify(value) ?? "null")
    return
  }
  if (Array.isArray(value)) {
    hash.update("[")
    for (let i = 0; i < value.length; i++) {
      if (i) hash.update(",")
      // The historical canonicalizer used Array#map(...).join(","):
      // array holes contribute an empty field, unlike present undefined
      // values, which contribute "null". Preserve that exact legacy digest.
      if (i in value) updateStableJson(hash, value[i])
    }
    hash.update("]")
    return
  }
  const record = value as Record<string, unknown>
  hash.update("{")
  let first = true
  for (const key of Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()) {
    if (!first) hash.update(",")
    first = false
    hash.update(JSON.stringify(key))
    hash.update(":")
    updateStableJson(hash, record[key])
  }
  hash.update("}")
}

export const sourceDigest = (messages: readonly SessionV1.WithParts[]) => {
  const hash = createHash("sha256")
  updateStableJson(hash, messages)
  return hash.digest("hex")
}

/**
 * Promote exactly one persisted V1 summary in the durable EventV2 writer
 * transaction. Admission performs the SQL CAS before the PartUpdated projector;
 * the projector and event log then commit with the same transaction. A stale
 * PartUpdated cannot independently publish a competing marker transition.
 */
export const promote = Effect.fn("SessionV1CompactionCheckpoint.promote")(function* (
  input: PromotionInput,
  events: EventV2.Interface,
  stillValid?: () => boolean,
) {
  const promoted: SessionV1.CompactionPart = {
    ...input.part,
    pending: false,
    checkpoint_message_id: input.checkpointMessageID,
    ...(input.tailStartID ? { tail_start_id: input.tailStartID } : {}),
  }
  const { id: _, messageID: __, sessionID: ___, ...data } = promoted
  const event = events.publish(
    SessionV1.Event.PartUpdated,
    {
      sessionID: input.sessionID as never,
      part: promoted,
      time: Date.now(),
      ...(input.checkpoint ? { promotion: input.checkpoint } : {}),
    },
    {
      admit: (_seq, db: DatabaseShape) =>
        Effect.gen(function* () {
          if (stillValid && !stillValid()) {
            return yield* Effect.die(new PromotionConflict("conflict"))
          }
          const marker = yield* db
            .select()
            .from(PartTable)
            .where(
              and(
                eq(PartTable.id, input.part.id),
                eq(PartTable.session_id, input.sessionID as never),
                eq(PartTable.message_id, input.messageID),
              ),
            )
            .get()
            .pipe(Effect.orDie)
          if (marker) {
            const markerData = yield* resolveProjectionRef(db, input.sessionID, "part.data", marker.data)
            if (
              typeof markerData === "object" &&
              markerData !== null &&
              (markerData as Record<string, unknown>).type === "compaction" &&
              (markerData as Record<string, unknown>).pending !== true &&
              (markerData as Record<string, unknown>).checkpoint_message_id === input.checkpointMessageID &&
              (markerData as Record<string, unknown>).tail_start_id === input.tailStartID
            ) {
              return yield* Effect.die(new PromotionConflict("already-promoted"))
            }
          }

          let info: SessionV1.Info
          let checkpointParts: SessionV1.Part[]
          if (input.checkpoint) {
            info = input.checkpoint.assistant
            checkpointParts = [...input.checkpoint.parts]
          } else {
            const checkpoint = yield* db
              .select()
              .from(MessageTable)
              .where(
                and(
                  eq(MessageTable.id, input.checkpointMessageID),
                  eq(MessageTable.session_id, input.sessionID as never),
                ),
              )
              .get()
              .pipe(Effect.orDie)
            if (!checkpoint) return yield* Effect.die(new PromotionConflict("conflict"))
            info = {
              ...checkpoint.data,
              id: checkpoint.id,
              sessionID: checkpoint.session_id,
            } as SessionV1.Info
            const partRows = yield* db
              .select()
              .from(PartTable)
              .where(
                and(
                  eq(PartTable.session_id, input.sessionID as never),
                  eq(PartTable.message_id, input.checkpointMessageID),
                ),
              )
              .all()
              .pipe(Effect.orDie)
            checkpointParts = yield* Effect.forEach(partRows, (row) =>
              Effect.gen(function* () {
                const value = yield* resolveProjectionRef(db, input.sessionID, "part.data", row.data)
                return {
                  ...(typeof value === "object" && value !== null ? value : {}),
                  id: row.id,
                  messageID: row.message_id,
                  sessionID: row.session_id,
                } as SessionV1.Part
              }),
            )
          }
          if (info.role !== "assistant") {
            return yield* Effect.die(new PromotionConflict("conflict"))
          }
          if (
            info.id !== input.checkpointMessageID ||
            info.sessionID !== input.sessionID ||
            (info as SessionV1.Assistant).parentID !== input.messageID
          ) {
            return yield* Effect.die(new PromotionConflict("conflict"))
          }
          if (!usableCheckpoint({ info, parts: checkpointParts })) {
            return yield* Effect.die(new PromotionConflict("conflict"))
          }

          const latestMessage = yield* db
            .select({ id: MessageTable.id })
            .from(MessageTable)
            .where(eq(MessageTable.session_id, input.sessionID as never))
            .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          const latestUser = yield* db
            .select({ id: MessageTable.id })
            .from(MessageTable)
            .where(
              and(
                eq(MessageTable.session_id, input.sessionID as never),
                sql`json_extract(${MessageTable.data}, '$.role') = 'user'`,
              ),
            )
            .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (latestMessage?.id !== input.latestMessageID || latestUser?.id !== input.latestUserMessageID) {
            return yield* Effect.die(new PromotionConflict("stale-source"))
          }

          const sourceRows = input.historyMessageIDs.length
            ? yield* db
                .select()
                .from(MessageTable)
                .where(
                  and(
                    eq(MessageTable.session_id, input.sessionID as never),
                    inArray(MessageTable.id, [...input.historyMessageIDs]),
                  ),
                )
                .all()
                .pipe(Effect.orDie)
            : []
          if (sourceRows.length !== input.historyMessageIDs.length) {
            return yield* Effect.die(new PromotionConflict("stale-source"))
          }
          const sourceParts = input.historyMessageIDs.length
            ? yield* db
                .select()
                .from(PartTable)
                .where(
                  and(
                    eq(PartTable.session_id, input.sessionID as never),
                    inArray(PartTable.message_id, [...input.historyMessageIDs]),
                  ),
                )
                .orderBy(asc(PartTable.message_id), asc(PartTable.id))
                .all()
                .pipe(Effect.orDie)
            : []
          const sourcePartsByMessage = new Map<string, SessionV1.Part[]>()
          for (const row of sourceParts) {
            const value = yield* resolveProjectionRef(db, input.sessionID, "part.data", row.data)
            const part = {
              ...(typeof value === "object" && value !== null ? value : {}),
              id: row.id,
              messageID: row.message_id,
              sessionID: row.session_id,
            } as SessionV1.Part
            const items = sourcePartsByMessage.get(row.message_id) ?? []
            items.push(part)
            sourcePartsByMessage.set(row.message_id, items)
          }
          const sourceMessages: SessionV1.WithParts[] = []
          for (const id of input.historyMessageIDs) {
            const row = sourceRows.find((candidate) => candidate.id === id)
            if (!row) return yield* Effect.die(new PromotionConflict("stale-source"))
            const value = yield* resolveProjectionRef(db, input.sessionID, "message.data", row.data)
            sourceMessages.push({
              info: { ...(value as object), id: row.id, sessionID: row.session_id } as SessionV1.Info,
              parts: sourcePartsByMessage.get(id) ?? [],
            })
          }
          if (sourceDigest(sourceMessages) !== input.historyDigest) {
            return yield* Effect.die(new PromotionConflict("stale-source"))
          }

          if (stillValid && !stillValid()) {
            return yield* Effect.die(new PromotionConflict("conflict"))
          }
          const claimed = yield* db
            .update(PartTable)
            .set({ data: data as typeof PartTable.$inferInsert.data })
            .where(
              and(
                eq(PartTable.id, input.part.id),
                eq(PartTable.session_id, input.sessionID as never),
                eq(PartTable.message_id, input.messageID),
                sql`json_extract(${PartTable.data}, '$.type') = 'compaction'`,
                // Promotable markers are pending attempts. Historical and
                // imported V1 markers may omit `pending` entirely, so absence
                // is equivalent to pending; an explicit pending=false marker
                // that already carries a checkpoint is never re-promoted.
                sql`(json_extract(${PartTable.data}, '$.pending') IS NULL OR json_extract(${PartTable.data}, '$.pending') = 1)`,
                isNull(sql`json_extract(${PartTable.data}, '$.checkpoint_message_id')`),
              ),
            )
            .returning({ id: PartTable.id })
            .get()
            .pipe(Effect.orDie)
          if (!claimed) return yield* Effect.die(new PromotionConflict("conflict"))
        }),
      commit: () => (stillValid && !stillValid() ? Effect.die(new PromotionConflict("conflict")) : Effect.void),
    },
  )
  const exit = yield* Effect.exit(event)
  if (Exit.isSuccess(exit)) return "promoted" satisfies PromotionResult
  const error = Cause.squash(exit.cause)
  if (error instanceof PromotionConflict) return error.result
  return yield* Effect.failCause(exit.cause)
})

export const isPromotionConflict = (error: unknown): error is PromotionConflict => error instanceof PromotionConflict
