/** Disposable WAL writer. Release is an explicit parent command, never a timer. */
import { Database as Native } from "bun:sqlite"

const filename = process.argv[2]
if (!filename) throw new Error("usage: writer <disposable fixture database>")
const db = new Native(filename)
let locked = false
try {
  db.exec("PRAGMA busy_timeout = 25")
  db.exec("BEGIN IMMEDIATE")
  locked = true
  db.exec("UPDATE oxp_admission_bench_writer SET value = value + 1 WHERE id = 1")
  process.stdout.write("LOCKED\n")
  let command = ""
  for await (const chunk of process.stdin) {
    command += String(chunk)
    if (!command.includes("\n")) continue
    if (command.trim() !== "release") throw new Error("unexpected writer command")
    db.exec("ROLLBACK")
    locked = false
    process.stdout.write("RELEASED\n")
    break
  }
  if (locked) throw new Error("writer input closed before explicit release")
} finally {
  if (locked) db.exec("ROLLBACK")
  db.close()
}
