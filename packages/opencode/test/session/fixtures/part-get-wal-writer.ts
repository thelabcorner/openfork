/**
 * Test-only second-process WAL writer for the Part GET oracle.
 * Holds an uncommitted INSERT until the parent creates the release marker.
 */
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"

const [filename, ready, release] = process.argv.slice(2)
if (!filename || !ready || !release) throw new Error("missing fixture arguments")

const db = new Database(filename, { readwrite: true })
try {
  db.run("PRAGMA journal_mode = WAL")
  db.run("PRAGMA busy_timeout = 0")
  db.run("BEGIN IMMEDIATE")
  db.run(
    `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
     VALUES (?,?,?,?,?,?)`,
    [
      "prt_part_oracle_wal_child",
      "msg_part_oracle_wal_child",
      "ses_part_oracle_wal_child",
      2,
      2,
      JSON.stringify({ type: "text", text: "uncommitted-child" }),
    ],
  )
  await Bun.write(ready, "ready")
  const deadline = Date.now() + 20_000
  while (!existsSync(release) && Date.now() < deadline) await Bun.sleep(25)
  db.run("ROLLBACK")
} finally {
  if (db.inTransaction) db.run("ROLLBACK")
  db.close()
}
