/**
 * Test-only two-process reader for the v3.7 snapshot oracle.
 *
 * Opens one deferred SQLite read transaction, reads the legacy payload state,
 * signals readiness, waits for the verifier to CAS legacy->ready, reads again
 * (the snapshot must still say legacy), then commits. One JSON line on stdout.
 */
import { Database as NativeSQLite } from "bun:sqlite"
import { existsSync, writeFileSync } from "node:fs"

type Input = {
  readonly db: string
  readonly payloadID: string
  readonly readyPath: string
  readonly releasePath: string
}

const raw = process.argv[2]
if (raw === undefined || raw.length === 0) {
  process.stderr.write("missing reader child input\n")
  process.exit(2)
}
const input = JSON.parse(raw) as Input
const db = new NativeSQLite(input.db)
db.exec("PRAGMA busy_timeout = 5000")
db.exec("BEGIN")
const read = () =>
  db.query("SELECT state, refs FROM event_payload_meta WHERE payload_id = ?").get(input.payloadID) as
    | { state: string; refs: number }
    | null
const before = read()
writeFileSync(input.readyPath, JSON.stringify(before))
for (;;) {
  if (existsSync(input.releasePath)) break
  await Bun.sleep(10)
}
const after = read()
db.exec("COMMIT")
db.close()
process.stdout.write(JSON.stringify({ before, after }) + "\n")
process.exit(0)
