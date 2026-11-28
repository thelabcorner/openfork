import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseShape } from "../database/database"
import type { SqliteMaintenanceQuietGate } from "../database/sqlite-maintenance"
import { OxpInvocationDetailTable } from "./sql"

export interface PruneOptions {
  readonly now?: number
  readonly maxRows?: number
  readonly maxAgeMs?: number
  readonly batchSize?: number
  readonly maxRowsPerPass?: number
  readonly quietGate?: SqliteMaintenanceQuietGate
}

export interface PruneResult {
  readonly before: number
  readonly after: number
  readonly removed: number
  readonly hitPassLimit: boolean
}

const countDetails = (db: DatabaseShape) =>
  db
    .select({ count: sql<number>`count(*)` })
    .from(OxpInvocationDetailTable)
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => Number(row?.count ?? 0)),
    )

/**
 * Permanent OXP execution history: the 16,384-row / 14-day purge was removed.
 * Kept as a no-op for API compatibility so existing imports keep working.
 * It never deletes detail rows, never projects (the durable backfill owns
 * scalar attribution), and logs nothing destructive.
 */
export const pruneInvocationDetails = Effect.fnUntraced(function* (db: DatabaseShape, _options: PruneOptions = {}) {
  const before = yield* countDetails(db)
  return {
    before,
    after: before,
    removed: 0,
    hitPassLimit: false,
  } satisfies PruneResult
})

/**
 * Retention loop is disabled by design. Permanent history is retained until
 * the user explicitly deletes it (archive/deleteHistory); no automatic
 * purge, expiry, or quota deletion remains.
 */
export function runInvocationDetailRetentionLoop(_filename: string) {
  return Effect.void
}