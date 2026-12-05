import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Database as SQLite } from "bun:sqlite"
import { Effect } from "effect"
import { Database } from "../src/database/database"

const open = (file: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Database.Service
    }).pipe(Effect.provide(Database.layerFromPath(file))),
  )

test("ledger migration is DDL-only and survives malformed/opaque historical JSON", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "openfork-ledger-migration-"))
  const file = path.join(directory, "ledger.db")
  try {
    await open(file)
    const raw = new SQLite(file)
    raw.exec("PRAGMA foreign_keys = OFF")
    raw.run(
      `INSERT INTO project (id, worktree, sandboxes, time_created, time_updated)
       VALUES ('project_ledger_migration', '/project', '[]', 1, 1)`,
    )
    raw.run(
      `INSERT INTO session (id, project_id, slug, directory, title, version, cost, time_created, time_updated)
       VALUES ('ses_ledger_migration', 'project_ledger_migration', 'ledger', '/project', 'ledger', 'test', 9, 1, 2)`,
    )
    raw.run(
      `INSERT INTO message (id, session_id, time_created, time_updated, data)
       VALUES ('msg_ledger_bad', 'ses_ledger_migration', 3, 3, 'not-json')`,
    )
    raw.run(
      `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
       VALUES ('prt_ledger_bad', 'msg_ledger_bad', 'ses_ledger_migration', 3, 3, 'not-json')`,
    )
    // Simulate an old database that has not seen this migration yet.
    raw.run("DROP TABLE session_message_usage")
    raw.run("DELETE FROM migration WHERE id = '20261123172353_session_message_usage_ledger'")
    raw.close()

    await open(file)
    const verify = new SQLite(file)
    const table = verify
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='session_message_usage'")
      .get() as { name: string } | null
    expect(table?.name).toBe("session_message_usage")
    // No eager backfill: the malformed row was never decoded during upgrade.
    expect(verify.query("SELECT count(*) AS count FROM session_message_usage").get()).toEqual({ count: 0 })
    verify.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
