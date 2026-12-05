/**
 * Offline-only canonical OXP ledger schema compiler.
 *
 * --write regenerates the reviewed immutable SQL snapshot from *the current*
 * Core in-memory migrations. Default verifies the checked-in snapshot exactly;
 * CI fails on upstream EventV2/OXP drift until migration owners review it.
 *
 * No user DB reads, no automatic migrations, no production writes.
 */
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Effect } from "effect"
import { Database } from "../src/database/database"
import { OxpLedgerSchemaSnapshot } from "../src/oxp-activity/ledger-schema-snapshot"

const output = join(import.meta.dir, "../src/oxp-activity/ledger-schema.generated.json")
const snapshot = await Effect.runPromise(
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    return yield* OxpLedgerSchemaSnapshot.capture(db)
  }).pipe(Effect.provide(Database.layerFromPath(":memory:"))),
)
const serial = JSON.stringify(snapshot, null, 2) + "\n"
if (process.argv.includes("--write")) {
  await writeFile(output, serial, "utf8")
  console.log(
    JSON.stringify({
      status: "generated",
      tables: snapshot.tables.length,
      statements: snapshot.statements.length,
      digest: snapshot.schemaDigest,
    }),
  )
} else {
  const current = await readFile(output, "utf8")
  if (current !== serial)
    throw new Error(
      "Standalone OXP ledger schema drifted from canonical Core migration; regenerate and review the authoritative schema change",
    )
  console.log(
    JSON.stringify({
      status: "verified",
      tables: snapshot.tables.length,
      statements: snapshot.statements.length,
      digest: snapshot.schemaDigest,
    }),
  )
}
