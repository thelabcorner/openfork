/**
 * Independent disposable SQLite/WAL writer-hold control. Holds the OS writer
 * reservation while the parent compares real Core db and readDb lanes.
 */
import { Database } from "bun:sqlite"
const filename = process.argv[2]
const holdMs = Number(process.argv[3] ?? 0)
if (!filename || !Number.isFinite(holdMs) || holdMs < 0 || holdMs > 5000) throw Error("bad writer fixture args")
const db = new Database(filename)
db.exec("PRAGMA busy_timeout = 1000")
db.exec("BEGIN IMMEDIATE")
try {
  db.exec("UPDATE p0_read_isolation_probe SET value = value + 1 WHERE id = 1")
  console.log("LOCKED")
  await Bun.sleep(holdMs)
  db.exec("COMMIT")
  console.log("RELEASED")
} catch (e) {
  try { db.exec("ROLLBACK") } catch {}
  throw e
} finally { db.close() }
