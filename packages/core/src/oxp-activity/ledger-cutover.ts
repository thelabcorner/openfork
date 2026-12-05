/**
 * Read-only, fail-closed migration inventory for physically isolated OXP WAL.
 *
 * A zero-count result is NOT a cutover authorization: an active old OXP host
 * can insert into the former owner immediately after this snapshot. The
 * migration coordinator must acquire an exclusive cross-process generation
 * fence and validate source/target digests under that fence before switching
 * any read, writer, event subscriber, or deletion path.
 */
export * as OxpLedgerCutover from "./ledger-cutover"

import { Effect } from "effect"
import type { DatabaseShape } from "../database/database"

const TABLES = [
  "oxp_parent_activity",
  "oxp_correlation_ref",
  "oxp_invocation",
  "oxp_invocation_detail",
  "oxp_invocation_link",
  "oxp_history_payload",
  "oxp_history_outbox",
  "oxp_history_payload_snapshot",
] as const

type TableName = (typeof TABLES)[number]
export type Counts = Readonly<Record<TableName | "durableHistoryEvents", number>>
export interface Inventory {
  readonly counts: Counts
  readonly hasRecords: boolean
  readonly pendingOutbox: number
}

/** Snapshot inventory: no write, schema migration, bootstrap, or ledger create.
 * Input handles must already have been legitimately opened by their owners.
 */
export function inventory(db: DatabaseShape) {
  return Effect.gen(function* () {
    const counts: Record<string, number> = Object.create(null)
    for (const table of TABLES) {
      const exists = yield* db
        .get<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`)
        .pipe(Effect.orDie)
      if (!exists) return yield* Effect.die(new Error(`OXP ledger preflight: required schema missing: ${table}`))
      const row = yield* db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM "${table}"`).pipe(Effect.orDie)
      if (!row || !Number.isSafeInteger(row.count) || row.count < 0) {
        return yield* Effect.die(new Error(`OXP ledger preflight: invalid count from ${table}`))
      }
      counts[table] = row.count
    }
    const eventsTable = yield* db
      .get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='event'")
      .pipe(Effect.orDie)
    if (!eventsTable) return yield* Effect.die(new Error("OXP ledger preflight: missing durable EventV2 schema"))
    const events = yield* db
      .get<{ count: number }>("SELECT COUNT(*) AS count FROM event WHERE type LIKE 'oxpHistory.%'")
      .pipe(Effect.orDie)
    counts.durableHistoryEvents = events?.count ?? -1
    const pending = yield* db
      .get<{
        count: number
      }>("SELECT COUNT(*) AS count FROM oxp_history_outbox WHERE status IN ('pending', 'quarantined')")
      .pipe(Effect.orDie)
    if (
      !Number.isSafeInteger(counts.durableHistoryEvents) ||
      counts.durableHistoryEvents < 0 ||
      !pending ||
      !Number.isSafeInteger(pending.count) ||
      pending.count < 0
    ) {
      return yield* Effect.die(new Error("OXP ledger preflight: inconsistent durable event or outbox counts"))
    }
    return {
      counts: counts as unknown as Counts,
      hasRecords: Object.values(counts).some((count) => count > 0),
      pendingOutbox: pending.count,
    } satisfies Inventory
  })
}

export type Decision =
  | "MIGRATION_REQUIRED"
  | "SPLIT_BRAIN_RISK"
  | "EXISTING_LEDGER_UNVERIFIED"
  | "EMPTY_CANDIDATE_UNFENCED"

/**
 * Pure, conservative classification only. All decisions prohibit production
 * cutover until a separately implemented durable generation/peer fence and
 * exact source->target migration verification grants authority.
 */
export function assess(main: Inventory, ledger: Inventory) {
  const decision: Decision =
    main.hasRecords && ledger.hasRecords
      ? "SPLIT_BRAIN_RISK"
      : main.hasRecords
        ? "MIGRATION_REQUIRED"
        : ledger.hasRecords
          ? "EXISTING_LEDGER_UNVERIFIED"
          : "EMPTY_CANDIDATE_UNFENCED"
  return {
    decision,
    cutoverAuthorized: false as const,
    source: main,
    target: ledger,
    note: "Inventory is read-only and not a writer fence. Never infer zero active writers, complete migration, history ownership or permitted cutover from matching counts alone.",
  }
}
