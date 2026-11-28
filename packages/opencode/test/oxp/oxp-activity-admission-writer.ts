/**
 * Real second-process WAL writer for the disposable OXP admission fixture.
 *
 * Deliberately imports only bun:sqlite so it cannot initialize OpenFork
 * services, production paths, Electron, or a sidecar. The parent creates the
 * probe table and waits for READY before measuring.
 */
import { Database as Native } from "bun:sqlite"

const [filename, mode, durationText, holdText, releaseText] = process.argv.slice(2)
if (!filename || !mode) {
  console.error("usage: writer <db> <hold|loop> [durationMs] [holdMs] [releaseMs]")
  process.exit(64)
}

const durationMs = Math.max(0, Number(durationText ?? 2_000) || 0)
const holdMs = Math.max(1, Number(holdText ?? 60) || 60)
const releaseMs = Math.max(1, Number(releaseText ?? 20) || 20)
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const db = new Native(filename)
db.exec("PRAGMA busy_timeout = 25")
db.exec("PRAGMA foreign_keys = ON")

function writeOnce() {
  db.exec("BEGIN IMMEDIATE")
  try {
    db.exec("UPDATE oxp_admission_bench_writer SET value = value + 1 WHERE id = 1")
    db.exec("COMMIT")
    return true
  } catch (cause) {
    try {
      db.exec("ROLLBACK")
    } catch {}
    if (cause && typeof cause === "object" && (cause as { code?: unknown }).code === "SQLITE_BUSY") return false
    throw cause
  }
}

async function main() {
  // Prove the parent-created table is visible before the parent starts timing.
  const row = db.query("SELECT value FROM oxp_admission_bench_writer WHERE id = 1").get()
  if (row === null) throw new Error("writer probe row is missing")
  process.stdout.write(`READY pid=${process.pid}\n`)

  if (mode === "hold") {
    db.exec("BEGIN IMMEDIATE")
    db.exec("UPDATE oxp_admission_bench_writer SET value = value + 1 WHERE id = 1")
    process.stdout.write(`LOCKED\n`)
    await sleep(Math.max(1, durationMs))
    db.exec("COMMIT")
    process.stdout.write(`COMMITTED\n`)
    return
  }

  const deadline = Date.now() + durationMs
  let cycles = 0
  let busy = 0
  while (Date.now() < deadline) {
    try {
      db.exec("BEGIN IMMEDIATE")
      db.exec("UPDATE oxp_admission_bench_writer SET value = value + 1 WHERE id = 1")
      await sleep(holdMs)
      db.exec("COMMIT")
      cycles++
    } catch (cause) {
      try {
        db.exec("ROLLBACK")
      } catch {}
      if (cause && typeof cause === "object" && (cause as { code?: unknown }).code === "SQLITE_BUSY") busy++
      else throw cause
    }
    await sleep(releaseMs)
  }
  process.stdout.write(`DONE cycles=${cycles} busy=${busy}\n`)
}

main()
  .catch((cause) => {
    console.error(cause instanceof Error ? cause.message : String(cause))
    process.exitCode = 1
  })
  .finally(() => {
    try {
      db.close()
    } catch {}
  })
