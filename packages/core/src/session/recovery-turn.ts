export * as SessionRecoveryTurn from "./recovery-turn"

import { and, desc, eq, gte, isNull, lt, or } from "drizzle-orm"
import { DateTime, Effect, Option, Schema } from "effect"
import type { Database } from "../database/database"
import type { EventV2 } from "../event"
import { SessionV1 } from "../v1/session"
import { SessionEvent } from "./event"
import { SessionExecutionOwner } from "./execution-owner"
import { SessionExecutionOwnerTable } from "./execution-owner.sql"
import { SessionSchema } from "./schema"
import {
  MessageTable,
  SessionV1GenerationStepTable,
  SessionMessageLifecycleTable,
  SessionMessageTable,
} from "./sql"

type Reader = Pick<Database.Interface["db"], "select">

/**
 * This is a recovery-only, bounded proof path, never a sidebar/list query.
 * One physical execution generation can encompass several provider steps and
 * several assistant messages. Only rows created *after that generation was
 * acquired* may be settled. No time-based guess authorizes a tool replay.
 *
 * An ambiguous/corrupt/opaque V1 row, a missing acquisition timestamp or an
 * too many genuinely unfinished assistant steps leave durable execution fenced
 * for operator review instead of silently abandoning an unknown message.
 * Settled/user rows still require validation, but a large verified history
 * must not exhaust the unfinished-step budget.
 */
export const RECOVERY_SCAN_PAGE_SIZE = 32
export const MAX_GENERATION_MESSAGES_TO_REPAIR = 512

export type SealResult =
  | { readonly state: "sealed"; readonly v1: number; readonly current: number }
  | { readonly state: "unverifiable"; readonly reason: string }

export const sealInterruptedGeneration = Effect.fn("SessionRecoveryTurn.sealInterruptedGeneration")(function* (
  db: Reader,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  acquiredAt: number | undefined,
  recovery?: SessionExecutionOwner.RecoveryToken,
) {
  if (acquiredAt === undefined || !Number.isSafeInteger(acquiredAt) || acquiredAt < 0) {
    // Historical owner rows may predate acquired_at. Such a row is still safe
    // to retire when there is literally NO transcript to seal. This must be
    // proved from both owners, not inferred from the absence of tool effects.
    const [v1, current] = yield* Effect.all([
      db.select({ id: MessageTable.id }).from(MessageTable)
        .where(eq(MessageTable.session_id, sessionID)).limit(1).get(),
      db.select({ id: SessionMessageTable.id }).from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID)).limit(1).get(),
    ]).pipe(Effect.orDie)
    if (!v1 && !current) return { state: "sealed", v1: 0, current: 0 }
    return { state: "unverifiable", reason: "execution acquisition timestamp unavailable" }
  }

  // A current/V2 assistant may have been created BEFORE this execution
  // generation. The existing after-acquisition scan cannot safely classify it
  // as unrelated while its settlement is still absent; it might be a ghost
  // step inherited by a faulty older runtime. No exact V2 generation lineage
  // is currently published, so retain the fence rather than silently skip it.
  const olderCurrent = yield* db.select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .leftJoin(SessionMessageLifecycleTable,
      eq(SessionMessageLifecycleTable.message_id, SessionMessageTable.id))
    .where(and(
      eq(SessionMessageTable.session_id, sessionID),
      eq(SessionMessageTable.type, "assistant"),
      lt(SessionMessageTable.time_created, acquiredAt),
      isNull(SessionMessageLifecycleTable.settlement),
    )).limit(1).get().pipe(Effect.orDie)
  if (olderCurrent)
    return { state: "unverifiable", reason: "unsettled current assistant predates execution acquisition" }

  // These columns are covered by the existing session/type/seq and
  // session/time-created indexes. Do not read canonical V2 content or decode
  // costly OPCL references just to establish settled step identities.
  const current: Array<{
    id: typeof SessionMessageTable.$inferSelect.id
    created: number
  }> = []
  let currentSeqCursor: number | undefined
  for (;;) {
    const page = yield* db
      .select({
        id: SessionMessageTable.id, seq: SessionMessageTable.seq,
        created: SessionMessageTable.time_created,
      })
      .from(SessionMessageTable)
      .leftJoin(
        SessionMessageLifecycleTable,
        eq(SessionMessageLifecycleTable.message_id, SessionMessageTable.id),
      )
      .where(and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "assistant"),
        gte(SessionMessageTable.time_created, acquiredAt),
        isNull(SessionMessageLifecycleTable.settlement),
        currentSeqCursor === undefined ? undefined : lt(SessionMessageTable.seq, currentSeqCursor),
      ))
      .orderBy(desc(SessionMessageTable.seq))
      .limit(RECOVERY_SCAN_PAGE_SIZE)
      .all().pipe(Effect.orDie)
    current.push(...page)
    if (current.length > MAX_GENERATION_MESSAGES_TO_REPAIR)
      return { state: "unverifiable", reason: "too many unfinished current assistant steps" }
    if (page.length < RECOVERY_SCAN_PAGE_SIZE) break
    currentSeqCursor = page.at(-1)!.seq
    yield* Effect.yieldNow
  }

  // V1 is the production runtime. Its historic message rows have no
  // generation_id scalar. The durable owner-acquired timestamp bounds the
  // smallest safe candidate set. A producer-certified closed/user row is
  // already settled; NULL is historical/unknown and MUST still be inspected.
  // This partial-index scan is proportional to unresolved/uncertified records,
  // not all completed steps in a long-lived generation. Never treat missing
  // projection data as proof of completion.
  const decodeAssistant = Schema.decodeUnknownOption(SessionV1.Assistant)
  const pending: SessionV1.Assistant[] = []
  const verifiedOlderSteps = new Set<string>()

  if (recovery) {
    // The caller's exact recovery token is the positive proof source. Do not
    // infer lineage from the ledger alone: its absence never certifies safety.
    const owner = yield* db.select().from(SessionExecutionOwnerTable)
      .where(eq(SessionExecutionOwnerTable.session_id, sessionID)).get().pipe(Effect.orDie)
    if (
      recovery.sessionID !== sessionID ||
      owner?.owner_id !== recovery.ownerID ||
      owner?.generation !== recovery.generation ||
      owner?.recovery_owner_id !== recovery.recoveryOwnerID
    ) return { state: "unverifiable", reason: "generation recovery token does not match authority" }

    let stepCursor: typeof SessionV1GenerationStepTable.$inferSelect.message_id | undefined
    for (;;) {
      const page = yield* db.select({
        step: SessionV1GenerationStepTable,
        message: MessageTable,
      }).from(SessionV1GenerationStepTable)
        .leftJoin(MessageTable, eq(SessionV1GenerationStepTable.message_id, MessageTable.id))
        .where(and(
          eq(SessionV1GenerationStepTable.session_id, sessionID),
          eq(SessionV1GenerationStepTable.generation, recovery.generation),
          eq(SessionV1GenerationStepTable.state, "open"),
          stepCursor === undefined ? undefined : lt(SessionV1GenerationStepTable.message_id, stepCursor),
        ))
        .orderBy(desc(SessionV1GenerationStepTable.message_id))
        .limit(RECOVERY_SCAN_PAGE_SIZE).all().pipe(Effect.orDie)
      for (const row of page) {
        if (row.step.owner_id !== recovery.ownerID || !row.message)
          return { state: "unverifiable", reason: "generation step provenance mismatch" }
        const message = row.message
        if (!message.data || message.data.role !== "assistant" ||
            message.recovery_state !== "assistant_open")
          return { state: "unverifiable", reason: "generation step disagrees with V1 message lifecycle" }
        const decoded = decodeAssistant({ ...message.data, id: message.id, sessionID })
        if (Option.isNone(decoded) || decoded.value.time.completed !== undefined)
          return { state: "unverifiable", reason: "generation step has invalid unfinished assistant" }
        if (message.time_created < acquiredAt) {
          verifiedOlderSteps.add(message.id)
          pending.push(structuredClone(decoded.value) as SessionV1.Assistant)
          if (pending.length > MAX_GENERATION_MESSAGES_TO_REPAIR)
            return { state: "unverifiable", reason: "too many unfinished V1 assistant steps" }
        }
      }
      if (page.length < RECOVERY_SCAN_PAGE_SIZE) break
      stepCursor = page.at(-1)!.step.message_id
      yield* Effect.yieldNow
    }
  }
  let legacyCursor: { created: number; id: typeof MessageTable.$inferSelect.id } | undefined
  for (;;) {
    // Seek rather than OFFSET keeps a long interrupted worker's scan bounded
    // by one small indexed page at a time even on multi-GiB histories.
    const page = yield* db
      .select({
        id: MessageTable.id, data: MessageTable.data, sessionID: MessageTable.session_id,
        created: MessageTable.time_created, recoveryState: MessageTable.recovery_state,
      })
      .from(MessageTable)
      .where(and(
        eq(MessageTable.session_id, sessionID),
        gte(MessageTable.time_created, acquiredAt),
        or(isNull(MessageTable.recovery_state), eq(MessageTable.recovery_state, "assistant_open")),
        legacyCursor === undefined ? undefined : or(
          lt(MessageTable.time_created, legacyCursor.created),
          and(eq(MessageTable.time_created, legacyCursor.created), lt(MessageTable.id, legacyCursor.id)),
        ),
      ))
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(RECOVERY_SCAN_PAGE_SIZE)
      .all().pipe(Effect.orDie)
    for (const row of page) {
      if (!row.data || typeof row.data !== "object")
        return { state: "unverifiable", reason: "opaque or invalid V1 message payload" }
      if (row.data.role !== "assistant" && row.data.role !== "user")
        return { state: "unverifiable", reason: "opaque or unknown V1 message role" }
      if (row.recoveryState !== null && row.recoveryState !== "assistant_open")
        return { state: "unverifiable", reason: "invalid V1 recovery projection" }
      if (row.data.role === "user") {
        if (row.recoveryState !== null)
          return { state: "unverifiable", reason: "V1 recovery projection disagrees with message role" }
        continue
      }
      const decoded = decodeAssistant({ ...row.data, id: row.id, sessionID: row.sessionID })
      if (Option.isNone(decoded))
        return { state: "unverifiable", reason: "unreadable V1 assistant state" }
      if (decoded.value.time.completed !== undefined) {
        if (row.recoveryState !== null)
          return { state: "unverifiable", reason: "V1 recovery projection disagrees with completion" }
        continue
      }
      pending.push(structuredClone(decoded.value) as SessionV1.Assistant)
      if (pending.length > MAX_GENERATION_MESSAGES_TO_REPAIR)
        return { state: "unverifiable", reason: "too many unfinished V1 assistant steps" }
    }
    if (page.length < RECOVERY_SCAN_PAGE_SIZE) break
    legacyCursor = { created: page.at(-1)!.created, id: page.at(-1)!.id }
    yield* Effect.yieldNow
  }

  // Legacy V1 has no explicit generation membership. An assistant that was
  // created before lease acquisition but updated during this generation is
  // ambiguous: silently ignoring a still-open step could release a ghost
  // stream. A second indexed, paged negative proof detects that condition.
  // It cannot *authorize* sealing an older message; only the future explicit
  // generation-step ledger can do that. Unknown means retain the fence.
  let updatedCursor: { updated: number; id: typeof MessageTable.$inferSelect.id } | undefined
  for (;;) {
    const page = yield* db.select({
      id: MessageTable.id, data: MessageTable.data, sessionID: MessageTable.session_id,
      updated: MessageTable.time_updated, recoveryState: MessageTable.recovery_state,
    }).from(MessageTable)
      .where(and(
        eq(MessageTable.session_id, sessionID),
        lt(MessageTable.time_created, acquiredAt),
        gte(MessageTable.time_updated, acquiredAt),
        or(isNull(MessageTable.recovery_state), eq(MessageTable.recovery_state, "assistant_open")),
        updatedCursor === undefined ? undefined : or(
          lt(MessageTable.time_updated, updatedCursor.updated),
          and(eq(MessageTable.time_updated, updatedCursor.updated), lt(MessageTable.id, updatedCursor.id)),
        ),
      ))
      .orderBy(desc(MessageTable.time_updated), desc(MessageTable.id))
      .limit(RECOVERY_SCAN_PAGE_SIZE).all().pipe(Effect.orDie)
    for (const row of page) {
      if (!row.data || typeof row.data !== "object" ||
          (row.data.role !== "assistant" && row.data.role !== "user"))
        return { state: "unverifiable", reason: "ambiguous older V1 transcript update" }
      if (row.data.role === "user") {
        if (row.recoveryState !== null)
          return { state: "unverifiable", reason: "older V1 recovery projection disagrees with role" }
        continue
      }
      const decoded = decodeAssistant({ ...row.data, id: row.id, sessionID: row.sessionID })
      if (Option.isNone(decoded))
        return { state: "unverifiable", reason: "unreadable older V1 assistant state" }
      if (decoded.value.time.completed === undefined) {
        if (verifiedOlderSteps.has(row.id)) continue
        return { state: "unverifiable", reason: "unfinished pre-acquisition V1 assistant updated during generation" }
      }
      if (row.recoveryState !== null)
        return { state: "unverifiable", reason: "older V1 recovery projection disagrees with completion" }
    }
    if (page.length < RECOVERY_SCAN_PAGE_SIZE) break
    updatedCursor = { updated: page.at(-1)!.updated, id: page.at(-1)!.id }
    yield* Effect.yieldNow
  }

  // NTP corrections and restored snapshots can put wall-clock now *before*
  // the originally recorded request time. A recovery settlement can never
  // precede its own assistant creation timestamp in either projection.
  const wallClock = DateTime.toEpochMillis(yield* DateTime.now)
  const completed = Math.max(wallClock, acquiredAt,
    ...current.map((entry) => entry.created),
    ...pending.map((info) => info.time.created),
  )
  const now = DateTime.makeUnsafe(completed)
  for (const item of current) {
    yield* events.publish(SessionEvent.Step.Failed, {
      sessionID,
      assistantMessageID: item.id,
      timestamp: now,
      error: { type: "unknown", message: "Assistant generation interrupted by executor termination" },
    })
  }
  for (const info of pending) {
    info.time.completed = completed
    info.error ??= {
      name: "MessageAbortedError",
      data: { message: "Assistant generation interrupted by executor termination" },
    }
    yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info })
  }
  return { state: "sealed", current: current.length, v1: pending.length }
})
