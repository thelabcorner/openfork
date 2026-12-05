import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, SessionID } from "../../src/session/schema"
import { retireSpecificRecoveryContinuation } from "../../src/session/limit-recovery-retirement"
import type { Session } from "../../src/session/session"

test("indexed V1 message-info read needs neither the transcript nor Part content", async () => {
  const folder = mkdtempSync(join(tmpdir(), "openfork-message-info-index-"))
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { db, readDb } = yield* Database.Service
      const sessionID = SessionID.make("ses_indexed_message_info_a")
      const foreignID = SessionID.make("ses_indexed_message_info_b")
      const messageID = MessageID.make("msg_indexed_message_info_target")
      yield* db.run(sql`INSERT INTO project (id,worktree,name,sandboxes,time_created,time_updated)
        VALUES ('proj_message_info_index','/message-info','message-info','[]',1000,1000)`)
      for (const id of [sessionID, foreignID]) {
        yield* db.run(sql`INSERT INTO session (id,project_id,directory,slug,title,version,time_created,time_updated)
          VALUES (${id},'proj_message_info_index','/message-info','message-info','Info','1',1000,1000)`)
      }
      // Model the same expensive session history that UI/retirement used to
      // materialize, but do not make the indexed metadata test read any of it.
      yield* db.run(sql`WITH RECURSIVE nums(n) AS (
          SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n<4999
        )
        INSERT INTO message (id,session_id,time_created,time_updated,data)
        SELECT printf('msg_indexed_old_%06d',n), ${sessionID}, 2000+n, 2000+n,
          json_object('role','assistant','time',json_object('created',2000+n))
        FROM nums`)
      const summary = [{ file: "selected.txt", additions: 4, deletions: 1 }]
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES (${messageID},${sessionID},1000,1000,
          ${JSON.stringify({
            role: "user",
            time: { created: 1000 },
            summary: { diffs: summary },
            provenance: { owner: "host", source: "recovery.continuation", lifetime: "current" },
          })})`)
      // Deliberately malformed legacy Part content: decoding the selected
      // message's parts would fail. Its metadata remains independently valid.
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prt_message_info_bad',${messageID},${sessionID},1000,1000,'invalid-json')`)

      const selected = yield* MessageV2.getInfo({ sessionID, messageID }).pipe(
        Effect.provideService(Database.Service, Database.Service.of({
          ...(yield* Database.Service), db: readDb, readDb,
        })),
      )
      expect(selected?.id).toBe(messageID)
      expect(selected?.role).toBe("user")
      expect(selected?.role === "user" ? selected.summary?.diffs : undefined).toEqual(summary)
      expect(yield* MessageV2.getInfo({ sessionID: foreignID, messageID })).toBeUndefined()
      expect(yield* MessageV2.getInfo({ sessionID, messageID: MessageID.make("msg_indexed_missing") })).toBeUndefined()
    }).pipe(Effect.provide(Database.layerFromPath(join(folder, "indexed.db"))))))
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}, 45_000)

test("exact continuation retirement never hydrates other historical messages", async () => {
  const sessionID = SessionID.make("ses_indexed_retirement")
  const messageID = MessageID.make("msg_indexed_retirement")
  const source = {
    id: messageID,
    sessionID,
    role: "user",
    time: { created: 1000 },
    provenance: { owner: "host", source: "recovery.continuation", lifetime: "current" },
  } as const
  const writes: unknown[] = []
  const session = {
    messages: () => Effect.die("unbounded history must never be called"),
    messageInfo: (input: { sessionID: SessionID; messageID: MessageID }) =>
      Effect.succeed(input.sessionID === sessionID && input.messageID === messageID ? source : undefined),
    updateMessage: (value: unknown) => Effect.sync(() => { writes.push(value); return value }),
  } as unknown as Session.Interface
  expect(await Effect.runPromise(retireSpecificRecoveryContinuation(session, sessionID, messageID))).toBe(true)
  expect(writes).toHaveLength(1)
  expect((writes[0] as { provenance: { lifetime?: string } }).provenance.lifetime).toBe("historical")
  expect(await Effect.runPromise(retireSpecificRecoveryContinuation(
    session, sessionID, MessageID.make("msg_another_generation"),
  ))).toBe(false)
  expect(writes).toHaveLength(1)
})