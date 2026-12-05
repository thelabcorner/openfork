/**
 * Offline-only, minimized OXP/EventV2 database schema installation.
 *
 * Canonical SQL and trigger definitions are snapshotted from Core's real
 * migrations by script/generate-oxp-ledger-schema.ts, not independently
 * re-authored. Production openExisting() NEVER calls this installer.
 *
 * This installer does not copy history, assert a safe migration, activate a
 * generation or authorize a running OXP host. It creates PREPARED state only.
 */
export * as OxpLedgerSchema from "./ledger-schema"

import { Effect } from "effect"
import { sql } from "drizzle-orm"
import type { DatabaseShape } from "../database/database"
import raw from "./ledger-schema.generated.json"
import { OxpLedgerSchemaSnapshot } from "./ledger-schema-snapshot"
import { OxpLedgerGeneration } from "./ledger-generation"
import { OxpLedgerDispatch } from "./ledger-dispatch"
import { OxpLedgerChangeSequenceDDL } from "./ledger-change-sequence-ddl"

const snapshot = raw as unknown as OxpLedgerSchemaSnapshot.Snapshot

export class InvalidSchemaSnapshot extends Error {
  readonly _tag = "OXP_LEDGER_SCHEMA_REJECTED"
  constructor(message: string) {
    super(message)
    this.name = "InvalidSchemaSnapshot"
  }
}

export function reviewedSnapshot() {
  const { schemaDigest, ...content } = snapshot
  if (
    !/^[0-9a-f]{64}$/.test(schemaDigest) ||
    OxpLedgerSchemaSnapshot.digest(content) !== schemaDigest ||
    snapshot.formatVersion !== 1 ||
    snapshot.tables.length < 17 ||
    snapshot.statements.filter((row) => row.kind === "table").length !== snapshot.tables.length
  ) {
    throw new InvalidSchemaSnapshot("generated OXP ledger schema manifest failed integrity validation")
  }
  // Future canonical Core migrations must not silently introduce new original
  // OXP projection tables with no private change sequence trigger.
  try { OxpLedgerChangeSequenceDDL.assertCoverage(snapshot.tables) }
  catch { throw new InvalidSchemaSnapshot("canonical OXP table lacks private change-sequence coverage") }
  return snapshot
}

/**
 * Mandatory read-only activation gate. A plausible generation row alone is
 * insufficient: a stale migration, modified trigger or missing FK index could
 * otherwise masquerade as the exact EventV2/OXP ledger schema reviewed here.
 * Names/DDL are the canonical sqlite_master representation generated from
 * the authoritative Core migration. No source or user data is emitted.
 */
export function requireCanonicalSchema(db: DatabaseShape) {
  return Effect.gen(function* () {
    const schema = reviewedSnapshot()
    const rows = yield* db
      .all<{
        type: "table" | "index" | "trigger"
        name: string
        sql: string
      }>(
        "SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
      )
      .pipe(Effect.orDie)
    const expected = new Map(schema.statements.map((row) => [row.kind + ":" + row.name, row.sql]))
    expected.set("table:" + OxpLedgerGeneration.TABLE, OxpLedgerGeneration.MIGRATION_DDL)
    for (const item of OxpLedgerDispatch.REVIEWED_DDL) expected.set(item.kind + ":" + item.name, item.sql)
    if (rows.length !== expected.size) {
      throw new InvalidSchemaSnapshot(
        `OXP ledger physical schema has missing or unexpected objects (expected ${expected.size}, observed ${rows.length})`,
      )
    }
    for (const row of rows) {
      const ddl = expected.get(row.type + ":" + row.name)
      if (!ddl || ddl.trim() !== row.sql.trim()) {
        throw new InvalidSchemaSnapshot("OXP ledger physical schema differs from pinned Core migration")
      }
    }
    const seeded = yield* db
      .get<{
        id: number
        contract_version: number
        enabled: number
        activated_at: number | null
      }>("SELECT id, contract_version, enabled, activated_at FROM event_payload_contract WHERE id = 1")
      .pipe(Effect.orDie)
    if (
      !seeded ||
      seeded.id !== 1 ||
      seeded.contract_version !== 3 ||
      ![0, 1].includes(seeded.enabled) ||
      (seeded.enabled === 0 && seeded.activated_at !== null) ||
      (seeded.enabled === 1 && seeded.activated_at === null)
    ) {
      throw new InvalidSchemaSnapshot("OXP ledger canonical payload-contract state is invalid")
    }
    return { schemaDigest: schema.schemaDigest, objects: expected.size } as const
  })
}

export interface PrepareInput {
  readonly canonicalMainFilename: string
  readonly generation: number
  readonly manifestDigest: string
  readonly createdAt: number
}

/** Must be called only by the offline migration coordinator after exclusive
 * source/target quiescence. One IMMEDIATE transaction creates tables, indexes,
 * triggers, disabled canonical payload contract, and the PREPARED generation.
 * Any error rolls back *everything*; no partial schema publication.
 */
export function prepareOffline(db: DatabaseShape, input: PrepareInput) {
  return Effect.gen(function* () {
    const source = reviewedSnapshot()
    if (
      !Number.isSafeInteger(input.generation) ||
      input.generation <= 0 ||
      !Number.isSafeInteger(input.createdAt) ||
      input.createdAt <= 0 ||
      !/^[0-9a-f]{64}$/.test(input.manifestDigest) ||
      !input.canonicalMainFilename
    ) {
      throw new InvalidSchemaSnapshot("missing externally pinned, positive offline migration identity")
    }
    const journal = yield* db.get<{ journal_mode: string }>("PRAGMA journal_mode").pipe(Effect.orDie)
    if (journal?.journal_mode?.toLowerCase() !== "wal") {
      throw new InvalidSchemaSnapshot("offline ledger installation requires WAL mode")
    }
    return yield* db
      .transaction(
        (tx) =>
          Effect.gen(function* () {
            const existing = yield* tx
              .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
              .pipe(Effect.orDie)
            if (existing.length > 0) {
              throw new InvalidSchemaSnapshot("refusing to install OXP schema over existing tables/history")
            }
            for (const row of source.statements) yield* tx.run(row.sql).pipe(Effect.orDie)
            // OXP-ledger-only dispatch protocol: never included in the legacy
            // Session database or inferred from the EventV2 schema snapshot.
            for (const row of OxpLedgerDispatch.REVIEWED_DDL) yield* tx.run(row.sql).pipe(Effect.orDie)
            const seed = source.initialEventPayloadContract
            yield* tx
              .run(
                `INSERT INTO event_payload_contract (id,enabled,contract_version,activated_at) VALUES (${seed.id},${seed.enabled},${seed.contract_version},NULL)`,
              )
              .pipe(Effect.orDie)
            yield* tx.run(OxpLedgerGeneration.MIGRATION_DDL).pipe(Effect.orDie)
            yield* tx
              .run(
                sql`
        INSERT INTO oxp_ledger_generation (id, format_version, generation, source_path_digest, manifest_digest, state, created_at)
        VALUES (1,1,${input.generation},${OxpLedgerGeneration.sourceDigest(input.canonicalMainFilename)},${input.manifestDigest},'prepared',${input.createdAt})
      `,
              )
              .pipe(Effect.orDie)
            return { state: "prepared" as const, schemaDigest: source.schemaDigest, tables: source.tables.length }
          }),
        { behavior: "immediate" },
      )
      .pipe(Effect.orDie)
  })
}
