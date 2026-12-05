/**
 * Read-only canonical SQLite schema audit for the standalone OXP ledger.
 * Uses an ephemeral in-memory native migration, never an on-disk user DB.
 */
import { Effect } from "effect"
import { Database } from "../src/database/database"

const report = await Effect.runPromise(
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const all = yield* db.all<{ name: string; type: string; tbl_name: string; sql: string | null }>(
      "SELECT name,type,tbl_name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY type,name",
    )
    const candidates = all.filter(
      (row) =>
        row.type === "table" && (row.name === "event" || row.name.startsWith("event_") || row.name.startsWith("oxp_")),
    )
    for (const name of ["semantic_entity", "semantic_aggregate", "event_payload_contract"]) {
      const matches = yield* db.get<{ count: number }>(`SELECT count(*) AS count FROM "${name}"`)
      console.log("SEED:", name, matches?.count ?? 0)
    }
    const tables = []
    for (const item of candidates) {
      const fks = yield* db.all<{ table: string }>(`PRAGMA foreign_key_list("${item.name}")`)
      tables.push({
        name: item.name,
        fks: [...new Set(fks.map((row) => row.table))],
        indexes: all.filter((row) => row.type === "index" && row.tbl_name === item.name).length,
        triggers: all.filter((row) => row.type === "trigger" && row.tbl_name === item.name).length,
        ddlBytes: Buffer.byteLength(item.sql ?? "", "utf8"),
      })
    }
    return { tableCount: candidates.length, totalTables: all.filter((r) => r.type === "table").length, tables }
  }).pipe(Effect.provide(Database.layerFromPath(":memory:"))),
)
console.log(JSON.stringify(report, null, 2))
