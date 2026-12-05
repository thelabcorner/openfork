/** Compare full turn hydration against the production snapshot-envelope read.
 *  Run from packages/opencode: bun test/session/bench-summary-envelope.ts
 *  Disposable file-backed database; no providers, installed app or live DB. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, SessionID } from "../../src/session/schema"

const directory = mkdtempSync(join(tmpdir(), "openfork-summary-envelope-"))
const sessionID = SessionID.make("ses_envelope_bench")
const messageID = MessageID.make("msg_target")
const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!

try {
  const results = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const database = yield* Database.Service
    const { db } = database
    yield* db.run(sql`INSERT INTO project (id,worktree,name,sandboxes,time_created,time_updated) VALUES ('proj_envelope_bench','/bench','bench','[]',1000,1000)`)
    yield* db.run(sql`INSERT INTO session (id,project_id,directory,slug,title,version,time_created,time_updated) VALUES (${sessionID},'proj_envelope_bench','/bench','bench','bench','1',1000,1000)`)
    yield* db.run(sql`WITH RECURSIVE nums(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n<4999)
      INSERT INTO message (id,session_id,time_created,time_updated,data)
      SELECT printf('msg_old_%07d',n),${sessionID},n,n,json_object('role','assistant','parentID','msg_unrelated','time',json_object('created',n)) FROM nums`)
    yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES (${messageID},${sessionID},10000,10000,'{"role":"user","time":{"created":10000}}')`)
    for (let i = 0; i < 12; i++) {
      const id = `msg_assistant_${String(i).padStart(2,"0")}`
      const time = 10001+i
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES (${id},${sessionID},${time},${time},${JSON.stringify({role:"assistant",parentID:messageID,time:{created:time}})})`)
      for (const [suffix,type] of [["00_start","step-start"],["99_finish","step-finish"]] as const) {
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data,context_projection_version,context_kind) VALUES (${`prt_${i}_${suffix}`},${id},${sessionID},${time},${time},${JSON.stringify({type,snapshot:`${type}-${i}`})},1,${type})`)
      }
    }
    const input = { sessionID, messageID }
    const old = Effect.gen(function* () {
      const rows = yield* MessageV2.turnMessages(input).pipe(Effect.provideService(Database.Service, Database.Service.of({ ...database, db: database.readDb })))
      return { target: rows.find(m => m.info.id === messageID)?.info, ...MessageV2.snapshotBounds(rows.flatMap(m => m.parts)) }
    })
    const next = MessageV2.turnSnapshotEnvelope(input)
    const result = []
    for (const payloadBytes of [4096, 256 * 1024, 1024 * 1024]) {
      yield* db.run(sql`DELETE FROM part WHERE context_kind='tool' OR id LIKE 'prt_tool_%'`)
      for (let i = 0; i < 12; i++) {
        const id = `msg_assistant_${String(i).padStart(2,"0")}`
        const payload = JSON.stringify({type:"tool",tool:"read",state:{status:"completed",output:"x".repeat(payloadBytes)}})
        // Two current and two legacy rows per assistant. The legacy fallback
        // still parses JSON in SQLite, but does not transfer non-marker data.
        for (let j = 0; j < 4; j++) yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data,context_projection_version,context_kind) VALUES (${`prt_tool_${i}_${j}`},${id},${sessionID},10001,10001,${payload},${j<2?1:0},${j<2?"tool":null})`)
      }
      const baseline = yield* old
      const candidate = yield* next
      assert.deepEqual(candidate, baseline)
      const previous: number[] = [], patched: number[] = []
      for (let round=0;round<7;round++) {
        for (const mode of round%2===0?["old","next"] as const:["next","old"] as const) {
          const start=performance.now()
          const value=yield* (mode==="old"?old:next)
          ;(mode==="old"?previous:patched).push(performance.now()-start)
          assert.deepEqual(value, baseline)
        }
      }
      result.push({ unrelatedMessages:5000, assistants:12, toolParts:48, payloadBytes, oldMedianMs:median(previous), newMedianMs:median(patched), oldRawToolOutputBytes:48*payloadBytes, envelopeBytes:Buffer.byteLength(JSON.stringify(candidate)), parity:true })
    }
    return result
  }).pipe(Effect.provide(Database.layerFromPath(join(directory,"bench.db"))))))
  console.log(JSON.stringify({runtime:process.versions.bun,results},null,2))
} finally { rmSync(directory,{recursive:true,force:true}) }