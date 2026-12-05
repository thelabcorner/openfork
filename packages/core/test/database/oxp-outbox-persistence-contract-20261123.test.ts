/**
 * S1a.2 RED executable persistence contract for the OXP history outbox.
 *
 * These tests intentionally assert the corrected S1b contract against the
 * current S1a dormant schema. They are expected to fail on the current schema
 * and pass only after the schema/migration owner lands:
 * - BLOB payload_inline with exact byte length equality and 64KiB boundary
 * - activity_id FK ON DELETE RESTRICT
 * - immutable content-addressed snapshot store/reference lifetime
 * - enum/positive/status/timestamp CHECKs and digest hex validation
 * - pending/retry partial indexes
 *
 * Payload bounds per storage-auditor correction: inline 1..64KiB; snapshot and
 * content-addressed 64KiB+1..1MiB (canonical MAX_CANONICAL_BYTES). `refs` is
 * advisory; the payload_ref FK/defense triggers are authoritative.
 *
 * These are schema-only RED/control gates. Same-WAL CAS latency (1/3/6 x
 * 5k/20k, writer/checkpoint matrix) is STOP/OPEN and is not measured or claimed
 * here. The legacy `__drizzle_migrations` journal format is a bounded gap; the
 * current `migration` journal plus WAL/DELETE/reader-held probes are covered.
 *
 * Migration, cross-process uniqueness, and reader-held probes are separate
 * controls: they must not be confused with the RED schema gates.
 *
 * RED ONLY: this file is skipped by default so ordinary CI/release runs cannot
 * report a green schema. Run explicitly with OPENFORK_S1A2_RED=1 once S1b is
 * being validated. The S1a.3 corrected schema now makes the explicit contract
 * run green (64/0; owner migration-repair test 3/3), but the default guard
 * remains until the coordinator flips it; this is still not S1a/S1b closure or
 * a P0 latency claim.
 *
 * All databases and persisted evidence live under the repository-local,
 * Git-ignored node_modules/.cache/openfork-performance/s1a2-outbox-contract
 * scratch. No Windows TEMP, live application, production DB, or schema file is
 * touched.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Effect, Option } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"

const RED_ENABLED = process.env["OPENFORK_S1A2_RED"] === "1"
const redTest = RED_ENABLED ? test : test.skipIf(true)

const CORE_ROOT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = join(CORE_ROOT, "node_modules", ".cache", "openfork-performance", "s1a2-outbox-contract")
const FIXTURE = join(import.meta.dir, "oxp-outbox-persistence-contract-fixture.ts")
const TABLE = "oxp_history_outbox"
const SNAPSHOT_TABLE = "oxp_history_payload_snapshot"
const OUTBOX_MIGRATION = "20261123180528_oxp_history_outbox"
const ACP_MIGRATION = "20261123172353_session_message_usage_ledger"
const NEW_OUTBOX_MIGRATIONS = [
  "20261123194952_oxp_history_payload_snapshot",
  "20261123195032_oxp_history_outbox_canonical",
  "20261123195130_oxp_history_outbox_guards",
] as const
const OLD_OUTBOX_INDEXES = [
  "oxp_history_outbox_event_id_idx",
  "oxp_history_outbox_invocation_kind_idx",
  "oxp_history_outbox_status_seq_idx",
  "oxp_history_outbox_activity_seq_idx",
  "oxp_history_outbox_status_published_idx",
] as const
const OLD_OUTBOX_TABLE_SQL = `
  CREATE TABLE oxp_history_outbox (
    seq integer PRIMARY KEY AUTOINCREMENT,
    activity_id text NOT NULL,
    invocation_id text NOT NULL,
    kind text NOT NULL,
    event_id text NOT NULL,
    event_type text NOT NULL,
    event_version integer NOT NULL,
    canonical_version integer DEFAULT 1 NOT NULL,
    digest_algorithm text DEFAULT 'sha256' NOT NULL,
    payload_digest text NOT NULL,
    payload_bytes integer NOT NULL,
    payload_storage text NOT NULL,
    payload_inline text,
    payload_ref text,
    status text DEFAULT 'pending' NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at integer DEFAULT 0 NOT NULL,
    created_at integer NOT NULL,
    published_at integer,
    event_seq integer,
    quarantined_at integer,
    last_failure_code text,
    CONSTRAINT fk_old_outbox_invocation FOREIGN KEY (invocation_id) REFERENCES oxp_invocation(id) ON DELETE RESTRICT,
    CONSTRAINT old_storage_check CHECK((payload_storage = 'inline' AND payload_inline IS NOT NULL AND payload_ref IS NULL) OR (payload_storage = 'content_addressed' AND payload_ref IS NOT NULL AND payload_inline IS NULL)),
    CONSTRAINT old_inline_cap_check CHECK(payload_inline IS NULL OR length(CAST(payload_inline AS BLOB)) <= 65536),
    CONSTRAINT old_bytes_check CHECK(payload_bytes > 0 AND payload_bytes <= 67108864),
    CONSTRAINT old_digest_check CHECK(length(payload_digest) = 64)
  );
`
const OLD_OUTBOX_INDEX_SQL = [
  `CREATE UNIQUE INDEX oxp_history_outbox_event_id_idx ON oxp_history_outbox(event_id)`,
  `CREATE UNIQUE INDEX oxp_history_outbox_invocation_kind_idx ON oxp_history_outbox(invocation_id, kind)`,
  `CREATE INDEX oxp_history_outbox_status_seq_idx ON oxp_history_outbox(status, seq)`,
  `CREATE INDEX oxp_history_outbox_activity_seq_idx ON oxp_history_outbox(activity_id, seq)`,
  `CREATE INDEX oxp_history_outbox_status_published_idx ON oxp_history_outbox(status, published_at)`,
] as const
const MAX_PAYLOAD_BYTES = 1024 * 1024
const INLINE_MAX_BYTES = 64 * 1024

type NativeRow = Record<string, unknown>

const makeTemp = async (label: string) => {
  // Repository-local, Git-ignored scratch: DBs and evidence never use Windows
  // TEMP, so a failed run remains inspectable without touching the worktree.
  await mkdir(SCRATCH_ROOT, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH_ROOT, `${label}-`))
  return { dir, filename: join(dir, "contract.db") }
}

const removeTemp = async (dir: string) => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

const layerFor = (filename: string) =>
  AppNodeBuilder.build(LayerNode.group([Database.node]), [[Database.node, Database.layerFromPath(filename)]])

const migrate = async (filename: string) => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function* () {
      yield* Database.Service
    })).pipe(Effect.provide(layerFor(filename))),
  )
}

const migrateBounded = async (filename: string, timeoutMs: number) => {
  const result = await Effect.runPromise(
    Effect.timeoutOption(
      Effect.scoped(Effect.gen(function* () {
        yield* Database.Service
      })).pipe(Effect.provide(layerFor(filename))),
      timeoutMs,
    ),
  )
  return Option.isSome(result)
}

const withMigrated = async <A>(label: string, body: (db: NativeSQLite, filename: string) => Promise<A>) => {
  const { dir, filename } = await makeTemp(label)
  try {
    await migrate(filename)
    const db = new NativeSQLite(filename)
    try {
      db.exec("PRAGMA busy_timeout = 5000")
      db.exec("PRAGMA foreign_keys = ON")
      return await body(db, filename)
    } finally {
      db.close()
    }
  } finally {
    await removeTemp(dir)
  }
}

let sharedDir: string | undefined
let sharedDb: NativeSQLite | undefined
const withShared = async <A>(_label: string, body: (db: NativeSQLite, filename: string) => Promise<A>) => {
  if (sharedDb === undefined) throw new Error("shared schema DB not initialized")
  return body(sharedDb, "")
}

const rows = (db: NativeSQLite, sql: string, ...params: unknown[]): NativeRow[] =>
  db.query(sql).all(...(params as never[])) as NativeRow[]

const row = (db: NativeSQLite, sql: string, ...params: unknown[]): NativeRow | undefined => {
  const result = db.query(sql).get(...(params as never[])) as NativeRow | null
  return result ?? undefined
}

const tableInfo = (db: NativeSQLite, table: string): NativeRow[] => rows(db, `PRAGMA table_info("${table}")`)
const foreignKeys = (db: NativeSQLite, table: string): NativeRow[] => rows(db, `PRAGMA foreign_key_list("${table}")`)
const tableExists = (db: NativeSQLite, table: string) =>
  row(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table) !== undefined
const indexSql = (db: NativeSQLite, table: string) =>
  rows(db, "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?", table)
    .map((entry) => String(entry.sql ?? ""))
const indexList = (db: NativeSQLite, table: string) => rows(db, `PRAGMA index_list("${table}")`)
const indexInfo = (db: NativeSQLite, name: string) =>
  rows(db, `PRAGMA index_info("${name}")`).map((entry) => String(entry.name ?? ""))
const indexNamed = (db: NativeSQLite, table: string, name: string) =>
  indexList(db, table).find((entry) => entry.name === name)
const triggerSql = (db: NativeSQLite, table: string) =>
  rows(db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?", table)
    .map((entry) => String(entry.sql ?? ""))
const hasIndex = (db: NativeSQLite, table: string, predicate: RegExp) =>
  indexSql(db, table).some((sql) => predicate.test(sql))
const integrity = (db: NativeSQLite) => String(Object.values(row(db, "PRAGMA integrity_check") ?? {})[0] ?? "")
const field = (info: NativeRow[], name: string) => info.find((entry) => entry.name === name)
const typeOf = (info: NativeRow[], name: string) => String(field(info, name)?.type ?? "").toUpperCase()

const seedContract = (db: NativeSQLite, activityID = "oxpa_contract", invocationID = "oxpi_contract") => {
  db.query("INSERT OR IGNORE INTO oxp_parent_activity (id, first_seen_at, last_seen_at) VALUES (?, 1, 1)").run(activityID)
  db.query(
    "INSERT OR IGNORE INTO oxp_invocation (id, activity_id, host_run_id, plane, tool, status, time_started) VALUES (?, ?, 'host-contract', 'augmentation', 'read', 'running', 1)",
  ).run(invocationID, activityID)
}

let eventCounter = 0
let invocationCounter = 0
const insertOutbox = (db: NativeSQLite, overrides: Record<string, unknown> = {}) => {
  const invocationID = String(overrides.invocation_id ?? `oxpi_contract_case_${++invocationCounter}`)
  const activityID = String(overrides.activity_id ?? "oxpa_contract")
  // Auto-seed only the generated case invocation. Explicit IDs are expected to
  // be seeded by the test so negative FK cases remain meaningful.
  if (overrides.invocation_id === undefined) seedContract(db, activityID, invocationID)
  const values: Record<string, unknown> = {
    activity_id: activityID,
    invocation_id: invocationID,
    kind: "admitted",
    event_id: `evt_contract_${++eventCounter}`,
    event_type: "oxpHistory.invocation.admitted",
    event_version: 1,
    canonical_version: 1,
    digest_algorithm: "sha256",
    payload_digest: "a".repeat(64),
    payload_bytes: 3,
    payload_storage: "inline",
    payload_inline: new Uint8Array([1, 2, 3]),
    payload_ref: null,
    status: "pending",
    attempts: 0,
    next_attempt_at: 0,
    created_at: 1,
    published_at: null,
    event_seq: null,
    quarantined_at: null,
    last_failure_code: null,
    ...overrides,
  }
  const columns = Object.keys(values)
  db.query(`INSERT INTO ${TABLE} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...(Object.values(values) as never[]))
  return values
}

const legacyMetadata = (db: NativeSQLite) => ({
  migrations: rows(
    db,
    "SELECT id, checksum FROM migration WHERE id IN (?, ?) ORDER BY id",
    ACP_MIGRATION,
    OUTBOX_MIGRATION,
  ),
  counts: row(
    db,
    "SELECT (SELECT count(*) FROM oxp_parent_activity) AS parents, (SELECT count(*) FROM oxp_invocation) AS invocations",
  ),
  indexes: rows(db, `PRAGMA index_list("${TABLE}")`).map((entry) => String(entry.name ?? "")).sort(),
  tableType: String(field(tableInfo(db, TABLE), "payload_inline")?.type ?? ""),
  row: row(
    db,
    `SELECT seq, typeof(payload_inline) AS type, payload_inline AS payload, payload_ref FROM ${TABLE} LIMIT 1`,
  ),
})

const prepareLegacyOutbox = async (label: string, mode: "valid" | "text" | "dangling") => {
  const { dir, filename } = await makeTemp(label)
  await migrate(filename)
  const db = new NativeSQLite(filename)
  try {
    db.exec("PRAGMA foreign_keys = ON")
    db.exec(`DROP TABLE ${TABLE}`)
    db.exec(`DROP TABLE ${SNAPSHOT_TABLE}`)
    for (const id of NEW_OUTBOX_MIGRATIONS) db.query("DELETE FROM migration WHERE id = ?").run(id)
    db.exec(OLD_OUTBOX_TABLE_SQL)
    for (const index of OLD_OUTBOX_INDEX_SQL) db.exec(index)
    seedContract(db)
    const base = {
      activity_id: "oxpa_contract",
      invocation_id: "oxpi_contract",
      kind: "admitted",
      event_id: `evt_legacy_${mode}`,
      event_type: "oxpHistory.invocation.admitted",
    }
    if (mode === "valid") {
      db.query(
        `INSERT INTO ${TABLE} (activity_id, invocation_id, kind, event_id, event_type, event_version, canonical_version, digest_algorithm, payload_digest, payload_bytes, payload_storage, payload_inline, status, attempts, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 1, 'sha256', ?, 3, 'inline', ?, 'pending', 0, 0, 1)`,
      ).run(
        base.activity_id,
        base.invocation_id,
        base.kind,
        base.event_id,
        base.event_type,
        "a".repeat(64),
        new Uint8Array([7, 8, 9]),
      )
    } else if (mode === "text") {
      db.query(
        `INSERT INTO ${TABLE} (activity_id, invocation_id, kind, event_id, event_type, event_version, canonical_version, digest_algorithm, payload_digest, payload_bytes, payload_storage, payload_inline, status, attempts, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 1, 'sha256', ?, 11, 'inline', 'legacy-text', 'pending', 0, 0, 1)`,
      ).run(base.activity_id, base.invocation_id, base.kind, base.event_id, base.event_type, "a".repeat(64))
    } else {
      db.query(
        `INSERT INTO ${TABLE} (activity_id, invocation_id, kind, event_id, event_type, event_version, canonical_version, digest_algorithm, payload_digest, payload_bytes, payload_storage, payload_ref, status, attempts, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 1, 'sha256', ?, 65537, 'content_addressed', ?, 'pending', 0, 0, 1)`,
      ).run(
        base.activity_id,
        base.invocation_id,
        base.kind,
        base.event_id,
        base.event_type,
        "b".repeat(64),
        `sha256:${"b".repeat(64)}`,
      )
    }
    const before = legacyMetadata(db)
    return { dir, filename, before }
  } finally {
    db.close()
  }
}

const expectRejected = (label: string, fn: () => unknown) => {
  let error: unknown
  try {
    fn()
  } catch (cause) {
    error = cause
  }
  if (error === undefined) {
    throw new Error(`RED: current schema accepted ${label}; expected a constraint rejection`)
  }
  expect(String(error)).toMatch(/constraint|CHECK|FOREIGN KEY|UNIQUE/i)
}

const acceptedCases = (cases: ReadonlyArray<readonly [string, () => unknown]>) => {
  const accepted: string[] = []
  for (const [label, run] of cases) {
    try {
      run()
    } catch {
      continue
    }
    accepted.push(label)
  }
  return accepted
}

const spawnFixture = (input: Record<string, unknown>) => {
  const proc = spawn(process.execPath, [FIXTURE, JSON.stringify(input)], {
    cwd: CORE_ROOT,
    stdio: "pipe",
  })
  const stdout = proc.stdout
  const stdin = proc.stdin
  if (!stdout || !stdin) throw new Error("fixture stdio unavailable")
  const events: Array<Record<string, unknown>> = []
  const waiters: Array<(event: Record<string, unknown> | null) => void> = []
  const stderrChunks: Buffer[] = []
  let buffer = ""
  let closed = false
  const deliver = (event: Record<string, unknown> | null) => {
    const waiter = waiters.shift()
    if (waiter) waiter(event)
    else if (event) events.push(event)
  }
  stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8")
    for (;;) {
      const index = buffer.indexOf("\n")
      if (index < 0) break
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length === 0) continue
      try {
        deliver(JSON.parse(line) as Record<string, unknown>)
      } catch {
        closed = true
        for (const waiter of waiters.splice(0)) waiter(null)
        return
      }
    }
  })
  stdout.on("end", () => {
    closed = true
    for (const waiter of waiters.splice(0)) waiter(null)
  })
  proc.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(Buffer.from(chunk)))
  const exited = new Promise<number>((resolveExit) => proc.on("close", (code) => resolveExit(code ?? 1)))
  const next = (timeoutMs = 30_000) =>
    new Promise<Record<string, unknown>>((resolveNext, rejectNext) => {
      const timer = setTimeout(() => {
        rejectNext(new Error(`fixture timeout; stderr=${Buffer.concat(stderrChunks).toString("utf8").slice(-1000)}`))
      }, timeoutMs)
      const take = (event: Record<string, unknown> | null) => {
        clearTimeout(timer)
        if (event === null) rejectNext(new Error(`fixture closed; stderr=${Buffer.concat(stderrChunks).toString("utf8").slice(-1000)}`))
        else resolveNext(event)
      }
      if (events.length > 0) take(events.shift()!)
      else if (closed) take(null)
      else waiters.push(take)
    })
  return {
    send: (line: string) => stdin.write(line + "\n"),
    next,
    exited,
    stderr: () => Buffer.concat(stderrChunks).toString("utf8"),
    kill: () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill()
    },
  }
}

beforeAll(async () => {
  const temp = await makeTemp("shared-schema")
  await migrate(temp.filename)
  sharedDir = temp.dir
  sharedDb = new NativeSQLite(temp.filename)
  sharedDb.exec("PRAGMA busy_timeout = 5000")
  sharedDb.exec("PRAGMA foreign_keys = ON")
})

beforeEach(() => {
  if (sharedDb === undefined) return
  sharedDb.exec(`DELETE FROM ${TABLE}`)
  if (tableExists(sharedDb, SNAPSHOT_TABLE)) sharedDb.exec(`DELETE FROM ${SNAPSHOT_TABLE}`)
  sharedDb.exec("DELETE FROM oxp_invocation")
  sharedDb.exec("DELETE FROM oxp_parent_activity")
})

afterAll(async () => {
  sharedDb?.close()
  sharedDb = undefined
  if (sharedDir !== undefined) {
    await removeTemp(sharedDir)
    sharedDir = undefined
  }
})

describe("S1a.2 outbox persistence contract (RED)", () => {
  redTest("known-valid inline outbox row is accepted (oracle sanity baseline)", async () => {
    await withShared("baseline", async (db) => {
      seedContract(db)
      insertOutbox(db)
      const stored = row(db, `SELECT count(*) AS n, typeof(payload_inline) AS storage FROM ${TABLE}`)
      expect(stored?.n).toBe(1)
      expect(stored?.storage).toBe("blob")
    })
  })

  redTest("payload_inline is declared BLOB (not TEXT)", async () => {
    await withShared("blob-type", async (db) => {
      const info = tableInfo(db, TABLE)
      expect(field(info, "payload_inline")).toBeDefined()
      expect(typeOf(info, "payload_inline")).toBe("BLOB")
    })
  })

  redTest("inline payload stores exact arbitrary BLOB bytes and reports blob storage class", async () => {
    await withShared("blob-bytes", async (db) => {
      seedContract(db)
      const exact = new Uint8Array([0, 255, 254, 0, 128, 1])
      insertOutbox(db, { payload_bytes: exact.byteLength, payload_inline: exact })
      const stored = row(db, `SELECT typeof(payload_inline) AS storage, payload_inline AS value FROM ${TABLE} WHERE payload_inline IS NOT NULL ORDER BY seq DESC LIMIT 1`)
      expect(stored?.storage).toBe("blob")
      expect(Array.from(new Uint8Array(stored?.value as Uint8Array))).toEqual(Array.from(exact))
    })
  })

  redTest("inline payload rejects TEXT storage class even when byte length matches", async () => {
    await withShared("blob-typeof", async (db) => {
      seedContract(db)
      expectRejected("TEXT payload_inline", () => {
        insertOutbox(db, { payload_bytes: 3, payload_inline: "abc" })
      })
    })
  })

  redTest("outbox payload_bytes above the 1MiB canonical cap is rejected", async () => {
    await withShared("outbox-cap", async (db) => {
      seedContract(db)
      insertOutbox(db) // known-valid baseline
      expectRejected("outbox payload_bytes above 1MiB", () => {
        insertOutbox(db, {
          payload_storage: "content_addressed",
          payload_inline: null,
          payload_ref: `sha256:${"5".repeat(64)}`,
          payload_digest: "5".repeat(64),
          payload_bytes: MAX_PAYLOAD_BYTES + 1,
        })
      })
    })
  })

  redTest("inline payload_bytes must equal exact BLOB byte length", async () => {
    await withShared("inline-length", async (db) => {
      seedContract(db)
      insertOutbox(db, { payload_bytes: 10, payload_inline: new Uint8Array(10) })
      expectRejected("inline payload_bytes mismatch", () => {
        insertOutbox(db, { payload_bytes: 1, payload_inline: new Uint8Array(10) })
      })
    })
  })

  redTest("64KiB inline boundary accepts exactly 65536 bytes and rejects 65537", async () => {
    await withShared("inline-boundary", async (db) => {
      seedContract(db)
      insertOutbox(db, { payload_bytes: 65_536, payload_inline: new Uint8Array(65_536) })
      expectRejected("inline payload above 64KiB", () => {
        insertOutbox(db, { payload_bytes: 65_537, payload_inline: new Uint8Array(65_537) })
      })
    })
  })

  redTest("activity_id has an ON DELETE RESTRICT foreign key to oxp_parent_activity", async () => {
    await withShared("activity-fk", async (db) => {
      const fks = foreignKeys(db, TABLE)
      expect(fks).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: "oxp_parent_activity", from: "activity_id", to: "id", on_delete: "RESTRICT" }),
      ]))
    })
  })

  redTest("outbox insert with a nonexistent activity_id is rejected", async () => {
    await withShared("missing-activity", async (db) => {
      seedContract(db, "oxpa_contract", "oxpi_contract")
      seedContract(db, "oxpa_contract", "oxpi_contract_second")
      insertOutbox(db, { invocation_id: "oxpi_contract" })
      expectRejected("nonexistent activity_id", () => {
        // Valid invocation row under a real activity, but the outbox activity
        // pointer is missing. A unique(invocation,kind) conflict must not be the
        // reason this is rejected; the activity FK must do the work.
        insertOutbox(db, { activity_id: "oxpa_missing", invocation_id: "oxpi_contract_second" })
      })
    })
  })

  redTest("content-addressed snapshot table exists with BLOB payload and required columns", async () => {
    await withShared("snapshot-table", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: current schema has no immutable content-addressed store`)
      }
      const info = tableInfo(db, SNAPSHOT_TABLE)
      expect(typeOf(info, "payload")).toBe("BLOB")
      expect(field(info, "payload_id")).toBeDefined()
      expect(Number(field(info, "payload_id")?.pk ?? 0)).toBe(1)
      expect(field(info, "payload_bytes")).toBeDefined()
      expect(Number(field(info, "payload_bytes")?.notnull ?? 0)).toBe(1)
      expect(field(info, "refs")).toBeDefined()
      expect(field(info, "retired_at")).toBeDefined()
      expect(indexSql(db, SNAPSHOT_TABLE).some((sql) => /refs/i.test(sql) && /retired_at/i.test(sql))).toBe(true)
    })
  })

  redTest("outbox payload_ref has an ON DELETE RESTRICT FK to the snapshot store", async () => {
    await withShared("snapshot-fk", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify payload_ref lifetime`)
      }
      const fks = foreignKeys(db, TABLE)
      expect(fks).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: SNAPSHOT_TABLE, from: "payload_ref", to: "payload_id", on_delete: "RESTRICT" }),
      ]))
    })
  })

  redTest("dangling content-addressed payload_ref is rejected", async () => {
    await withShared("snapshot-dangling", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: current schema accepts a bare payload_ref`)
      }
      seedContract(db)
      insertOutbox(db)
      expectRejected("dangling content-addressed payload_ref", () => {
        insertOutbox(db, {
          payload_storage: "content_addressed",
          payload_inline: null,
          payload_ref: `sha256:${"0".repeat(64)}`,
          payload_digest: "0".repeat(64),
          payload_bytes: 65_537,
        })
      })
    })
  })

  redTest("referenced snapshot cannot be deleted while an outbox row references it", async () => {
    await withShared("snapshot-delete", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify delete restriction`)
      }
      seedContract(db)
      const payloadID = `sha256:${"2".repeat(64)}`
      const payload = new Uint8Array(65_537)
      db.query(
        `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, ?, ?, 0, 1)`,
      ).run(payloadID, payload.byteLength, payload)
      insertOutbox(db, {
        payload_storage: "content_addressed",
        payload_inline: null,
        payload_ref: payloadID,
        payload_digest: "2".repeat(64),
        payload_bytes: payload.byteLength,
      })
      expectRejected("delete referenced snapshot", () => {
        db.query(`DELETE FROM ${SNAPSHOT_TABLE} WHERE payload_id = ?`).run(payloadID)
      })
    })
  })

  redTest("snapshot payload length mismatch is rejected", async () => {
    await withShared("snapshot-corrupt", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify corrupt-length quarantine`)
      }
      expectRejected("snapshot payload length mismatch", () => {
        db.query(
          `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, ?, ?, 0, 1)`,
        ).run(`sha256:${"3".repeat(64)}`, 10, new Uint8Array(3))
      })
    })
  })

  redTest("content_addressed payload_bytes must exceed the inline 64KiB boundary", async () => {
    await withShared("snapshot-size-boundary", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify content-addressed size boundary`)
      }
      seedContract(db)
      const payloadID = `sha256:${"4".repeat(64)}`
      // Snapshot rows must be >65536; the outbox boundary check is the subject.
      const payload = new Uint8Array(65_537)
      db.query(
        `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, ?, ?, 0, 1)`,
      ).run(payloadID, payload.byteLength, payload)
      expectRejected("content_addressed at the inline boundary", () => {
        insertOutbox(db, {
          payload_storage: "content_addressed",
          payload_inline: null,
          payload_ref: payloadID,
          payload_digest: "4".repeat(64),
          payload_bytes: 65_536,
        })
      })
    })
  })

  redTest("snapshot payload_bytes cap is 1MiB and exact 1MiB is accepted", async () => {
    await withShared("snapshot-cap", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify 1MiB payload cap`)
      }
      const id = `sha256:${"6".repeat(64)}`
      const payload = new Uint8Array(MAX_PAYLOAD_BYTES)
      db.query(
        `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, ?, ?, 0, 1)`,
      ).run(id, payload.byteLength, payload)
      expectRejected("snapshot payload above 1MiB", () => {
        db.query(
          `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, ?, ?, 0, 1)`,
        ).run(`sha256:${"7".repeat(64)}`, MAX_PAYLOAD_BYTES + 1, new Uint8Array(MAX_PAYLOAD_BYTES + 1))
      })
    })
  })

  redTest("content_addressed payload_ref must equal the stored payload_digest", async () => {
    await withShared("snapshot-ref-equality", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify payload_ref/digest equality`)
      }
      seedContract(db)
      const id = `sha256:${"8".repeat(64)}`
      const payload = new Uint8Array(65_537)
      db.query(
        `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, ?, ?, 0, 1)`,
      ).run(id, payload.byteLength, payload)
      expectRejected("payload_ref/digest mismatch", () => {
        insertOutbox(db, {
          payload_storage: "content_addressed",
          payload_inline: null,
          payload_ref: id,
          payload_digest: "9".repeat(64),
          payload_bytes: payload.byteLength,
        })
      })
    })
  })

  redTest("snapshot invariants reject bad payload_id, refs/retired_at, and empty failure code", async () => {
    await withShared("snapshot-invariants", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify snapshot invariants`)
      }
      const accepted = acceptedCases([
        ["bad payload_id", () => db.query(
          `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES ('sha256:short', 65537, ?, 0, 1)`,
        ).run(new Uint8Array(65_537))],
        ["negative refs", () => db.query(
          `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, 65537, ?, -1, 1)`,
        ).run(`sha256:${"a".repeat(64)}`, new Uint8Array(65_537))],
        ["retired_at with refs", () => db.query(
          `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at, retired_at) VALUES (?, 65537, ?, 1, 1, 1)`,
        ).run(`sha256:${"b".repeat(64)}`, new Uint8Array(65_537))],
        ["empty failure code", () => db.query(
          `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at, last_failure_code) VALUES (?, 65537, ?, 0, 1, '')`,
        ).run(`sha256:${"c".repeat(64)}`, new Uint8Array(65_537))],
        ["zero created_at", () => db.query(
          `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, 65537, ?, 0, 0)`,
        ).run(`sha256:${"d".repeat(64)}`, new Uint8Array(65_537))],
        ["non-blob snapshot payload", () => db.query(
          `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, 3, 'abc', 0, 1)`,
        ).run(`sha256:${"e".repeat(64)}`)],
        ["snapshot payload at inline boundary", () => db.query(
          `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, 65536, ?, 0, 1)`,
        ).run(`sha256:${"f".repeat(64)}`, new Uint8Array(65_536))],
      ])
      expect(accepted).toEqual([])
    })
  })

  redTest("snapshot has immutable UPDATE and DELETE defense triggers", async () => {
    await withShared("snapshot-triggers", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify snapshot defense triggers`)
      }
      const triggers = triggerSql(db, SNAPSHOT_TABLE)
      expect(triggers.some((sql) => /BEFORE\s+UPDATE/i.test(sql))).toBe(true)
      expect(triggers.some((sql) => /BEFORE\s+DELETE/i.test(sql))).toBe(true)
    })
  })

  redTest("refs are advisory while the payload_ref FK is authoritative", async () => {
    await withShared("snapshot-advisory-refs", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify FK-vs-refs authority`)
      }
      const payload = new Uint8Array(65_537)
      const staleID = `sha256:${"e".repeat(64)}`
      db.query(
        `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, ?, ?, 999, 1)`,
      ).run(staleID, payload.byteLength, payload)
      // Advisory refs must not block deletion when no outbox row references it.
      db.query(`DELETE FROM ${SNAPSHOT_TABLE} WHERE payload_id = ?`).run(staleID)

      seedContract(db)
      const referencedID = `sha256:${"f".repeat(64)}`
      db.query(
        `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at) VALUES (?, ?, ?, 0, 1)`,
      ).run(referencedID, payload.byteLength, payload)
      insertOutbox(db, {
        payload_storage: "content_addressed",
        payload_inline: null,
        payload_ref: referencedID,
        payload_digest: "f".repeat(64),
        payload_bytes: payload.byteLength,
      })
      expectRejected("delete snapshot with refs=0 but live outbox FK", () => {
        db.query(`DELETE FROM ${SNAPSHOT_TABLE} WHERE payload_id = ?`).run(referencedID)
      })
    })
  })

  redTest("outbox immutable identity columns reject in-place UPDATE while lifecycle fields stay mutable", async () => {
    await withShared("outbox-immutable-update", async (db) => {
      seedContract(db)
      seedContract(db, "oxpa_other", "oxpi_other")
      const accepted: string[] = []
      let mutation = 0
      const updateCase = (label: string, column: string, value: unknown) => {
        const inserted = insertOutbox(db)
        try {
          db.query(`UPDATE ${TABLE} SET ${column} = ? WHERE event_id = ?`).run(value as never, String(inserted.event_id))
        } catch {
          return
        }
        accepted.push(label)
      }
      updateCase("activity_id", "activity_id", "oxpa_other")
      updateCase("invocation_id", "invocation_id", "oxpi_other")
      updateCase("kind", "kind", "settled")
      updateCase("event_id", "event_id", `evt_mutated_${++mutation}`)
      updateCase("event_type", "event_type", "oxpHistory.invocation.settled")
      updateCase("event_version", "event_version", 2)
      updateCase("canonical_version", "canonical_version", 2)
      updateCase("payload_digest", "payload_digest", "b".repeat(64))
      updateCase("payload_bytes", "payload_bytes", 4)
      updateCase("payload_inline", "payload_inline", new Uint8Array([9, 9, 9, 9]))
      updateCase("created_at", "created_at", 2)
      expect(accepted).toEqual([])

      const rowValue = insertOutbox(db)
      db.query(
        `UPDATE ${TABLE} SET status = 'published', published_at = 1, event_seq = 1, attempts = 1, next_attempt_at = 2 WHERE event_id = ?`,
      ).run(String(rowValue.event_id))
      const updated = row(db, `SELECT status, published_at, event_seq, attempts, next_attempt_at FROM ${TABLE} WHERE event_id = ?`, String(rowValue.event_id))
      expect(updated).toMatchObject({ status: "published", published_at: 1, event_seq: 1, attempts: 1, next_attempt_at: 2 })
    })
  })

  redTest("retired snapshot reuse requires clearing retired_at before refs increment", async () => {
    await withShared("snapshot-retired-reuse", async (db) => {
      if (!tableExists(db, SNAPSHOT_TABLE)) {
        throw new Error(`MISSING ${SNAPSHOT_TABLE}: cannot verify retired snapshot reuse`)
      }
      const payload = new Uint8Array(65_537)
      const payloadID = `sha256:${"1".repeat(64)}`
      db.query(
        `INSERT INTO ${SNAPSHOT_TABLE} (payload_id, payload_bytes, payload, refs, created_at, retired_at) VALUES (?, ?, ?, 0, 1, 100)`,
      ).run(payloadID, payload.byteLength, payload)
      expectRejected("increment refs while retired_at is set", () => {
        db.query(`UPDATE ${SNAPSHOT_TABLE} SET refs = refs + 1 WHERE payload_id = ?`).run(payloadID)
      })
      db.query(`UPDATE ${SNAPSHOT_TABLE} SET refs = refs + 1, retired_at = NULL WHERE payload_id = ?`).run(payloadID)
      seedContract(db)
      insertOutbox(db, {
        payload_storage: "content_addressed",
        payload_inline: null,
        payload_ref: payloadID,
        payload_digest: "1".repeat(64),
        payload_bytes: payload.byteLength,
      })
    })
  })

  redTest("invocation deletion is restricted while an outbox row exists", async () => {
    await withShared("invocation-delete", async (db) => {
      seedContract(db)
      insertOutbox(db, { invocation_id: "oxpi_contract" })
      expectRejected("delete invocation with outbox row", () => {
        db.query("DELETE FROM oxp_invocation WHERE id = ?").run("oxpi_contract")
      })
    })
  })

  const enumDefects: ReadonlyArray<{ slug: string; label: string; overrides: Record<string, unknown> }> = [
    { slug: "kind", label: "kind bogus", overrides: { kind: "bogus" } },
    { slug: "status", label: "status bogus", overrides: { status: "bogus" } },
    { slug: "algorithm", label: "digest_algorithm md5", overrides: { digest_algorithm: "md5" } },
    { slug: "event-version", label: "event_version zero", overrides: { event_version: 0 } },
    { slug: "canonical-version", label: "canonical_version zero", overrides: { canonical_version: 0 } },
    { slug: "attempts", label: "negative attempts", overrides: { attempts: -1 } },
    { slug: "event-id", label: "empty event_id", overrides: { event_id: "" } },
    { slug: "event-type", label: "empty event_type", overrides: { event_type: "" } },
    { slug: "digest-hex", label: "non-hex digest", overrides: { payload_digest: "g".repeat(64) } },
    { slug: "storage", label: "bogus payload_storage", overrides: { payload_storage: "bogus" } },
  ]
  for (const defect of enumDefects) {
    redTest(`enum/positive CHECK rejects ${defect.label}`, async () => {
      await withShared(`enum-${defect.slug}`, async (db) => {
        seedContract(db)
        insertOutbox(db)
        expectRejected(defect.label, () => insertOutbox(db, defect.overrides))
      })
    })
  }

  const statusDefects: ReadonlyArray<{ slug: string; label: string; overrides: Record<string, unknown> }> = [
    { slug: "pending-published", label: "pending with published_at", overrides: { status: "pending", published_at: 1 } },
    { slug: "pending-seq", label: "pending with event_seq", overrides: { status: "pending", event_seq: 1 } },
    { slug: "pending-quarantine", label: "pending with quarantined_at", overrides: { status: "pending", quarantined_at: 1 } },
    { slug: "published-no-time", label: "published without published_at", overrides: { status: "published", published_at: null } },
    { slug: "published-no-seq", label: "published without event_seq", overrides: { status: "published", event_seq: null } },
    { slug: "published-quarantine", label: "published with quarantined_at", overrides: { status: "published", published_at: 1, event_seq: 1, quarantined_at: 1 } },
    { slug: "quarantine-no-time", label: "quarantined without quarantined_at", overrides: { status: "quarantined", last_failure_code: "X" } },
    { slug: "quarantine-no-code", label: "quarantined without failure code", overrides: { status: "quarantined", quarantined_at: 1 } },
    { slug: "quarantine-published", label: "quarantined with published_at", overrides: { status: "quarantined", quarantined_at: 1, last_failure_code: "X", published_at: 1 } },
    { slug: "quarantine-seq", label: "quarantined with event_seq", overrides: { status: "quarantined", quarantined_at: 1, last_failure_code: "X", event_seq: 1 } },
  ]
  for (const defect of statusDefects) {
    redTest(`status/timestamp CHECK rejects ${defect.label}`, async () => {
      await withShared(`status-${defect.slug}`, async (db) => {
        seedContract(db)
        insertOutbox(db)
        expectRejected(defect.label, () => insertOutbox(db, defect.overrides))
      })
    })
  }

  redTest("pending retry may retain a bounded last_failure_code, attempts, and backoff", async () => {
    await withShared("pending-retry-valid", async (db) => {
      seedContract(db)
      insertOutbox(db, {
        status: "pending",
        last_failure_code: "SQLITE_BUSY",
        attempts: 2,
        next_attempt_at: 5,
        published_at: null,
        event_seq: null,
        quarantined_at: null,
      })
      const stored = row(db, `SELECT status, last_failure_code, attempts, next_attempt_at FROM ${TABLE}`)
      expect(stored).toMatchObject({
        status: "pending",
        last_failure_code: "SQLITE_BUSY",
        attempts: 2,
        next_attempt_at: 5,
      })
    })
  })

  redTest("pending retry rejects an empty last_failure_code", async () => {
    await withShared("pending-retry-empty-code", async (db) => {
      seedContract(db)
      insertOutbox(db)
      expectRejected("pending with empty last_failure_code", () => {
        insertOutbox(db, {
          status: "pending",
          last_failure_code: "",
          attempts: 1,
          next_attempt_at: 5,
        })
      })
    })
  })

  redTest("pending retry code/attempts matrix rejects invalid transient state", async () => {
    await withShared("pending-retry-matrix", async (db) => {
      seedContract(db)
      insertOutbox(db, {
        status: "pending",
        attempts: 0,
        last_failure_code: null,
        next_attempt_at: 0,
      })
      const accepted = acceptedCases([
        ["pending with invalid code chars", () => insertOutbox(db, {
          status: "pending",
          last_failure_code: "bad code!",
          attempts: 1,
          next_attempt_at: 5,
        })],
        ["pending with blank code", () => insertOutbox(db, {
          status: "pending",
          last_failure_code: " ",
          attempts: 1,
          next_attempt_at: 5,
        })],
        ["pending with 65-char code", () => insertOutbox(db, {
          status: "pending",
          last_failure_code: "a".repeat(65),
          attempts: 1,
          next_attempt_at: 5,
        })],
        ["pending retry without code", () => insertOutbox(db, {
          status: "pending",
          last_failure_code: null,
          attempts: 1,
          next_attempt_at: 5,
        })],
        ["pending retry without backoff", () => insertOutbox(db, {
          status: "pending",
          last_failure_code: "SQLITE_BUSY",
          attempts: 2,
          next_attempt_at: 0,
        })],
        ["pending first attempt with code", () => insertOutbox(db, {
          status: "pending",
          last_failure_code: "SQLITE_BUSY",
          attempts: 0,
          next_attempt_at: 0,
        })],
        ["pending first attempt with future retry", () => insertOutbox(db, {
          status: "pending",
          last_failure_code: null,
          attempts: 0,
          next_attempt_at: 5,
        })],
      ])
      expect(accepted).toEqual([])
    })
  })

  redTest("published rows must not retain last_failure_code", async () => {
    await withShared("published-failure-code", async (db) => {
      seedContract(db)
      insertOutbox(db)
      expectRejected("published with last_failure_code", () => {
        insertOutbox(db, {
          status: "published",
          published_at: 1,
          event_seq: 1,
          last_failure_code: "SQLITE_BUSY",
        })
      })
    })
  })

  redTest("pending retry and quarantined terminal are distinct query states", async () => {
    await withShared("pending-vs-quarantine", async (db) => {
      seedContract(db)
      insertOutbox(db, {
        status: "pending",
        last_failure_code: "SQLITE_BUSY",
        attempts: 3,
        next_attempt_at: 10,
      })
      insertOutbox(db, {
        status: "quarantined",
        quarantined_at: 20,
        last_failure_code: "PAYLOAD_DIGEST_MISMATCH",
      })
      const pending = Number(row(
        db,
        `SELECT count(*) AS n FROM ${TABLE} WHERE status = 'pending' AND next_attempt_at <= ?`,
        10,
      )?.n)
      const quarantined = Number(row(
        db,
        `SELECT count(*) AS n FROM ${TABLE} WHERE status = 'quarantined' AND quarantined_at IS NOT NULL`,
      )?.n)
      expect(pending).toBe(1)
      expect(quarantined).toBe(1)
    })
  })

  // Index semantics: pending_due is due-order (next_attempt_at, seq);
  // pending_activity is per-activity FIFO (activity_id, seq) WHERE pending.
  // A global seq order over due rows needs a bounded sort/secondary pass; this
  // fixture makes no global-FIFO claim. The drainer is not enabled in S1a.3;
  // production batching remains bounded to <=4096 rows.
  redTest("canonical unique event_id index exists", async () => {
    await withShared("index-canonical-event-id", async (db) => {
      const index = indexNamed(db, TABLE, "oxp_history_outbox_canonical_event_id_idx")
      expect(index).toBeDefined()
      expect(Number(index?.unique ?? 0)).toBe(1)
      expect(indexInfo(db, "oxp_history_outbox_canonical_event_id_idx")).toEqual(["event_id"])
    })
  })

  redTest("canonical unique invocation/kind index exists", async () => {
    await withShared("index-invocation-kind", async (db) => {
      const index = indexNamed(db, TABLE, "oxp_history_outbox_canonical_invocation_kind_idx")
      expect(index).toBeDefined()
      expect(Number(index?.unique ?? 0)).toBe(1)
      expect(indexInfo(db, "oxp_history_outbox_canonical_invocation_kind_idx")).toEqual(["invocation_id", "kind"])
    })
  })

  redTest("pending due retry partial index exists", async () => {
    await withShared("index-pending-due", async (db) => {
      const index = indexNamed(db, TABLE, "oxp_history_outbox_canonical_pending_due_idx")
      expect(index).toBeDefined()
      expect(Number(index?.partial ?? 0)).toBe(1)
      expect(indexInfo(db, "oxp_history_outbox_canonical_pending_due_idx")).toEqual(["next_attempt_at", "seq"])
    })
  })

  redTest("pending activity partial index exists", async () => {
    await withShared("index-pending-activity", async (db) => {
      const index = indexNamed(db, TABLE, "oxp_history_outbox_canonical_pending_activity_idx")
      expect(index).toBeDefined()
      expect(Number(index?.partial ?? 0)).toBe(1)
      expect(indexInfo(db, "oxp_history_outbox_canonical_pending_activity_idx")).toEqual(["activity_id", "seq"])
    })
  })

  redTest("payload_ref index exists for content-ref lifetime scans", async () => {
    await withShared("index-payload-ref", async (db) => {
      expect(indexNamed(db, TABLE, "oxp_history_outbox_canonical_payload_ref_idx")).toBeDefined()
      expect(indexInfo(db, "oxp_history_outbox_canonical_payload_ref_idx")).toEqual(["payload_ref"])
    })
  })

  redTest("quarantined partial index exists", async () => {
    await withShared("index-quarantined", async (db) => {
      const index = indexNamed(db, TABLE, "oxp_history_outbox_canonical_quarantined_idx")
      expect(index).toBeDefined()
      expect(Number(index?.partial ?? 0)).toBe(1)
      expect(indexInfo(db, "oxp_history_outbox_canonical_quarantined_idx")).toEqual(["quarantined_at", "seq"])
    })
  })

  redTest("status/published retention index exists", async () => {
    await withShared("index-status-published", async (db) => {
      expect(indexNamed(db, TABLE, "oxp_history_outbox_canonical_status_published_idx")).toBeDefined()
      expect(indexInfo(db, "oxp_history_outbox_canonical_status_published_idx")).toEqual(["status", "published_at"])
    })
  })

  redTest("due pending rows are ordered by seq while future and non-pending rows are skipped", async () => {
    await withShared("pending-order", async (db) => {
      seedContract(db, "oxpa_contract", "oxpi_due_a")
      seedContract(db, "oxpa_contract", "oxpi_due_b")
      seedContract(db, "oxpa_contract", "oxpi_future")
      seedContract(db, "oxpa_contract", "oxpi_contract")
      insertOutbox(db, { invocation_id: "oxpi_due_a", attempts: 1, last_failure_code: "SQLITE_BUSY", next_attempt_at: 5 })
      insertOutbox(db, { invocation_id: "oxpi_due_b", attempts: 1, last_failure_code: "SQLITE_BUSY", next_attempt_at: 5 })
      insertOutbox(db, { invocation_id: "oxpi_future", attempts: 1, last_failure_code: "SQLITE_BUSY", next_attempt_at: 999 })
      insertOutbox(db, { invocation_id: "oxpi_contract", kind: "settled", status: "published", published_at: 1, event_seq: 1 })
      const due = rows(
        db,
        `SELECT invocation_id FROM ${TABLE} WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY seq`,
        10,
      ).map((entry) => String(entry.invocation_id))
      expect(due).toEqual(["oxpi_due_a", "oxpi_due_b"])
    })
  })

  redTest("cross-process duplicate admitted writes yield exactly one row", async () => {
    const { dir, filename } = await makeTemp("duplicate-race")
    const children: Array<ReturnType<typeof spawnFixture>> = []
    try {
      await migrate(filename)
      const seed = new NativeSQLite(filename)
      seed.exec("PRAGMA foreign_keys = ON")
      seedContract(seed)
      seed.close()
      const base = {
        mode: "insert",
        db: filename,
        activityID: "oxpa_contract",
        invocationID: "oxpi_contract",
        kind: "admitted",
      }
      children.push(spawnFixture({ ...base, eventID: "evt_race_a" }))
      children.push(spawnFixture({ ...base, eventID: "evt_race_b" }))
      const outcomes = await Promise.all(children.map((child) => child.next(20_000)))
      expect(outcomes.filter((entry) => entry.outcome === "ok")).toHaveLength(1)
      expect(outcomes.filter((entry) => entry.outcome === "conflict")).toHaveLength(1)
      expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0])
      const db = new NativeSQLite(filename)
      try {
        const count = row(db, `SELECT count(*) AS n FROM ${TABLE}`)
        expect(count?.n).toBe(1)
      } finally {
        db.close()
      }
    } finally {
      for (const child of children) child.kill()
      await removeTemp(dir)
    }
  }, 60_000)

  redTest("cross-process duplicate settled writes yield exactly one row", async () => {
    const { dir, filename } = await makeTemp("duplicate-settled")
    const children: Array<ReturnType<typeof spawnFixture>> = []
    try {
      await migrate(filename)
      const seed = new NativeSQLite(filename)
      seed.exec("PRAGMA foreign_keys = ON")
      seedContract(seed)
      seed.close()
      const base = {
        mode: "insert",
        db: filename,
        activityID: "oxpa_contract",
        invocationID: "oxpi_contract",
        kind: "settled",
      }
      children.push(spawnFixture({ ...base, eventID: "evt_settled_race_a" }))
      children.push(spawnFixture({ ...base, eventID: "evt_settled_race_b" }))
      const outcomes = await Promise.all(children.map((child) => child.next(20_000)))
      expect(outcomes.filter((entry) => entry.outcome === "ok")).toHaveLength(1)
      expect(outcomes.filter((entry) => entry.outcome === "conflict")).toHaveLength(1)
      expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0])
      const db = new NativeSQLite(filename)
      try {
        expect(row(db, `SELECT count(*) AS n FROM ${TABLE}`)?.n).toBe(1)
      } finally {
        db.close()
      }
    } finally {
      for (const child of children) child.kill()
      await removeTemp(dir)
    }
  }, 60_000)

  redTest("5k/20k/100k pre-outbox DB migrates without mutating legacy rows", async () => {
    for (const count of [5_000, 20_000, 100_000]) {
      const { dir, filename } = await makeTemp(`legacy-${count}`)
      try {
        await migrate(filename)
        const db = new NativeSQLite(filename)
        try {
          db.exec("PRAGMA busy_timeout = 5000")
          db.exec("PRAGMA foreign_keys = ON")
          db.exec("INSERT INTO project (id, worktree, sandboxes, time_created, time_updated) VALUES ('prj_legacy', '/legacy', '[]', 1, 1)")
          db.exec("INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_legacy', 'prj_legacy', 'legacy', '/legacy', 'legacy', '1', 1, 1)")
          db.exec("INSERT INTO message (id, session_id, data, time_created, time_updated, context_summary, context_opaque) VALUES ('msg_legacy', 'ses_legacy', '{\"role\":\"user\"}', 1, 1, 0, 0)")
          db.exec("INSERT INTO event_sequence (aggregate_id, seq) VALUES ('oxpa_legacy', 0)")
          db.exec("INSERT INTO event (id, aggregate_id, seq, type, data) VALUES ('evt_legacy', 'oxpa_legacy', 0, 'legacy.test', '{}')")
          db.exec("INSERT INTO oxp_parent_activity (id, first_seen_at, last_seen_at) VALUES ('oxpa_legacy', 1, 1)")
          db.exec(`WITH RECURSIVE c(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM c WHERE n < ${count - 1})
            INSERT INTO oxp_invocation (id, activity_id, host_run_id, plane, tool, status, time_started)
            SELECT 'oxpi_legacy_' || n, 'oxpa_legacy', 'host-legacy', 'augmentation', 'read',
              CASE n % 3 WHEN 0 THEN 'success' WHEN 1 THEN 'running' ELSE 'failed' END, n FROM c`)
          db.exec(`INSERT INTO oxp_invocation_detail (invocation_id, request, outcome)
            SELECT id, CASE WHEN rowid % 2 = 0 THEN '{"broken":' ELSE 'opaque-not-json' END, 'not-json'
            FROM oxp_invocation WHERE rowid % 100 = 0`)
          db.exec("PRAGMA foreign_keys = OFF")
          db.exec("INSERT INTO oxp_invocation_detail (invocation_id, request, outcome) VALUES ('oxpi_legacy_orphan', '{\"orphan\":true}', 'opaque')")
          db.exec("PRAGMA foreign_keys = ON")
          const before = {
            session: row(db, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM session"),
            message: row(db, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM message"),
            event: row(db, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM event"),
            invocation: row(db, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM oxp_invocation"),
            detail: row(db, "SELECT count(*) AS n, sum(length(invocation_id)) AS bytes FROM oxp_invocation_detail"),
            integrity: integrity(db),
          }
          expect(before.invocation?.n).toBe(count)
          expect(before.integrity).toBe("ok")
          db.exec(`DROP TABLE ${TABLE}`)
          db.exec(`DELETE FROM migration WHERE id = '${OUTBOX_MIGRATION}'`)
          const started = performance.now()
          db.close()
          expect(await migrateBounded(filename, 90_000)).toBe(true)
          const migrationMs = performance.now() - started
          const afterDb = new NativeSQLite(filename)
          try {
            afterDb.exec("PRAGMA busy_timeout = 5000")
            const after = {
              session: row(afterDb, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM session"),
              message: row(afterDb, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM message"),
              event: row(afterDb, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM event"),
              invocation: row(afterDb, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM oxp_invocation"),
              detail: row(afterDb, "SELECT count(*) AS n, sum(length(invocation_id)) AS bytes FROM oxp_invocation_detail"),
              integrity: integrity(afterDb),
            }
            expect(after).toEqual(before)
            expect(tableExists(afterDb, TABLE)).toBe(true)
            expect(String(Object.values(row(afterDb, "PRAGMA journal_mode") ?? {})[0]).toLowerCase()).toBe("wal")
            expect(row(afterDb, `SELECT count(*) AS n FROM ${TABLE}`)?.n).toBe(0)
            if (tableExists(afterDb, SNAPSHOT_TABLE)) {
              expect(row(afterDb, `SELECT count(*) AS n FROM ${SNAPSHOT_TABLE}`)?.n).toBe(0)
            }
          } finally {
            afterDb.close()
          }
          console.log(`[outbox-contract] migrated ${count} legacy invocations in ${migrationMs.toFixed(1)}ms`)
        } finally {
          try {
            db.close()
          } catch {}
        }
      } finally {
        await removeTemp(dir)
      }
    }
  }, 180_000)

  redTest("DELETE-mode pre-outbox DB migrates to WAL without changing legacy rows", async () => {
    const { dir, filename } = await makeTemp("legacy-delete-mode")
    try {
      await migrate(filename)
      const db = new NativeSQLite(filename)
      try {
        db.exec("PRAGMA foreign_keys = ON")
        db.exec("INSERT INTO oxp_parent_activity (id, first_seen_at, last_seen_at) VALUES ('oxpa_delete_mode', 1, 1)")
        db.exec("INSERT INTO oxp_invocation (id, activity_id, host_run_id, plane, tool, status, time_started) VALUES ('oxpi_delete_mode', 'oxpa_delete_mode', 'host', 'augmentation', 'read', 'success', 1)")
        const before = row(db, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM oxp_invocation")
        db.exec(`DROP TABLE ${TABLE}`)
        db.exec(`DELETE FROM migration WHERE id = '${OUTBOX_MIGRATION}'`)
        db.exec("PRAGMA journal_mode = DELETE")
        db.close()
        expect(await migrateBounded(filename, 60_000)).toBe(true)
        const afterDb = new NativeSQLite(filename)
        try {
          expect(row(afterDb, "SELECT count(*) AS n, sum(length(id)) AS bytes FROM oxp_invocation")).toEqual(before)
          expect(String(Object.values(row(afterDb, "PRAGMA journal_mode") ?? {})[0]).toLowerCase()).toBe("wal")
          expect(tableExists(afterDb, TABLE)).toBe(true)
          expect(integrity(afterDb)).toBe("ok")
        } finally {
          afterDb.close()
        }
      } finally {
        try {
          db.close()
        } catch {}
      }
    } finally {
      await removeTemp(dir)
    }
  }, 120_000)

  redTest("old-shape valid BLOB migration preserves bytes, ACP/old checksums, indexes, and rows", async () => {
    const { dir, filename, before } = await prepareLegacyOutbox("legacy-before", "valid")
    try {
      expect(before.tableType).toBe("TEXT")
      expect(before.indexes).toEqual([...OLD_OUTBOX_INDEXES].sort())
      expect(before.row?.type).toBe("blob")
      await migrate(filename)
      const db = new NativeSQLite(filename)
      try {
        const after = legacyMetadata(db)
        expect(after.tableType).toBe("BLOB")
        expect(after.row?.seq).toBe(before.row?.seq)
        expect(after.row?.type).toBe("blob")
        expect(Array.from(new Uint8Array(after.row?.payload as Uint8Array))).toEqual([7, 8, 9])
        expect(after.migrations).toEqual(before.migrations)
        expect(after.counts).toEqual(before.counts)
        expect(after.indexes).toEqual(expect.arrayContaining([
          "oxp_history_outbox_canonical_event_id_idx",
          "oxp_history_outbox_canonical_invocation_kind_idx",
          "oxp_history_outbox_canonical_pending_due_idx",
          "oxp_history_outbox_canonical_pending_activity_idx",
          "oxp_history_outbox_canonical_payload_ref_idx",
          "oxp_history_outbox_canonical_quarantined_idx",
          "oxp_history_outbox_canonical_status_published_idx",
        ]))
        expect(after.indexes.some((name) => OLD_OUTBOX_INDEXES.includes(name as never))).toBe(false)
        expect(integrity(db)).toBe("ok")
        expect(rows(db, "PRAGMA foreign_key_check")).toEqual([])
      } finally {
        db.close()
      }
    } finally {
      await removeTemp(dir)
    }
  }, 60_000)

  redTest("old-shape TEXT rolls back migration and preserves old table/index/row/checksums", async () => {
    const { dir, filename, before } = await prepareLegacyOutbox("legacy-text-rollback", "text")
    try {
      expect(before.tableType).toBe("TEXT")
      expect(before.row?.type).toBe("text")
      let failure: unknown
      try {
        await migrate(filename)
      } catch (cause) {
        failure = cause
      }
      expect(failure).toBeDefined()
      const db = new NativeSQLite(filename)
      try {
        const after = legacyMetadata(db)
        expect(after).toEqual(before)
        expect(after.indexes).toEqual([...OLD_OUTBOX_INDEXES].sort())
        expect(integrity(db)).toBe("ok")
        expect(rows(db, "PRAGMA foreign_key_check")).toEqual([])
      } finally {
        db.close()
      }
    } finally {
      await removeTemp(dir)
    }
  }, 60_000)

  redTest("old-shape dangling ref rolls back migration and preserves old table/index/row/checksums", async () => {
    const { dir, filename, before } = await prepareLegacyOutbox("legacy-ref-rollback", "dangling")
    try {
      expect(before.row?.payload_ref).toBe(`sha256:${"b".repeat(64)}`)
      let failure: unknown
      try {
        await migrate(filename)
      } catch (cause) {
        failure = cause
      }
      expect(failure).toBeDefined()
      const db = new NativeSQLite(filename)
      try {
        const after = legacyMetadata(db)
        expect(after).toEqual(before)
        expect(after.indexes).toEqual([...OLD_OUTBOX_INDEXES].sort())
        expect(integrity(db)).toBe("ok")
        expect(rows(db, "PRAGMA foreign_key_check")).toEqual([])
      } finally {
        db.close()
      }
    } finally {
      await removeTemp(dir)
    }
  }, 60_000)

  redTest("reader-held pre-outbox DB migration is bounded and leaves a healthy result", async () => {
    const { dir, filename } = await makeTemp("reader-held")
    let reader: ReturnType<typeof spawnFixture> | undefined
    try {
      await migrate(filename)
      const db = new NativeSQLite(filename)
      try {
        db.exec("PRAGMA foreign_keys = ON")
        db.exec("INSERT INTO oxp_parent_activity (id, first_seen_at, last_seen_at) VALUES ('oxpa_reader', 1, 1)")
        db.exec("INSERT INTO oxp_invocation (id, activity_id, host_run_id, plane, tool, status, time_started) VALUES ('oxpi_reader', 'oxpa_reader', 'host', 'augmentation', 'read', 'success', 1)")
        db.exec(`DROP TABLE ${TABLE}`)
        db.exec(`DELETE FROM migration WHERE id = '${OUTBOX_MIGRATION}'`)
      } finally {
        db.close()
      }
      reader = spawnFixture({ mode: "reader", db: filename })
      const ready = await reader.next(10_000)
      expect(ready.outcome).toBe("ready")
      const started = performance.now()
      // Bounded BUSY/rollback while the reader holds its snapshot is acceptable.
      // Do not gate correctness on completing DDL under a reader; retry after release.
      const completedWhileHeld = await migrateBounded(filename, 3_000)
      reader.send("release")
      expect((await reader.next(10_000)).outcome).toBe("released")
      expect(await reader.exited).toBe(0)
      if (!completedWhileHeld) {
        expect(await migrateBounded(filename, 15_000)).toBe(true)
      }
      const elapsed = performance.now() - started
      const afterDb = new NativeSQLite(filename)
      try {
        expect(tableExists(afterDb, TABLE)).toBe(true)
        expect(integrity(afterDb)).toBe("ok")
      } finally {
        afterDb.close()
      }
      console.log(`[outbox-contract] reader-held migration completedWhileHeld=${completedWhileHeld} total=${elapsed.toFixed(1)}ms`)
    } finally {
      reader?.kill()
      await removeTemp(dir)
    }
  }, 60_000)
})
