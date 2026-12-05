/**
 * S1a.3 focused migration-repair proof for a possible already-migrated old DB.
 *
 * These are normal (green) schema/migration tests, not the RED oracle. They
 * build a disposable database that has the exact old `20261123180528` outbox
 * table/index set journaled, seed ACP usage rows, then remove only the new
 * forward migrations and re-open. The new snapshot + outbox rebuild must:
 *
 * - preserve a valid legacy inline BLOB row;
 * - roll back atomically on a legacy TEXT inline row (typeof gate, no CAST);
 * - roll back atomically on a dangling content-addressed payload_ref;
 * - preserve the old outbox and ACP migration checksum rows, ACP counts, and
 *   the exact old table/index/foreign-key shape on failure.
 *
 * No live DB/app/sidecar is touched. All databases live under the repository-
 * local, Git-ignored performance scratch.
 */
import { describe, expect, test } from "bun:test"
import { Database as NativeSQLite } from "bun:sqlite"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"

const CORE_ROOT = resolve(import.meta.dir, "../..")
const SCRATCH_ROOT = join(CORE_ROOT, "node_modules", ".cache", "openfork-performance", "s1a3-migration-repair")
const TABLE = "oxp_history_outbox"
const SNAPSHOT_TABLE = "oxp_history_payload_snapshot"
const OLD_OUTBOX_MIGRATION = "20261123180528_oxp_history_outbox"
const ACP_MIGRATION = "20261123172353_session_message_usage_ledger"
const OLD_OUTBOX_CHECKSUM = "4b6cb58314a81ed1ce7735081e5edfb7448ebf02621119eef7819ad62eb0203d"
const ACP_CHECKSUM = "7032e0871d6fb531e9714ee2773137dd65aea90e6a0ddde0c4ca57bff14eeb93"
const NEW_MIGRATIONS = [
  "20261123194952_oxp_history_payload_snapshot",
  "20261123195032_oxp_history_outbox_canonical",
  "20261123195130_oxp_history_outbox_guards",
] as const
const OLD_INDEXES = [
  "oxp_history_outbox_activity_seq_idx",
  "oxp_history_outbox_event_id_idx",
  "oxp_history_outbox_invocation_kind_idx",
  "oxp_history_outbox_status_published_idx",
  "oxp_history_outbox_status_seq_idx",
] as const
const CANONICAL_INDEXES = [
  "oxp_history_outbox_canonical_event_id_idx",
  "oxp_history_outbox_canonical_invocation_kind_idx",
  "oxp_history_outbox_canonical_payload_ref_idx",
  "oxp_history_outbox_canonical_pending_activity_idx",
  "oxp_history_outbox_canonical_pending_due_idx",
  "oxp_history_outbox_canonical_quarantined_idx",
  "oxp_history_outbox_canonical_status_published_idx",
] as const

type Row = Record<string, unknown>

const makeTemp = async (label: string) => {
  await mkdir(SCRATCH_ROOT, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH_ROOT, `${label}-`))
  return { dir, filename: join(dir, "repair.db") }
}

const removeTemp = async (dir: string) => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

const layerFor = (filename: string) =>
  AppNodeBuilder.build(LayerNode.group([Database.node]), [[Database.node, Database.layerFromPath(filename)]])

const migrate = async (filename: string) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Database.Service
      }),
    ).pipe(Effect.provide(layerFor(filename))),
  )
}

const row = (db: NativeSQLite, sql: string, ...params: unknown[]): Row | undefined => {
  const result = db.query(sql).get(...(params as never[])) as Row | null
  return result ?? undefined
}

const rows = (db: NativeSQLite, sql: string, ...params: unknown[]): Row[] =>
  db.query(sql).all(...(params as never[])) as Row[]

const integrity = (db: NativeSQLite) => String(Object.values(row(db, "PRAGMA integrity_check") ?? {})[0] ?? "")

const OLD_OUTBOX_TABLE_SQL = `
  CREATE TABLE \`${TABLE}\` (
    \`seq\` integer PRIMARY KEY AUTOINCREMENT,
    \`activity_id\` text NOT NULL,
    \`invocation_id\` text NOT NULL,
    \`kind\` text NOT NULL,
    \`event_id\` text NOT NULL,
    \`event_type\` text NOT NULL,
    \`event_version\` integer NOT NULL,
    \`canonical_version\` integer DEFAULT 1 NOT NULL,
    \`digest_algorithm\` text DEFAULT 'sha256' NOT NULL,
    \`payload_digest\` text NOT NULL,
    \`payload_bytes\` integer NOT NULL,
    \`payload_storage\` text NOT NULL,
    \`payload_inline\` text,
    \`payload_ref\` text,
    \`status\` text DEFAULT 'pending' NOT NULL,
    \`attempts\` integer DEFAULT 0 NOT NULL,
    \`next_attempt_at\` integer DEFAULT 0 NOT NULL,
    \`created_at\` integer NOT NULL,
    \`published_at\` integer,
    \`event_seq\` integer,
    \`quarantined_at\` integer,
    \`last_failure_code\` text,
    CONSTRAINT \`fk_oxp_history_outbox_invocation_id_oxp_invocation_id_fk\` FOREIGN KEY (\`invocation_id\`) REFERENCES \`oxp_invocation\`(\`id\`) ON DELETE RESTRICT,
    CONSTRAINT "oxp_history_outbox_storage_check" CHECK(("payload_storage" = 'inline' AND "payload_inline" IS NOT NULL AND "payload_ref" IS NULL) OR ("payload_storage" = 'content_addressed' AND "payload_ref" IS NOT NULL AND "payload_inline" IS NULL)),
    CONSTRAINT "oxp_history_outbox_inline_cap_check" CHECK("payload_inline" IS NULL OR length(CAST("payload_inline" AS BLOB)) <= 65536),
    CONSTRAINT "oxp_history_outbox_bytes_check" CHECK("payload_bytes" > 0 AND "payload_bytes" <= 67108864),
    CONSTRAINT "oxp_history_outbox_digest_check" CHECK(length("payload_digest") = 64)
  );
`

const OLD_OUTBOX_INDEX_SQL = [
  `CREATE UNIQUE INDEX \`oxp_history_outbox_event_id_idx\` ON \`${TABLE}\` (\`event_id\`);`,
  `CREATE UNIQUE INDEX \`oxp_history_outbox_invocation_kind_idx\` ON \`${TABLE}\` (\`invocation_id\`,\`kind\`);`,
  `CREATE INDEX \`oxp_history_outbox_status_seq_idx\` ON \`${TABLE}\` (\`status\`,\`seq\`);`,
  `CREATE INDEX \`oxp_history_outbox_activity_seq_idx\` ON \`${TABLE}\` (\`activity_id\`,\`seq\`);`,
  `CREATE INDEX \`oxp_history_outbox_status_published_idx\` ON \`${TABLE}\` (\`status\`,\`published_at\`);`,
] as const

const prepareOldDb = async (label: string, payload: "valid" | "text" | "dangling") => {
  const temp = await makeTemp(label)
  await migrate(temp.filename)
  const db = new NativeSQLite(temp.filename)
  try {
    db.exec("PRAGMA foreign_keys = ON")
    db.exec("INSERT INTO project (id, worktree, sandboxes, time_created, time_updated) VALUES ('prj_acp', '/acp', '[]', 1, 1)")
    db.exec(
      "INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_acp', 'prj_acp', 'acp', '/acp', 'acp', '1', 1, 1)",
    )
    db.exec(
      `INSERT INTO message (id, session_id, data, time_created, time_updated, context_summary, context_opaque) VALUES ('msg_acp', 'ses_acp', '{"role":"user"}', 1, 1, 0, 0)`,
    )
    db.exec(
      "INSERT INTO session_message_usage (message_id, session_id, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, parts) VALUES ('msg_acp', 'ses_acp', 1.5, 10, 20, 0, 0, 0, 1)",
    )
    db.exec("INSERT INTO oxp_parent_activity (id, first_seen_at, last_seen_at) VALUES ('oxpa_repair', 1, 1)")
    db.exec(
      "INSERT INTO oxp_invocation (id, activity_id, host_run_id, plane, tool, status, time_started) VALUES ('oxpi_repair', 'oxpa_repair', 'host', 'augmentation', 'read', 'running', 1)",
    )
    db.exec(`DROP TABLE ${TABLE}`)
    db.exec(`DROP TABLE ${SNAPSHOT_TABLE}`)
    for (const id of NEW_MIGRATIONS) db.query("DELETE FROM migration WHERE id = ?").run(id)
    db.exec(OLD_OUTBOX_TABLE_SQL)
    for (const sql of OLD_OUTBOX_INDEX_SQL) db.exec(sql)
    const base = {
      activity_id: "oxpa_repair",
      invocation_id: "oxpi_repair",
      kind: "admitted",
      event_id: "evt_repair",
      event_type: "oxpHistory.invocation.admitted",
      event_version: 1,
      canonical_version: 1,
      digest_algorithm: "sha256",
    }
    if (payload === "valid") {
      db.query(
        `INSERT INTO ${TABLE} (activity_id, invocation_id, kind, event_id, event_type, event_version, canonical_version, digest_algorithm, payload_digest, payload_bytes, payload_storage, payload_inline, status, attempts, next_attempt_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,3,'inline',?,'pending',0,0,1)`,
      ).run(
        base.activity_id,
        base.invocation_id,
        base.kind,
        base.event_id,
        base.event_type,
        base.event_version,
        base.canonical_version,
        base.digest_algorithm,
        "a".repeat(64),
        new Uint8Array([1, 2, 3]),
      )
    } else if (payload === "text") {
      db.query(
        `INSERT INTO ${TABLE} (activity_id, invocation_id, kind, event_id, event_type, event_version, canonical_version, digest_algorithm, payload_digest, payload_bytes, payload_storage, payload_inline, status, attempts, next_attempt_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,11,'inline','legacy-text','pending',0,0,1)`,
      ).run(
        base.activity_id,
        base.invocation_id,
        base.kind,
        base.event_id,
        base.event_type,
        base.event_version,
        base.canonical_version,
        base.digest_algorithm,
        "a".repeat(64),
      )
    } else {
      db.query(
        `INSERT INTO ${TABLE} (activity_id, invocation_id, kind, event_id, event_type, event_version, canonical_version, digest_algorithm, payload_digest, payload_bytes, payload_storage, payload_ref, status, attempts, next_attempt_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,65537,'content_addressed',?,'pending',0,0,1)`,
      ).run(
        base.activity_id,
        base.invocation_id,
        base.kind,
        base.event_id,
        base.event_type,
        base.event_version,
        base.canonical_version,
        base.digest_algorithm,
        "b".repeat(64),
        `sha256:${"b".repeat(64)}`,
      )
    }
  } finally {
    db.close()
  }
  return temp
}

const readOutbox = (filename: string) => {
  const db = new NativeSQLite(filename)
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    return {
      count: row(db, `SELECT count(*) AS n FROM ${TABLE}`),
      value: row(db, `SELECT typeof(payload_inline) AS type, payload_inline AS payload FROM ${TABLE} LIMIT 1`),
      integrity: integrity(db),
    }
  } finally {
    db.close()
  }
}

const snapshotState = (filename: string) => {
  const db = new NativeSQLite(filename)
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    const table = row(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", TABLE)
    return {
      tableSql: String(table?.sql ?? ""),
      indexes: rows(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name", TABLE).map(
        (entry) => String(entry.name),
      ),
      columns: rows(db, `PRAGMA table_info(${TABLE})`).map((entry) => ({
        name: String(entry.name),
        type: String(entry.type),
      })),
      foreignTables: rows(db, `PRAGMA foreign_key_list(${TABLE})`).map((entry) => String(entry.table)),
      oldChecksum: row(db, "SELECT checksum FROM migration WHERE id = ?", OLD_OUTBOX_MIGRATION)?.checksum,
      acpChecksum: row(db, "SELECT checksum FROM migration WHERE id = ?", ACP_MIGRATION)?.checksum,
      acpCounts: row(db, "SELECT count(*) AS n, sum(tokens_input) AS tokens FROM session_message_usage"),
    }
  } finally {
    db.close()
  }
}

const expectOldShape = (state: ReturnType<typeof snapshotState>) => {
  expect(state.tableSql).toContain("67108864")
  expect(state.tableSql.toLowerCase()).toContain("payload_inline` text")
  expect(state.columns.find((column) => column.name === "payload_inline")?.type).toBe("TEXT")
  expect(state.foreignTables).toEqual(["oxp_invocation"])
  expect(state.indexes).toEqual([...OLD_INDEXES])
  expect(state.oldChecksum).toBe(OLD_OUTBOX_CHECKSUM)
  expect(state.acpChecksum).toBe(ACP_CHECKSUM)
  expect(state.acpCounts).toEqual({ n: 1, tokens: 10 })
}

describe("S1a.3 old outbox migration repair", () => {
  test("valid legacy inline BLOB row is copied into the canonical table", async () => {
    const temp = await prepareOldDb("valid", "valid")
    try {
      const before = snapshotState(temp.filename)
      expectOldShape(before)

      await migrate(temp.filename)
      const after = snapshotState(temp.filename)
      expect(after.oldChecksum).toBe(OLD_OUTBOX_CHECKSUM)
      expect(after.acpChecksum).toBe(ACP_CHECKSUM)
      expect(after.acpCounts).toEqual(before.acpCounts)
      expect(after.columns.find((column) => column.name === "payload_inline")?.type).toBe("BLOB")
      expect(after.foreignTables).toEqual(
        expect.arrayContaining(["oxp_parent_activity", "oxp_invocation", SNAPSHOT_TABLE]),
      )
      expect(after.indexes).toEqual([...CANONICAL_INDEXES])
      expect(after.indexes).not.toContain("oxp_history_outbox_event_id_idx")

      const outbox = readOutbox(temp.filename)
      expect(outbox.count?.n).toBe(1)
      expect(outbox.value?.type).toBe("blob")
      expect(Array.from(new Uint8Array(outbox.value?.payload as Uint8Array))).toEqual([1, 2, 3])
      expect(outbox.integrity).toBe("ok")
      const db = new NativeSQLite(temp.filename)
      try {
        expect(row(db, `SELECT count(*) AS n FROM ${SNAPSHOT_TABLE}`)?.n).toBe(0)
      } finally {
        db.close()
      }
    } finally {
      await removeTemp(temp.dir)
    }
  }, 60_000)

  test("legacy TEXT inline row fails atomically and preserves the old row, checksums, ACP counts, and shape", async () => {
    const temp = await prepareOldDb("text", "text")
    try {
      const before = snapshotState(temp.filename)
      expectOldShape(before)

      let failure: unknown
      try {
        await migrate(temp.filename)
      } catch (cause) {
        failure = cause
      }
      expect(failure).toBeDefined()

      const after = snapshotState(temp.filename)
      expect(after.oldChecksum).toBe(OLD_OUTBOX_CHECKSUM)
      expect(after.acpChecksum).toBe(ACP_CHECKSUM)
      expect(after.acpCounts).toEqual(before.acpCounts)
      expect(after.tableSql).toBe(before.tableSql)
      expect(after.indexes).toEqual(before.indexes)
      expect(after.columns).toEqual(before.columns)
      expect(after.foreignTables).toEqual(before.foreignTables)

      const outbox = readOutbox(temp.filename)
      expect(outbox.count?.n).toBe(1)
      expect(outbox.value?.type).toBe("text")
      expect(outbox.value?.payload).toBe("legacy-text")
      expect(outbox.integrity).toBe("ok")
    } finally {
      await removeTemp(temp.dir)
    }
  }, 60_000)

  test("dangling content-addressed ref fails atomically and preserves the old row, checksums, ACP counts, and shape", async () => {
    const temp = await prepareOldDb("dangling", "dangling")
    try {
      const before = snapshotState(temp.filename)
      expectOldShape(before)

      let failure: unknown
      try {
        await migrate(temp.filename)
      } catch (cause) {
        failure = cause
      }
      expect(failure).toBeDefined()

      const after = snapshotState(temp.filename)
      expect(after.oldChecksum).toBe(OLD_OUTBOX_CHECKSUM)
      expect(after.acpChecksum).toBe(ACP_CHECKSUM)
      expect(after.acpCounts).toEqual(before.acpCounts)
      expect(after.tableSql).toBe(before.tableSql)
      expect(after.indexes).toEqual(before.indexes)
      expect(after.columns).toEqual(before.columns)
      expect(after.foreignTables).toEqual(before.foreignTables)

      const outbox = readOutbox(temp.filename)
      expect(outbox.count?.n).toBe(1)
      expect(outbox.value?.type).toBe("null")
      expect(outbox.integrity).toBe("ok")
      const db = new NativeSQLite(temp.filename)
      try {
        expect(row(db, `SELECT count(*) AS n FROM ${TABLE} WHERE payload_ref IS NOT NULL`)?.n).toBe(1)
        expect(rows(db, `SELECT payload_ref FROM ${TABLE}`)[0]?.payload_ref).toBe(`sha256:${"b".repeat(64)}`)
      } finally {
        db.close()
      }
    } finally {
      await removeTemp(temp.dir)
    }
  }, 60_000)
})
