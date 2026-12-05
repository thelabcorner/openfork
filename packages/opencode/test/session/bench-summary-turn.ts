/**
 * Disposable microbenchmark for SessionSummary.summarize's history demand.
 *
 * Current summarize hydrates the complete raw V1 Session transcript and then
 * filters to the addressed user turn. The narrow candidate reads the exact
 * producer-persisted parent relationship and hydrates only that turn. This
 * script measures both against disposable file-backed databases; it never
 * touches the installed app, a live DB, or production Sessions.
 *
 * Run:
 *   bun test/session/bench-summary-turn.ts
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, SessionID } from "../../src/session/schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"

type Candidate = {
  readonly all: SessionV1.WithParts[]
  readonly hydratedMessages: number
  readonly hydratedParts: number
}

const sizes = [5_000, 20_000]
const rounds = 7

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

const seed = (sessionID: SessionID, count: number) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`INSERT INTO project (id,worktree,name,sandboxes,time_created,time_updated)
      VALUES ('proj_summary_turn_bench','/summary-turn','summary-turn','[]',1000,1000)`)
    yield* db.run(sql`INSERT INTO session (id,project_id,directory,slug,title,version,time_created,time_updated)
      VALUES (${sessionID},'proj_summary_turn_bench','/summary-turn','summary-turn','bench','1',1000,1000)`)

    // Every unrelated turn has a multi-KiB tool Part. The current reader must
    // transfer and decode all of them; the narrow reader must never touch them.
    yield* db.run(sql`WITH RECURSIVE nums(n) AS (
        SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n < ${count - 8}
      )
      INSERT INTO message (id,session_id,time_created,time_updated,data)
      SELECT printf('msg_bench_old_%07d',n), ${sessionID}, 2000+n, 2000+n,
        json_object(
          'role','assistant',
          'parentID', printf('msg_bench_user_%07d', n / 2),
          'time', json_object('created', 2000+n),
          'error', json_object('name','UnknownError')
        )
      FROM nums`)
    yield* db.run(sql`WITH RECURSIVE nums(n) AS (
        SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n < ${count - 8}
      )
      INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
      SELECT printf('prt_bench_old_%07d',n), printf('msg_bench_old_%07d',n), ${sessionID}, 2000+n, 2000+n,
        json_object('type','tool','tool','bash','callID',printf('call_%07d',n),
          'state',json_object('status','completed','input',json_object('command','true'),
          'output',printf('%*s',4096,''),'time',json_object('start',2000+n,'end',2000+n)))
      FROM nums`)

    // The addressed turn: one user and two assistants, with a snapshot envelope
    // whose first step-start and last step-finish own the turn diff.
    yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
      VALUES (${MessageID.make("msg_bench_target_user")},${sessionID},${9_000_000},${9_000_000},
        ${JSON.stringify({
          role: "user",
          time: { created: 9_000_000 },
          provenance: { owner: "host", source: "task.summary", lifetime: "current" },
        })})`)
    for (const [index, messageID] of ["msg_bench_target_a1", "msg_bench_target_a2"].entries()) {
      const created = 9_000_001 + index
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES (${MessageID.make(messageID)},${sessionID},${created},${created},
          ${JSON.stringify({
            role: "assistant",
            parentID: "msg_bench_target_user",
            time: { created },
            error: index === 1 ? { name: "UnknownError" } : undefined,
          })})`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES (${`prt_${messageID}_start`},${MessageID.make(messageID)},${sessionID},${created},${created},
          ${JSON.stringify({
            type: "step-start",
            ...(index === 0 ? { snapshot: "snapshot-before" } : {}),
          })})`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES (${`prt_${messageID}_finish`},${MessageID.make(messageID)},${sessionID},${created},${created},
          ${JSON.stringify({
            type: "step-finish",
            ...(index === 1 ? { snapshot: "snapshot-after" } : {}),
          })})`)
    }
  })

const current = (sessionID: SessionID) =>
  Effect.gen(function* () {
    const all = yield* MessageV2.stream(sessionID)
    return {
      all: all.filter(
        (message) =>
          message.info.id === "msg_bench_target_user" ||
          (message.info.role === "assistant" && message.info.parentID === "msg_bench_target_user"),
      ),
      hydratedMessages: all.length,
      hydratedParts: all.reduce((count, message) => count + message.parts.length, 0),
    } satisfies Candidate
  })

const relation = (sessionID: SessionID) =>
  Effect.gen(function* () {
    const all = yield* MessageV2.turnMessages({
      sessionID,
      messageID: MessageID.make("msg_bench_target_user"),
    })
    return {
      all,
      hydratedMessages: all.length,
      hydratedParts: all.reduce((count, message) => count + message.parts.length, 0),
    } satisfies Candidate
  })

const measure = (
  sessionID: SessionID,
  read: (sessionID: SessionID) => Effect.Effect<Candidate, never, Database.Service>,
  n: number,
) =>
  Effect.gen(function* () {
    const samples: number[] = []
    let size = 0
    for (let index = 0; index < rounds; index++) {
      const start = performance.now()
      const value = yield* read(sessionID)
      samples.push(performance.now() - start)
      size = value.all.length
      if (
        !value.all.some((message) => message.info.id === "msg_bench_target_user") ||
        value.all.filter((message) => message.info.role === "assistant").length !== 2
      ) {
        throw new Error(`candidate ${n} returned the wrong turn shape`)
      }
    }
    const hydrated = yield* read(sessionID)
    return {
      median: median(samples),
      size,
      hydratedMessages: hydrated.hydratedMessages,
      hydratedParts: hydrated.hydratedParts,
    }
  })

for (const count of sizes) {
  const folder = mkdtempSync(join(tmpdir(), `openfork-summary-turn-${count}-`))
  try {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sessionID = SessionID.make(`ses_summary_turn_bench_${count}`)
          yield* seed(sessionID, count)
          const before = yield* measure(sessionID, current, count)
          const after = yield* measure(sessionID, relation, count)
          return { before, after }
        }).pipe(Effect.provide(Database.layerFromPath(join(folder, "bench.db")))),
      ),
    )
    console.log(
      JSON.stringify({
        messages: count,
        fullSessionMessages: {
          medianMs: Number(result.before.median.toFixed(3)),
          hydratedMessages: result.before.hydratedMessages,
          hydratedParts: result.before.hydratedParts,
        },
        exactTurnRelation: {
          medianMs: Number(result.after.median.toFixed(3)),
          hydratedMessages: result.after.hydratedMessages,
          hydratedParts: result.after.hydratedParts,
        },
        speedup: Number((result.before.median / result.after.median).toFixed(1)),
      }),
    )
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}
