export * as SessionV1RecoveryProjection from "./v1-recovery-projection"

import { and, asc, eq, gt, isNull, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { Database } from "../database/database"
import { resolveProjectionRef } from "../event"
import { SessionV1 } from "../v1/session"
import { MessageTable, SessionV1RecoveryBackfillTable } from "./sql"

/**
 * An optional, restartable historical backfill. Canonical MessageUpdated events
 * already write recovery_state for every new V1 message. Historical NULL means
 * UNKNOWN, not complete, and is always inspected by SessionRecoveryTurn.
 *
 * Never hold a long migration transaction over multi-GiB history. Read a small
 * rowid page and certify each record with an exact source-data CAS. If the
 * producer updated a row after our read, its own projection wins. If the row is
 * opaque, malformed, or too large to hydrate economically, leave it uncertified.
 * A crash before the cursor update only causes safe reinspection.
 *
 * This projection is an acceleration, not an execution authority: the core
 * SessionExecutionOwner generation fence and recovery transcript proof remain
 * authoritative. A completed cursor is never used to infer missing work.
 */
const PAGE_LIMIT = 128
const MAX_HISTORICAL_PAYLOAD_BYTES = 1_048_576

type Writer = Pick<Database.Interface["db"], "select" | "insert" | "update">

export const repairChunk = Effect.fn("SessionV1RecoveryProjection.repairChunk")(function* (
  db: Writer,
  requested = PAGE_LIMIT,
) {
  const limit = Math.max(1, Math.min(PAGE_LIMIT, Math.floor(requested)))
  const state = yield* db.select().from(SessionV1RecoveryBackfillTable)
    .where(eq(SessionV1RecoveryBackfillTable.id, 1)).get().pipe(Effect.orDie)
  if (!state) {
    yield* db.insert(SessionV1RecoveryBackfillTable)
      .values({ id: 1, watermark_rowid: 0 })
      .onConflictDoNothing().run().pipe(Effect.orDie)
  }
  const watermark = state?.watermark_rowid ?? 0
  const rows = yield* db.select({
    rowid: sql<number>`rowid`,
    id: MessageTable.id,
    sessionID: MessageTable.session_id,
    recoveryState: MessageTable.recovery_state,
    opaque: MessageTable.context_opaque,
    bytes: sql<number>`length(CAST(${MessageTable.data} AS BLOB))`,
  }).from(MessageTable)
    .where(gt(sql<number>`rowid`, watermark))
    .orderBy(asc(sql<number>`rowid`))
    .limit(limit).all().pipe(Effect.orDie)

  const decode = Schema.decodeUnknownOption(SessionV1.Info)
  let certified = 0
  let unknown = 0
  for (const row of rows) {
    if (row.recoveryState !== null) continue
    if (row.bytes > MAX_HISTORICAL_PAYLOAD_BYTES) {
      unknown++
      continue
    }
    const source = yield* db.select({ data: MessageTable.data })
      .from(MessageTable).where(eq(MessageTable.id, row.id)).get().pipe(Effect.orDie)
    if (!source) continue // deleted concurrently
    // OPCL can externalize old message JSON. Rehydration validates the stored
    // reference; any missing/corrupt ref remains UNKNOWN. This maintenance
    // path is explicitly opt-in and never bypasses an opaque recovery record.
    const canonical = row.opaque
      ? yield* resolveProjectionRef(db, row.sessionID, "message.data", source.data).pipe(
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      : source.data
    if (!canonical || typeof canonical !== "object" || Array.isArray(canonical) ||
        JSON.stringify(canonical).length > MAX_HISTORICAL_PAYLOAD_BYTES) {
      unknown++
      continue
    }
    const parsed = decode({ ...canonical, id: row.id, sessionID: row.sessionID })
    if (Option.isNone(parsed)) {
      unknown++
      continue
    }
    const info = parsed.value
    const recoveryState = info.role === "user" ? "user" as const
      : info.time.completed === undefined ? "assistant_open" as const : "assistant_closed" as const
    const updated = yield* db.update(MessageTable)
      .set({ recovery_state: recoveryState })
      .where(and(
        eq(MessageTable.id, row.id),
        isNull(MessageTable.recovery_state),
        eq(MessageTable.data, source.data),
      ))
      .returning({ id: MessageTable.id }).get().pipe(Effect.orDie)
    if (updated) certified++
  }

  const last = rows.at(-1)?.rowid ?? watermark
  if (last > watermark) {
    yield* db.update(SessionV1RecoveryBackfillTable)
      .set({ watermark_rowid: last })
      .where(eq(SessionV1RecoveryBackfillTable.id, 1))
      .run().pipe(Effect.orDie)
  }
  return { scanned: rows.length, certified, unknown, done: rows.length < limit } as const
})
