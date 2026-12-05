import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Session } from "../../src/session/session"
import { SessionSummary } from "../../src/session/summary"
import { MessageV2 } from "../../src/session/message-v2"
import { Snapshot } from "../../src/snapshot"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Config } from "../../src/config/config"
import { MessageID, SessionID } from "../../src/session/schema"
import { TestConfig } from "../fixture/config"

type SummaryWrite = { readonly sessionID: SessionID; readonly summary: Session.Info["summary"] }
type DiffCall = { readonly from: string; readonly to: string }
type Published = { readonly type: string; readonly data: unknown }

type Calls = {
  fullReads: number
  updates: SessionV1.Info[]
  summaries: SummaryWrite[]
  diffs: DiffCall[]
  published: Published[]
}

const calls = (): Calls => ({
  fullReads: 0,
  updates: [],
  summaries: [],
  diffs: [],
  published: [],
})

const sessionLayer = (calls: Calls) =>
  Layer.succeed(
    Session.Service,
    Session.Service.of({
      setSummary: (input: SummaryWrite) =>
        Effect.sync(() => {
          calls.summaries.push(input)
        }),
      updateMessage: <T extends SessionV1.Info>(message: T) =>
        Effect.sync(() => {
          calls.updates.push(message)
          return message
        }),
      messageInfo: (input: { sessionID: SessionID; messageID: MessageID }) =>
        Effect.sync(() =>
          calls.updates.find((message) => message.id === input.messageID && message.sessionID === input.sessionID),
        ),
      // The regression under test: summarize must never ask for the whole
      // transcript again. Any call is a hard defect, not a metric.
      messages: () => {
        calls.fullReads++
        return Effect.die(new Error("SessionSummary.summarize read the entire Session history"))
      },
    } as unknown as Session.Interface),
  )

const snapshotLayer = (calls: Calls) =>
  Layer.succeed(
    Snapshot.Service,
    Snapshot.Service.of({
      diffFull: (from: string, to: string) =>
        Effect.sync(() => {
          calls.diffs.push({ from, to })
          return [{ file: '"quoted\\040file.txt"', additions: 2, deletions: 1, status: "modified" as const }]
        }),
    } as unknown as Snapshot.Interface),
  )

const eventsLayer = (calls: Calls) =>
  Layer.succeed(
    EventV2Bridge.Service,
    EventV2Bridge.Service.of({
      publish: (definition: { readonly type: string }, data: unknown) =>
        Effect.sync(() => {
          calls.published.push({ type: definition.type, data })
          return { type: definition.type, data } as unknown
        }),
    } as unknown as EventV2Bridge.Interface),
  )

function summaryLayer(folder: string, calls: Calls, snapshot = true) {
  return AppNodeBuilder.build(LayerNode.group([SessionSummary.node, Database.node]), [
    [Session.node, sessionLayer(calls)],
    [Snapshot.node, snapshotLayer(calls)],
    [EventV2Bridge.node, eventsLayer(calls)],
    [Config.node, TestConfig.layer({ get: () => Effect.succeed({ snapshot } as never) })],
    [Database.node, Database.layerFromPath(join(folder, "summary-turn.db"))],
  ])
}

const insertProjectAndSession = (sessionID: SessionID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`INSERT INTO project (id,worktree,name,sandboxes,time_created,time_updated)
      VALUES ('proj_summary_turn','/summary-turn','summary-turn','[]',1000,1000)`).pipe(Effect.orDie)
    yield* db.run(sql`INSERT INTO session (id,project_id,directory,slug,title,version,time_created,time_updated)
      VALUES (${sessionID},'proj_summary_turn','/summary-turn','summary-turn','summary','1',1000,1000)`).pipe(Effect.orDie)
  })

const insertMessage = (
  sessionID: SessionID,
  id: string,
  created: number,
  data: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
      VALUES (${MessageID.ascending(id)},${sessionID},${created},${created},${JSON.stringify(data)})`).pipe(Effect.orDie)
  })

const insertPart = (
  sessionID: SessionID,
  messageID: string,
  id: string,
  created: number,
  data: Record<string, unknown>,
  raw?: string,
) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
      VALUES (${id},${MessageID.ascending(messageID)},${sessionID},${created},${created},${raw ?? JSON.stringify(data)})`).pipe(Effect.orDie)
  })

async function withSummary(
  body: (context: {
    sessionID: SessionID
    summary: SessionSummary.Interface
    calls: Calls
  }) => Effect.Effect<void, never, Database.Service>,
  options?: { readonly snapshot?: boolean },
) {
  const folder = mkdtempSync(join(tmpdir(), "openfork-summary-turn-"))
  const recorded = calls()
  const sessionID = SessionID.make(`ses_summary_turn_${Math.random().toString(36).slice(2)}`)
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* insertProjectAndSession(sessionID)
          const summary = yield* SessionSummary.Service
          yield* body({ sessionID, summary, calls: recorded })
        }).pipe(Effect.provide(summaryLayer(folder, recorded, options?.snapshot))),
      ),
    )
    return recorded
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

const turnIDs = (sessionID: SessionID, messageID: string) =>
  Effect.gen(function* () {
    const messages = yield* MessageV2.turnMessages({ sessionID, messageID: MessageID.ascending(messageID) })
    return messages.map((message) => String(message.info.id))
  })

test("summarize reads only the addressed V1 turn and preserves multiple-assistant snapshots", async () => {
  const result = await withSummary(({ sessionID, summary, calls }) =>
    Effect.gen(function* () {
      yield* insertMessage(sessionID, "msg_unrelated_user", 500, { role: "user", time: { created: 500 } })
      yield* insertMessage(sessionID, "msg_unrelated_assistant", 501, {
        role: "assistant",
        parentID: "msg_unrelated_user",
        time: { created: 501 },
      })
      yield* insertPart(sessionID, "msg_unrelated_assistant", "prt_unrelated_start", 501, {
        type: "step-start",
        snapshot: "unrelated-start",
      })
      yield* insertPart(sessionID, "msg_unrelated_assistant", "prt_unrelated_finish", 501, {
        type: "step-finish",
        snapshot: "unrelated-finish",
      })
      yield* insertMessage(sessionID, "msg_orphan", 600, {
        role: "assistant",
        parentID: "msg_missing_parent",
        time: { created: 600 },
      })
      yield* insertPart(sessionID, "msg_orphan", "prt_orphan_start", 600, {
        type: "step-start",
        snapshot: "orphan-start",
      })
      yield* insertPart(sessionID, "msg_orphan", "prt_orphan_finish", 600, {
        type: "step-finish",
        snapshot: "orphan-finish",
      })

      // Host-owned synthetic turns lower to provider role "user"; structural
      // V1 parent ownership, not human attribution, is the summary question.
      yield* insertMessage(sessionID, "msg_target", 1000, {
        role: "user",
        time: { created: 1000 },
        provenance: { owner: "host", source: "task.summary", lifetime: "current" },
      })
      yield* insertMessage(sessionID, "msg_assistant_1", 1001, {
        role: "assistant",
        parentID: "msg_target",
        time: { created: 1001 },
      })
      yield* insertPart(sessionID, "msg_assistant_1", "prt_a1_start", 1001, {
        type: "step-start",
        snapshot: "start-1",
      })
      yield* insertPart(sessionID, "msg_assistant_1", "prt_a1_finish", 1001, {
        type: "step-finish",
        snapshot: "finish-1",
      })
      // A malformed user-role row that happens to carry parentID must not be
      // admitted by the structural relation.
      yield* insertMessage(sessionID, "msg_user_child", 1001, {
        role: "user",
        parentID: "msg_target",
        time: { created: 1001 },
      })
      yield* insertPart(sessionID, "msg_user_child", "prt_user_child_start", 1001, {
        type: "step-start",
        snapshot: "user-child-start",
      })
      yield* insertMessage(sessionID, "msg_assistant_2", 1002, {
        role: "assistant",
        parentID: "msg_target",
        time: { created: 1002, completed: 1003 },
        error: { name: "UnknownError", data: { message: "settled with error" } },
      })
      yield* insertPart(sessionID, "msg_assistant_2", "prt_a2_start", 1002, {
        type: "step-start",
        snapshot: "start-2",
      })
      yield* insertPart(sessionID, "msg_assistant_2", "prt_a2_finish", 1002, {
        type: "step-finish",
        snapshot: "finish-2",
      })

      expect(yield* turnIDs(sessionID, "msg_target")).toEqual([
        "msg_target",
        "msg_assistant_1",
        "msg_assistant_2",
      ])

      yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_target") })

      expect(calls.fullReads).toBe(0)
      expect(calls.diffs).toEqual([{ from: "start-1", to: "finish-2" }])
      expect(calls.summaries).toHaveLength(1)
      expect(calls.summaries[0]?.summary).toEqual({ additions: 0, deletions: 0, files: 0 })
      expect(calls.updates).toHaveLength(1)
      expect((calls.updates[0] as SessionV1.User).summary?.diffs).toEqual([
        { file: '"quoted\\040file.txt"', additions: 2, deletions: 1, status: "modified" },
      ])

      // Snapshot-diff readback keeps the exact V1 message-info owner and its
      // git-path unquoting.
      expect(yield* summary.diff({ sessionID, messageID: MessageID.ascending("msg_target") })).toEqual([
        { file: "quoted file.txt", additions: 2, deletions: 1, status: "modified" },
      ])
      expect(calls.published.map((event) => event.type)).toContain("session.diff")
    }),
  )
  expect(result.fullReads).toBe(0)
  expect(result.updates).toHaveLength(1)
})

test("assistant-target and missing-target summaries write nothing", async () => {
  const result = await withSummary(({ sessionID, summary, calls }) =>
    Effect.gen(function* () {
      yield* insertMessage(sessionID, "msg_target", 1000, { role: "user", time: { created: 1000 } })
      yield* insertMessage(sessionID, "msg_assistant", 1001, {
        role: "assistant",
        parentID: "msg_target",
        time: { created: 1001 },
      })
      yield* insertPart(sessionID, "msg_assistant", "prt_a_start", 1001, {
        type: "step-start",
        snapshot: "start",
      })
      yield* insertPart(sessionID, "msg_assistant", "prt_a_finish", 1001, {
        type: "step-finish",
        snapshot: "finish",
      })

      yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_assistant") })
      yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_missing_target") })

      expect(calls.fullReads).toBe(0)
      expect(calls.updates).toHaveLength(0)
      expect(calls.diffs).toHaveLength(0)
    }),
  )
  expect(result.updates).toHaveLength(0)
})

test("revert removal settles an existing target with an empty diff", async () => {
  const result = await withSummary(({ sessionID, summary, calls }) =>
    Effect.gen(function* () {
      yield* insertMessage(sessionID, "msg_target", 1000, { role: "user", time: { created: 1000 } })
      yield* insertMessage(sessionID, "msg_assistant", 1001, {
        role: "assistant",
        parentID: "msg_target",
        time: { created: 1001 },
      })
      yield* insertPart(sessionID, "msg_assistant", "prt_a_start", 1001, {
        type: "step-start",
        snapshot: "start",
      })
      yield* insertPart(sessionID, "msg_assistant", "prt_a_finish", 1001, {
        type: "step-finish",
        snapshot: "finish",
      })

      yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_target") })
      expect(calls.diffs).toHaveLength(1)

      const { db } = yield* Database.Service
      yield* db.run(sql`DELETE FROM message WHERE id = ${MessageID.ascending("msg_assistant")}`).pipe(Effect.orDie)

      yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_target") })
      expect(calls.fullReads).toBe(0)
      expect(calls.diffs).toHaveLength(1)
      expect(calls.updates).toHaveLength(2)
      expect((calls.updates[1] as SessionV1.User).summary?.diffs).toEqual([])
    }),
  )
  expect(result.updates).toHaveLength(2)
})

test("snapshot disabled keeps the early settlement and performs no turn read", async () => {
  const result = await withSummary(
    ({ sessionID, summary, calls }) =>
      Effect.gen(function* () {
        yield* insertMessage(sessionID, "msg_target", 1000, { role: "user", time: { created: 1000 } })
        yield* insertMessage(sessionID, "msg_assistant", 1001, {
          role: "assistant",
          parentID: "msg_target",
          time: { created: 1001 },
        })
        yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_target") })

        expect(calls.fullReads).toBe(0)
        expect(calls.diffs).toHaveLength(0)
        expect(calls.updates).toHaveLength(0)
        expect(calls.summaries).toHaveLength(1)
        expect(calls.published.map((event) => event.type)).toContain("session.diff")
      }),
    { snapshot: false },
  )
  expect(result.summaries).toHaveLength(1)
})

test("same-millisecond assistants use the id tie-breaker and the exact snapshot envelope", async () => {
  const result = await withSummary(({ sessionID, summary, calls }) =>
    Effect.gen(function* () {
      yield* insertMessage(sessionID, "msg_target", 5000, { role: "user", time: { created: 5000 } })
      // Insert rowid order opposite to V1 canonical order. Both ids share the
      // same timestamp, so only the id ASC tie-break yields the right envelope.
      yield* insertMessage(sessionID, "msg_zzz", 6000, {
        role: "assistant",
        parentID: "msg_target",
        time: { created: 6000 },
      })
      yield* insertPart(sessionID, "msg_zzz", "prt_zzz_start", 6000, {
        type: "step-start",
        snapshot: "zzz-start",
      })
      yield* insertPart(sessionID, "msg_zzz", "prt_zzz_finish", 6000, {
        type: "step-finish",
        snapshot: "zzz-finish",
      })
      yield* insertMessage(sessionID, "msg_aaa", 6000, {
        role: "assistant",
        parentID: "msg_target",
        time: { created: 6000 },
      })
      yield* insertPart(sessionID, "msg_aaa", "prt_aaa_start", 6000, {
        type: "step-start",
        snapshot: "aaa-start",
      })
      yield* insertPart(sessionID, "msg_aaa", "prt_aaa_finish", 6000, {
        type: "step-finish",
        snapshot: "aaa-finish",
      })

      expect(yield* turnIDs(sessionID, "msg_target")).toEqual(["msg_target", "msg_aaa", "msg_zzz"])
      yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_target") })
      expect(calls.diffs).toEqual([{ from: "aaa-start", to: "zzz-finish" }])
    }),
  )
  expect(result.diffs).toEqual([{ from: "aaa-start", to: "zzz-finish" }])
})

test("turn relation is byte-equivalent to the filtered full-history projection across the hydration batch boundary", async () => {
  const result = await withSummary(({ sessionID, summary, calls }) =>
    Effect.gen(function* () {
      yield* insertMessage(sessionID, "msg_unrelated", 500, { role: "user", time: { created: 500 } })
      yield* insertMessage(sessionID, "msg_unrelated_assistant", 501, {
        role: "assistant",
        parentID: "msg_unrelated",
        time: { created: 501 },
      })
      yield* insertPart(sessionID, "msg_unrelated_assistant", "prt_unrelated", 501, {
        type: "step-start",
        snapshot: "unrelated-start",
      })
      yield* insertMessage(sessionID, "msg_target", 1000, { role: "user", time: { created: 1000 } })
      // More selected rows than PART_HYDRATION_MESSAGE_BATCH (12): proves the
      // adaptive hydration chunks preserve every canonical Part once.
      for (let index = 0; index < 13; index++) {
        const id = `msg_assistant_${String(index).padStart(2, "0")}`
        const created = 1001 + index
        yield* insertMessage(sessionID, id, created, {
          role: "assistant",
          parentID: "msg_target",
          time: { created },
        })
        yield* insertPart(sessionID, id, `prt_${index}_start`, created, {
          type: "step-start",
          snapshot: `start-${index}`,
        })
        yield* insertPart(sessionID, id, `prt_${index}_finish`, created, {
          type: "step-finish",
          snapshot: `finish-${index}`,
        })
      }

      // This is test-only differential evidence; production summarize never
      // reads the full history.
      // MessageV2.stream is newest-first; Session.messages reverses it to
      // chronological order before summarize's filter. Use that same order.
      const full = (yield* MessageV2.stream(sessionID)).reverse()
      const expected = full.filter(
        (message) => message.info.id === "msg_target" || message.info.role === "assistant" && message.info.parentID === "msg_target",
      )
      const actual = yield* MessageV2.turnMessages({
        sessionID,
        messageID: MessageID.ascending("msg_target"),
      })
      expect(actual).toEqual(expected)

      yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_target") })
      expect(calls.fullReads).toBe(0)
      expect(calls.diffs).toEqual([{ from: "start-0", to: "finish-12" }])
    }),
  )
  expect(result.diffs).toHaveLength(1)
})

test("unrelated malformed Part and Message rows are never hydrated", async () => {
  const result = await withSummary(({ sessionID, summary, calls }) =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      // 5,000 unrelated rows whose Part content is not JSON at all. A full
      // history hydration would fail before reaching the target turn.
      yield* db.run(sql`WITH RECURSIVE nums(n) AS (
          SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n < 4999
        )
        INSERT INTO message (id,session_id,time_created,time_updated,data)
        SELECT printf('msg_bulk_%06d',n), ${sessionID}, 2000+n, 2000+n,
          json_object('role','assistant','parentID',printf('msg_bulk_user_%06d',n/2),'time',json_object('created',2000+n))
        FROM nums`).pipe(Effect.orDie)
      yield* db.run(sql`WITH RECURSIVE nums(n) AS (
          SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n < 4999
        )
        INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        SELECT printf('prt_bulk_%06d',n), printf('msg_bulk_%06d',n), ${sessionID}, 2000+n, 2000+n,
          'not-json-at-all'
        FROM nums`).pipe(Effect.orDie)
      // A malformed Message.data row must not abort the relation query either.
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES ('msg_broken_data',${sessionID},1900,1900,'not-json-at-all')`).pipe(Effect.orDie)

      yield* insertMessage(sessionID, "msg_target", 10_000, { role: "user", time: { created: 10_000 } })
      yield* insertMessage(sessionID, "msg_assistant", 10_001, {
        role: "assistant",
        parentID: "msg_target",
        time: { created: 10_001 },
      })
      yield* insertPart(sessionID, "msg_assistant", "prt_good_start", 10_001, {
        type: "step-start",
        snapshot: "good-start",
      })
      yield* insertPart(sessionID, "msg_assistant", "prt_good_finish", 10_001, {
        type: "step-finish",
        snapshot: "good-finish",
      })

      expect(yield* turnIDs(sessionID, "msg_target")).toEqual(["msg_target", "msg_assistant"])
      yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_target") })
      expect(calls.fullReads).toBe(0)
      expect(calls.diffs).toEqual([{ from: "good-start", to: "good-finish" }])
    }),
  )
  expect(result.diffs).toHaveLength(1)
})

test("compaction markers do not narrow the raw V1 turn relation", async () => {
  const result = await withSummary(({ sessionID, summary, calls }) =>
    Effect.gen(function* () {
      yield* insertMessage(sessionID, "msg_compaction_user", 900, {
        role: "user",
        time: { created: 900 },
      })
      yield* insertPart(sessionID, "msg_compaction_user", "prt_compaction", 900, {
        type: "compaction",
        tail_start_id: "msg_target",
      })
      yield* insertMessage(sessionID, "msg_target", 1000, { role: "user", time: { created: 1000 } })
      yield* insertMessage(sessionID, "msg_assistant", 1001, {
        role: "assistant",
        parentID: "msg_target",
        time: { created: 1001 },
      })
      yield* insertPart(sessionID, "msg_assistant", "prt_a_start", 1001, {
        type: "step-start",
        snapshot: "start",
      })
      yield* insertPart(sessionID, "msg_assistant", "prt_a_finish", 1001, {
        type: "step-finish",
        snapshot: "finish",
      })

      // summarize intentionally reads raw V1 rows; the summary/status filter is
      // the caller's responsibility and must not silently become compaction-
      // filtered effective history.
      yield* summary.summarize({ sessionID, messageID: MessageID.ascending("msg_target") })
      expect(calls.diffs).toEqual([{ from: "start", to: "finish" }])
    }),
  )
  expect(result.diffs).toHaveLength(1)
})

test("snapshot envelope preserves canonical turn boundaries without returning full Part payloads", async () => {
  const result = await withSummary(({ sessionID, summary, calls }) => Effect.gen(function* () {
    const database = yield* Database.Service
    const { db } = database
    yield* insertMessage(sessionID, "msg_target", 1000, { role: "user", time: { created: 1000 } })
    yield* insertMessage(sessionID, "msg_b", 1001, { role: "assistant", parentID: "msg_target", time: { created: 1001 } })
    yield* insertMessage(sessionID, "msg_a", 1001, { role: "assistant", parentID: "msg_target", time: { created: 1001 } })
    yield* insertPart(sessionID, "msg_a", "prt_a_01", 1001, { type: "step-start", snapshot: "" })
    yield* insertPart(sessionID, "msg_a", "prt_a_02", 1001, { type: "step-start", snapshot: "first" })
    yield* insertPart(sessionID, "msg_a", "prt_a_03", 1001, { type: "step-finish", snapshot: "intermediate" })
    yield* insertPart(sessionID, "msg_b", "prt_b_01", 1001, { type: "step-start", snapshot: "later" })
    yield* insertPart(sessionID, "msg_b", "prt_b_02", 1001, { type: "step-finish", snapshot: "last" })
    yield* insertPart(sessionID, "msg_b", "prt_b_03", 1001, { type: "step-finish" })
    // A producer-certified non-marker and a legacy non-marker can carry very
    // large payloads; neither belongs to the snapshot envelope.
    for (const id of ["prt_current_tool", "prt_legacy_tool"]) {
      yield* insertPart(sessionID, "msg_a", id, 1001, { type: "tool", tool: "read", state: { status: "completed", output: "x".repeat(2 * 1024 * 1024) }, snapshot: "not-a-marker" })
    }
    yield* db.run(sql`UPDATE part SET context_projection_version=1, context_kind='tool' WHERE id='prt_current_tool'`).pipe(Effect.orDie)
    // Unknown versions cannot be interpreted using present-day kind facts.
    yield* db.run(sql`UPDATE part SET context_projection_version=99, context_kind='tool' WHERE id='prt_a_02'`).pipe(Effect.orDie)
    // Opaque-marked cells must go through the normal Part decoder rather
    // than trusting their kind. Inline fixture exercises conservative
    // inclusion independently of OPCL configuration.
    yield* db.run(sql`UPDATE part SET context_projection_version=1, context_kind='tool', context_opaque=1 WHERE id='prt_b_02'`).pipe(Effect.orDie)
    const input = { sessionID, messageID: MessageID.ascending("msg_target") }
    const canonical = yield* MessageV2.turnMessages(input)
    expect(canonical.flatMap((message) => message.parts).length).toBe(8)
    const envelope = yield* MessageV2.turnSnapshotEnvelope(input).pipe(Effect.orDie)
    const target = canonical[0]?.info
    if (!target || target.role !== "user") throw new Error("expected canonical user target")
    expect(envelope).toEqual({ target, from: "first", to: "last" })
    expect(JSON.stringify(envelope).length).toBeLessThan(1000)
    const withScanDb = database.withScanDb
    expect(withScanDb).toBeDefined()
    const workloads: Array<string | undefined> = []
    database.withScanDb = (read, options) => {
      workloads.push(options?.workload)
      return withScanDb!(read, options)
    }
    try {
      yield* summary.summarize(input)
      expect(workloads).toEqual(["analytics"])
    } finally { database.withScanDb = withScanDb }
    expect(calls.diffs).toEqual([{ from: "first", to: "last" }])
    expect(calls.fullReads).toBe(0)
  }))
  expect(result.updates).toHaveLength(1)
})
