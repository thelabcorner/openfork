import { describe, expect, test } from "bun:test"
import { Database as SQLite } from "bun:sqlite"
import { Effect } from "effect"
import recoveryState from "../../src/database/migration/20261117201409_v1_recovery_state"
import backfillCursor from "../../src/database/migration/20261117202004_v1_recovery_backfill_cursor"
import updatedProbe from "../../src/database/migration/20261117202806_v1_recovery_updated_probe"
import generationStep from "../../src/database/migration/20261117204045_session_v1_generation_step"
import generationProtocol from "../../src/database/migration/20261117223736_session_execution_generation_protocol"

describe("V1 recovery migration upgrade", () => {
  test("retains historical uncertainty and adds exact-generation evidence without rewriting history", async () => {
    const db = new SQLite(":memory:")
    try {
      db.exec("PRAGMA foreign_keys=ON")
      db.exec("CREATE TABLE session(id TEXT PRIMARY KEY)")
      db.exec("CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
      db.exec("INSERT INTO session VALUES ('ses_legacy')")
      db.prepare("INSERT INTO message VALUES (?,?,?,?,?)")
        .run("msg_closed", "ses_legacy", 100, 200, JSON.stringify({ role: "assistant", time: { created: 100, completed: 200 } }))
      db.prepare("INSERT INTO message VALUES (?,?,?,?,?)")
        .run("msg_open", "ses_legacy", 150, 155, JSON.stringify({ role: "assistant", time: { created: 150 } }))
      const before = db.query("SELECT id,data FROM message ORDER BY id").all()
      const migrations = [recoveryState, backfillCursor, updatedProbe, generationStep, generationProtocol]
      for (const migration of migrations) {
        await Effect.runPromise(migration.up({
          run: (statement: string) => Effect.sync(() => { db.exec(statement) }),
        } as never))
      }
      expect(db.query("SELECT id,data FROM message ORDER BY id").all()).toEqual(before)
      expect(db.query("SELECT recovery_state FROM message ORDER BY id").all()).toEqual([
        { recovery_state: null }, { recovery_state: null },
      ])
      const indexes = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index'").all()
      expect(indexes.map((row) => row.name)).toContain("message_session_recovery_candidate_idx")
      expect(indexes.map((row) => row.name)).toContain("message_session_recovery_updated_idx")
      expect(indexes.map((row) => row.name)).toContain("session_v1_generation_step_generation_state_idx")
      expect(indexes.map((row) => row.name)).toContain("session_execution_generation_protocol_owner_idx")
      const queryPlan = db.query<{ detail: string }, []>(
        "EXPLAIN QUERY PLAN SELECT id,data FROM message WHERE session_id='ses_legacy' AND time_created>=50 AND (recovery_state IS NULL OR recovery_state='assistant_open') ORDER BY time_created DESC,id DESC LIMIT 32",
      ).all()
      expect(queryPlan.some((row) => row.detail.includes("message_session_recovery_candidate_idx"))).toBe(true)
      db.exec("UPDATE message SET recovery_state='assistant_open' WHERE id='msg_open'")
      db.exec("INSERT INTO session_v1_generation_step(message_id,session_id,generation,owner_id,start_event_seq,state) VALUES ('msg_open','ses_legacy',7,'runtime-owner:old',100,'open')")
      expect(db.query("SELECT generation,state FROM session_v1_generation_step").get())
        .toEqual({ generation: 7, state: "open" })
      db.exec("DELETE FROM message WHERE id='msg_open'")
      expect(db.query("SELECT COUNT(*) AS n FROM session_v1_generation_step").get()).toEqual({ n: 0 })
      db.exec("INSERT INTO session_v1_recovery_backfill(id,watermark_rowid) VALUES (1,21)")
      expect(db.query("SELECT watermark_rowid FROM session_v1_recovery_backfill").get())
        .toEqual({ watermark_rowid: 21 })
    } finally {
      db.close()
    }
  })
})
