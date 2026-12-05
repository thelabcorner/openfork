/**
 * Disposable cross-process fixture for the S1a.2 outbox persistence contract.
 *
 * Modes:
 * - insert: one native SQLite writer attempts a real outbox insert against the
 *   current schema; reports ok/conflict/error as JSON.
 * - reader: opens the database read-only, holds a real read transaction, and
 *   waits for a `release` line so the parent can run the outbox migration while
 *   a reader holds its WAL snapshot.
 *
 * No production paths, no live application, no schema creation.
 */
import { Database as NativeSQLite } from "bun:sqlite"

type InsertInput = {
  readonly mode: "insert"
  readonly db: string
  readonly activityID: string
  readonly invocationID: string
  readonly kind: "admitted" | "settled"
  readonly eventID: string
}

type ReaderInput = {
  readonly mode: "reader"
  readonly db: string
}

type Input = InsertInput | ReaderInput

const raw = process.argv[2]
if (raw === undefined || raw.length === 0) {
  process.stderr.write("missing outbox contract fixture input\n")
  process.exit(2)
}
const input = JSON.parse(raw) as Input
const emit = (payload: Record<string, unknown>) => {
  process.stdout.write(JSON.stringify(payload) + "\n")
}

const commands = (() => {
  const pending: string[] = []
  const waiters: Array<(line: string | null) => void> = []
  const decoder = new TextDecoder()
  let buffer = ""
  let closed = false
  const deliver = (line: string | null) => {
    const waiter = waiters.shift()
    if (waiter) waiter(line)
    else if (line !== null) pending.push(line)
  }
  void (async () => {
    const reader = Bun.stdin.stream().getReader()
    try {
      for (;;) {
        const result = await reader.read()
        if (result.done) break
        if (result.value === undefined) continue
        buffer += decoder.decode(result.value, { stream: true })
        for (;;) {
          const index = buffer.indexOf("\n")
          if (index < 0) break
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (line.length > 0) deliver(line)
        }
      }
    } finally {
      closed = true
      for (const waiter of waiters.splice(0)) waiter(null)
    }
  })()
  return {
    next: () =>
      new Promise<string | null>((resolve) => {
        const queued = pending.shift()
        if (queued !== undefined) resolve(queued)
        else if (closed) resolve(null)
        else waiters.push(resolve)
      }),
  }
})()

if (input.mode === "insert") {
  const db = new NativeSQLite(input.db)
  try {
    db.exec("PRAGMA busy_timeout = 2000")
    db.query(
      `INSERT INTO oxp_history_outbox
        (activity_id, invocation_id, kind, event_id, event_type, event_version,
         canonical_version, digest_algorithm, payload_digest, payload_bytes,
         payload_storage, payload_inline, payload_ref, status, attempts,
         next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, 1, 1, 'sha256', ?, 3, 'inline', ?, NULL, 'pending', 0, 0, 1)`,
    ).run(
      input.activityID,
      input.invocationID,
      input.kind,
      input.eventID,
      input.kind === "admitted" ? "oxpHistory.invocation.admitted" : "oxpHistory.invocation.settled",
      "a".repeat(64),
      new Uint8Array([1, 2, 3]),
    )
    emit({ mode: "insert", outcome: "ok", eventID: input.eventID })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const conflict = /UNIQUE|constraint failed/i.test(message)
    emit({ mode: "insert", outcome: conflict ? "conflict" : "error", eventID: input.eventID, message })
  } finally {
    db.close()
  }
  process.exit(0)
}

if (input.mode === "reader") {
  let db: NativeSQLite | undefined
  try {
    db = new NativeSQLite(input.db, { readonly: true })
    db.exec("PRAGMA busy_timeout = 100")
    db.exec("BEGIN")
    const row = db.query("SELECT count(*) AS n FROM oxp_invocation").get() as { n: number }
    emit({ mode: "reader", outcome: "ready", rows: row.n })
    const line = await commands.next()
    if (line !== "release") {
      emit({ mode: "reader", outcome: "error", message: `expected release, got ${line ?? "EOF"}` })
      process.exit(1)
    }
    db.exec("ROLLBACK")
    db.close()
    db = undefined
    emit({ mode: "reader", outcome: "released" })
    process.exit(0)
  } catch (error) {
    emit({
      mode: "reader",
      outcome: "error",
      message: error instanceof Error ? error.message : String(error),
    })
    try {
      db?.close()
    } catch {}
    process.exit(1)
  }
}

process.stderr.write(`unknown outbox contract fixture mode\n`)
process.exit(2)
