import { Database as BunDatabase } from "bun:sqlite"
import { expect, test } from "bun:test"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { DatabaseMigration } from "@opencode-ai/core/database/migration"
import { migrations } from "@opencode-ai/core/database/migration.gen"
import { Effect } from "effect"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"

const makeDb = EffectDrizzleSqlite.makeWithDefaults()
function apply(filename: string, beforeCSM: boolean) {
  return Effect.runPromise(Effect.gen(function* () {
    const db = yield* makeDb
    if (beforeCSM) yield* DatabaseMigration.applyOnly(db, migrations.filter(m => !m.id.includes("continuous_supervision")))
    else yield* DatabaseMigration.apply(db)
  }).pipe(Effect.provide(SqliteClient.layer({ filename, disableWAL: true })), Effect.scoped))
}

test("upgrading an existing database preserves ordinary sessions without activating supervision", async () => {
  await using tmp = await tmpdir()
  const filename = path.join(tmp.path, "existing.sqlite")
  await apply(filename, true)
  const before = new BunDatabase(filename)
  let prior: unknown
  try {
    expect(before.query("SELECT name FROM sqlite_master WHERE name='supervision_pair'").get()).toBeNull()
    before.run("INSERT INTO project(id,worktree,time_created,time_updated,sandboxes) VALUES(?,?,?,?,?)",
      ["csm-migration-fixture","/csm/fixture",123,456,"[]"])
    before.run("INSERT INTO session(id,project_id,slug,directory,title,version,agent,time_created,time_updated) VALUES(?,?,?,?,?,?,?,?,?)",
      ["ses_csm_migration","csm-migration-fixture","fixture","/csm/fixture","Original title","test","build",123,456])
    prior = before.query("SELECT * FROM session WHERE id='ses_csm_migration'").get()
    expect(prior).not.toBeNull()
  } finally { before.close() }

  await apply(filename, false)
  // A second startup must not run the additive migration again or change rows.
  await apply(filename, false)
  const after = new BunDatabase(filename, { readonly: true })
  try {
    expect(after.query("SELECT * FROM session WHERE id='ses_csm_migration'").get()).toEqual(prior)
    expect(after.query("SELECT * FROM supervision_pair").all()).toEqual([])
    expect(after.query("SELECT * FROM supervision_decision").all()).toEqual([])
    expect(after.query("SELECT * FROM supervision_completion_review_claim").all()).toEqual([])
    expect(after.query("PRAGMA foreign_key_check").all()).toEqual([])
    expect(after.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }])
  } finally { after.close() }
}, 30_000)
