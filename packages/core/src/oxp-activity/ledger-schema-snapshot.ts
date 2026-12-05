/**
 * Offline-only extraction of the smallest OXP+EventV2 schema from the
 * authoritative, disposable Core migration database. Runtime never imports
 * this inspector or opens the native Session schema to generate SQL.
 */
export * as OxpLedgerSchemaSnapshot from "./ledger-schema-snapshot"

import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { DatabaseShape } from "../database/database"

const rootTable = (name: string) => name === "event" || name.startsWith("event_") || name.startsWith("oxp_")
const forbidden = new Set(["session", "session_message", "message", "part", "project", "workspace", "task"])
type SchemaRow = {
  name: string
  type: "table" | "index" | "trigger"
  tbl_name: string
  sql: string | null
}
export type Statement = { readonly kind: "table" | "index" | "trigger"; readonly name: string; readonly sql: string }
export interface Snapshot {
  readonly formatVersion: 1
  readonly tables: readonly string[]
  readonly statements: readonly Statement[]
  readonly initialEventPayloadContract: {
    readonly id: number
    readonly enabled: number
    readonly contract_version: number
    readonly activated_at: number | null
  }
  readonly schemaDigest: string
}

export function digest(value: Omit<Snapshot, "schemaDigest">): string {
  return createHash("sha256").update("openfork:oxp-ledger-schema:v1\0").update(JSON.stringify(value)).digest("hex")
}

export function capture(db: DatabaseShape) {
  return Effect.gen(function* () {
    const rows = yield* db
      .all<SchemaRow>(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY type,name",
      )
      .pipe(Effect.orDie)
    const tableRows = rows.filter((row) => row.type === "table")
    const candidates = new Map(tableRows.map((row) => [row.name, row]))
    const names = new Set(tableRows.filter((row) => rootTable(row.name)).map((row) => row.name))
    const queue = Array.from(names)

    // Foreign-key closure is owned by the *actual migrated source schema*,
    // not a hand-copied list. A future OXP migration referencing a native
    // Session table must fail the generator instead of importing that table.
    for (let index = 0; index < queue.length; index++) {
      const name = queue[index]!
      const fks = yield* db.all<{ table: string }>(`PRAGMA foreign_key_list("${name}")`).pipe(Effect.orDie)
      for (const fk of fks) {
        if (forbidden.has(fk.table)) throw new Error(`OXP schema unexpectedly depends on native table ${fk.table}`)
        if (!candidates.has(fk.table)) throw new Error(`OXP schema missing foreign-key table ${fk.table}`)
        if (!names.has(fk.table)) {
          names.add(fk.table)
          queue.push(fk.table)
        }
      }
    }
    const tables = Array.from(names).sort()
    const statements: Statement[] = []
    for (const name of tables) {
      const row = candidates.get(name)
      if (!row?.sql) throw new Error(`OXP schema table missing canonical DDL: ${name}`)
      statements.push({ kind: "table", name, sql: row.sql })
    }
    for (const kind of ["index", "trigger"] as const) {
      for (const row of rows.filter((item) => item.type === kind && names.has(item.tbl_name) && item.sql !== null)) {
        if (!row.sql) throw new Error(`OXP schema ${kind} missing DDL ${row.name}`)
        statements.push({ kind, name: row.name, sql: row.sql })
      }
    }
    const initial = yield* db
      .get<{
        id: number
        enabled: number
        contract_version: number
        activated_at: number | null
      }>("SELECT id,enabled,contract_version,activated_at FROM event_payload_contract WHERE id=1")
      .pipe(Effect.orDie)
    if (
      !initial ||
      initial.id !== 1 ||
      initial.enabled !== 0 ||
      initial.activated_at !== null ||
      initial.contract_version !== 3
    ) {
      throw new Error("Canonical EventV2 payload contract seed is not a disabled version-3 row")
    }
    const content = {
      formatVersion: 1 as const,
      tables,
      statements,
      initialEventPayloadContract: initial,
    }
    return { ...content, schemaDigest: digest(content) } satisfies Snapshot
  })
}
