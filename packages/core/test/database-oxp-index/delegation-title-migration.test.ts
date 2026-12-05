import { expect, test } from "bun:test"
import { Database as NativeDatabase } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "@opencode-ai/core/database/sqlite.bun"
import repair from "../../src/database/migration/20261025153900_oxp_delegation_titles"

test("OXP title migration detaches only proven legacy connector groups and retains every batch handle", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openfork-oxp-titles-"))
  const filename = join(directory, "legacy.db")
  try {
    const db = new NativeDatabase(filename)
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE session_group (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
          owner_ref TEXT, time_updated INTEGER NOT NULL
        );
        CREATE TABLE session (
          id TEXT PRIMARY KEY, title TEXT NOT NULL,
          group_id TEXT REFERENCES session_group(id)
        );
        CREATE TABLE session_group_member (
          group_id TEXT NOT NULL REFERENCES session_group(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
          origin TEXT NOT NULL, locked INTEGER NOT NULL, position INTEGER NOT NULL,
          time_added INTEGER NOT NULL, PRIMARY KEY(group_id, session_id)
        );
        INSERT INTO session_group VALUES
          ('grp_oxp_legacy','OXP delegated workers','delegation','oxp:connector:root',1),
          ('grp_batch','OXP delegated batch','delegation','oxp-batch:oxp:connector:root:nonce',1),
          ('grp_batch_no_source','OXP delegated batch','delegation','oxp-batch:oxp:connector:root:nonce2',1),
          ('grp_manual','My retained group','user',NULL,1),
          ('grp_real','OXP delegated workers','user',NULL,1);
        INSERT INTO session VALUES
          ('worker_1','Independent research A','grp_oxp_legacy'),
          ('worker_2','Independent research B','grp_oxp_legacy'),
          ('worker_3','Review title system','grp_batch'),
          ('worker_4','Verify batch behavior','grp_batch'),
          ('worker_5','OXP delegated worker','grp_batch_no_source'),
          ('manual','Personal session','grp_real');
        INSERT INTO session_group_member VALUES
          ('grp_oxp_legacy','worker_1','delegation',1,1,1),
          ('grp_oxp_legacy','worker_2','delegation',1,2,2),
          ('grp_manual','worker_1','user',0,3,3),
          ('grp_batch','worker_3','delegation',1,1,1),
          ('grp_batch','worker_4','delegation',1,2,2),
          ('grp_batch_no_source','worker_5','delegation',1,1,1),
          ('grp_real','manual','user',0,1,1);
      `)
    } finally {
      db.close()
    }

    await Effect.runPromise(Effect.gen(function* () {
      const database = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* database.transaction((tx) => repair.up(tx), { behavior: "immediate" })
      yield* database.transaction((tx) => repair.up(tx), { behavior: "immediate" })
    }).pipe(Effect.provide(sqliteLayer({ filename }))))

    const read = new NativeDatabase(filename, { readonly: true, create: false })
    try {
      const groups = read.query("SELECT id,name FROM session_group ORDER BY id").all() as { id: string; name: string }[]
      expect(groups).not.toContainEqual({ id: "grp_oxp_legacy", name: "OXP delegated workers" })
      expect(groups).toContainEqual({ id: "grp_batch", name: "Review title system (+1 more)" })
      expect(groups).toContainEqual({ id: "grp_batch_no_source", name: "Untitled batch #_no_source" })
      expect(groups).toContainEqual({ id: "grp_manual", name: "My retained group" })
      expect(groups).toContainEqual({ id: "grp_real", name: "OXP delegated workers" })

      const workers = read.query("SELECT id,title,group_id FROM session ORDER BY id").all() as {
        id: string; title: string; group_id: string | null
      }[]
      expect(workers.find((w) => w.id === "worker_1")).toEqual({
        id: "worker_1", title: "Independent research A", group_id: "grp_manual",
      })
      expect(workers.find((w) => w.id === "worker_2")?.group_id).toBeNull()
      expect(workers.find((w) => w.id === "worker_3")?.group_id).toBe("grp_batch")
      expect(read.query("SELECT count(*) AS count FROM session_group_member WHERE group_id = 'grp_oxp_legacy'").get())
        .toEqual({ count: 0 })
      expect(read.query("SELECT count(*) AS count FROM session_group_member WHERE group_id = 'grp_batch' AND locked = 1").get())
        .toEqual({ count: 2 })
    } finally {
      read.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 15_000)
