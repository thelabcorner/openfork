/**
 * Disposable matched microbenchmark for SubagentDelegation.childTail.
 *
 * Before: `Session.messages({ sessionID })` hydrates the complete child
 * transcript plus every Part, then scans backward for the newest non-empty Text
 * part. After: `childTailText` uses the canonical newest-first
 * `Session.findMessage` owner with the same lastTextPart predicate, so a match
 * near the head reads only the pages up to that message.
 *
 * Scenarios share the same fixture for both readers so the comparison is
 * matched:
 *   - textNearHead: newest message owns text (bounded win).
 *   - textAtOldestEnd: only the oldest message owns text (full scan, returned).
 *   - noText: no message owns text (full scan, undefined - worst case).
 *
 * The DB is a disposable file under the repository-local, Git-ignored
 * node_modules/.cache/openfork-performance scratch root. It never touches the
 * installed app, a live DB, or production Sessions.
 *
 * Run:
 *   bun test/session/bench-child-tail.ts [smallSize] [largeSize] [rounds]
 */
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Effect, Option } from "effect"
import { sql } from "drizzle-orm"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Session as SessionNs } from "../../src/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionID } from "../../src/session/schema"
import { childTailText, hasChildTailText } from "../../src/session/subagent-delegation"

const sizes = [Number(process.argv[2] ?? 5_000), Number(process.argv[3] ?? 20_000)]
const rounds = Number(process.argv[4] ?? 5)
const PAGE_SIZE = 50
const PART_BYTES = 2_048
const SCRATCH = join(import.meta.dir, "../../../../node_modules/.cache/openfork-performance/child-tail")

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

function legacyChildTail(history: SessionV1.WithParts[]): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const parts = history[i]!.parts
    for (let p = parts.length - 1; p >= 0; p--) {
      const part = parts[p]!
      if (part.type === "text" && part.text.trim() !== "") {
        const clean = part.text.trim()
        return clean.length <= 600 ? clean : `${clean.slice(0, 600)}… [truncated]`
      }
    }
  }
  return undefined
}

type Scenario = "textNearHead" | "textAtOldestEnd" | "noText"

const seed = (sessionID: SessionID, tag: string, count: number, scenario: Scenario) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`INSERT OR IGNORE INTO project (id,worktree,name,sandboxes,time_created,time_updated)
      VALUES ('proj_child_tail_bench','/child-tail','child-tail','[]',1000,1000)`)
    yield* db.run(sql`INSERT INTO session (id,project_id,directory,slug,title,version,time_created,time_updated)
      VALUES (${sessionID},'proj_child_tail_bench','/child-tail','child-tail','bench','1',1000,1000)`)

    const textCreated = scenario === "textNearHead" ? count - 1 : scenario === "textAtOldestEnd" ? 0 : undefined
    const toolStart = scenario === "textAtOldestEnd" ? 1 : 0
    const toolEnd = scenario === "textNearHead" ? count - 2 : count - 1

    // One tool Part per non-text message models real hydrated history bytes;
    // the readers must transfer/decode it for every message they scan.
    if (toolEnd >= toolStart) {
      yield* db.run(sql`WITH RECURSIVE nums(n) AS (
          SELECT ${toolStart} UNION ALL SELECT n+1 FROM nums WHERE n < ${toolEnd}
        )
        INSERT INTO message (id,session_id,time_created,time_updated,data)
        SELECT printf('msg_ct_%s_%06d',${tag},n), ${sessionID}, 1000+n, 1000+n,
          json_object('role','assistant','time',json_object('created',1000+n))
        FROM nums`)
      yield* db.run(sql`WITH RECURSIVE nums(n) AS (
          SELECT ${toolStart} UNION ALL SELECT n+1 FROM nums WHERE n < ${toolEnd}
        )
        INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        SELECT printf('prt_ct_%s_%06d',${tag},n), printf('msg_ct_%s_%06d',${tag},n), ${sessionID}, 1000+n, 1000+n,
          json_object('type','tool','tool','bash','callID',printf('call_ct_%s_%06d',${tag},n),
            'state',json_object('status','completed','input',json_object('command','true'),
            'output',printf('%*s',${PART_BYTES},''),'time',json_object('start',1000+n,'end',1000+n)))
        FROM nums`)
    }

    if (textCreated !== undefined) {
      const created = 1_000 + textCreated
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES (${`msg_ct_${tag}_text`},${sessionID},${created},${created},
          ${JSON.stringify({ role: "assistant", time: { created } })})`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES (${`prt_ct_${tag}_text`},${`msg_ct_${tag}_text`},${sessionID},${created},${created},
          ${JSON.stringify({ type: "text", text: `final tail ${tag}` })})`)
    }
  })

const measure = (sessionID: SessionID, scenario: Scenario, expectedText: string | undefined) =>
  Effect.gen(function* () {
    const session = yield* SessionNs.Service
    const beforeSamples: number[] = []
    const afterSamples: number[] = []
    let hydratedMessages = 0
    let hydratedParts = 0
    let expected: string | undefined

    for (let round = 0; round < rounds; round++) {
      const beforeStart = performance.now()
      const history = yield* session.messages({ sessionID })
      beforeSamples.push(performance.now() - beforeStart)
      hydratedMessages = history.length
      hydratedParts = history.reduce((total, message) => total + message.parts.length, 0)
      expected = legacyChildTail(history)
      if (expected !== expectedText) {
        throw new Error(`legacy oracle returned an unexpected tail for ${scenario}: ${expected}`)
      }

      const afterStart = performance.now()
      const tail = yield* childTailText(session, sessionID)
      afterSamples.push(performance.now() - afterStart)
      if (tail !== expected) throw new Error(`childTailText diverged: ${tail} !== ${expected}`)
    }

    // Same canonical owner and production predicate, counting the messages the
    // predicate actually visits. The bounded read is one page for a head match.
    let scannedMessages = 0
    const counted = yield* session.findMessage(sessionID, (message) => {
      scannedMessages++
      return hasChildTailText(message)
    })
    if (Option.isSome(counted) !== (expectedText !== undefined)) {
      throw new Error(`counting scan disagreed with the legacy oracle for ${scenario}`)
    }
    if (scenario === "noText" && scannedMessages !== hydratedMessages) {
      throw new Error(`no-match scan visited ${scannedMessages} of ${hydratedMessages} messages`)
    }
    if (scenario === "textNearHead" && scannedMessages > PAGE_SIZE) {
      throw new Error(`head match scanned ${scannedMessages} messages; expected at most one page`)
    }

    return {
      scenario,
      messages: hydratedMessages,
      before: {
        medianMs: Number(median(beforeSamples).toFixed(2)),
        hydratedMessages,
        hydratedParts,
        returned: expected ?? null,
      },
      after: {
        medianMs: Number(median(afterSamples).toFixed(2)),
        scannedMessages,
        pageSize: PAGE_SIZE,
        returned: expected ?? null,
      },
      speedup: Number((median(beforeSamples) / median(afterSamples)).toFixed(1)),
    }
  })

const results: unknown[] = []
mkdirSync(SCRATCH, { recursive: true })
try {
  for (const count of sizes) {
    const folder = join(SCRATCH, `run-${count}`)
    mkdirSync(folder, { recursive: true })
    try {
      const layer = LayerNode.compile(LayerNode.group([SessionNs.node, MessageV2.node, SessionProjector.node]), [
        [Database.node, Database.layerFromPath(join(folder, "bench.db"))],
      ])
      const rows = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const output: unknown[] = []
            for (const scenario of ["textNearHead", "textAtOldestEnd", "noText"] as const) {
              const tag = `${scenario}_${count}`
              const sessionID = SessionID.make(`ses_child_tail_${tag}`)
              const expectedText = scenario === "noText" ? undefined : `final tail ${tag}`
              yield* seed(sessionID, tag, count, scenario)
              output.push(yield* measure(sessionID, scenario, expectedText))
            }
            return output
          }).pipe(Effect.provide(layer)),
        ),
      )
      results.push({ messages: count, rounds, partBytes: PART_BYTES, scenarios: rows })
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }
} finally {
  rmSync(SCRATCH, { recursive: true, force: true })
}

console.log(
  JSON.stringify(
    {
      benchmark: "child-tail-disposable-v1",
      caveat:
        "No installed Electron p95. textAtOldestEnd/noText are exhaustive worst cases (no newest valid tail); only textNearHead is bounded. Timings are single-process, disposable file-backed fixtures.",
      results,
    },
    null,
    2,
  ),
)
