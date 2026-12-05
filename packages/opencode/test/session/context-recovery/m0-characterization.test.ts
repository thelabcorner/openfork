/**
 * M0 characterization for Session context/recovery (ExecPlan AC-01..AC-14).
 * RED target-behavior tests: these genuinely fail on the old implementation.
 * Red invocation output is recorded in docs/plans/session-context-recovery/
 * 2026-11-17-m0-baseline.md; tests are left as test.todo at the M0 checkpoint
 * and flipped to real tests as M1-M4 land. Never disguised as passing.
 *
 * Scope note (recorded deviation): tool-execution-level reds for AC-01
 * (ctx.sessionID self resolution) and AC-05 field-level output land with their
 * M3/M6 increments against the full Tool instance harness; M0 captures schema,
 * domain-contract (recall/read) and OXP supervision reds.
 */
import { beforeEach, describe, expect, test } from "bun:test"
import { inArray } from "drizzle-orm"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { randomUUID } from "crypto"
import { Effect, Layer, Result, Schema } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Global } from "@opencode-ai/core/global"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionInspection } from "@opencode-ai/core/session/inspection"
import { SessionRecall } from "@opencode-ai/core/session/recall"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { OxpConfig } from "@/oxp/config"
import { OxpRoot } from "@/oxp/root"
import { OxpSession } from "@/oxp/session"
import { OxpSessionControl } from "@/oxp/session-control"
import { Parameters as SessionParameters } from "@/tool/session"
import { testEffect } from "../../lib/effect"

const CONSTRAINT = "M0-CONSTRAINT-SENTINEL: never modify the authorization rules."
const TOOL_OUTPUT = "M0-TOOL-OUTPUT-SENTINEL original body " + "x".repeat(4096)

describe("M0 native tool schema contract (red until M3)", () => {
  test("session tool accepts context/recall/read actions and keeps them read-only", () => {
    for (const action of ["context", "recall", "read"] as const) {
      const decoded = Schema.decodeUnknownResult(SessionParameters)({ action })
      expect(Result.isSuccess(decoded)).toBe(true)
    }
    for (const action of ["create", "send", "fork", "restore"] as const) {
      expect(Result.isFailure(Schema.decodeUnknownResult(SessionParameters)({ action }))).toBe(true)
    }
  })

  test("recall accepts mode/query/limit/cursor and read accepts exact IDs with bounded maxBytes", () => {
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(SessionParameters)({
          action: "recall",
          mode: "precompaction",
          query: "authorization",
          limit: 8,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(SessionParameters)({
          action: "read",
          messageId: "msg_x",
          partId: "prt_x",
          maxBytes: 8192,
        }),
      ),
    ).toBe(true)
    // context must work with omitted sessionId (self resolution, AC-01)
    expect(Result.isSuccess(Schema.decodeUnknownResult(SessionParameters)({ action: "context" }))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Domain AC-02/AC-03 golden flow (red until M2/M3): two admitted compactions,
// then scoped recall recovers the original early constraint with source
// fidelity, and bounded read returns original bytes with explicit labels.
// ---------------------------------------------------------------------------

const selfID = SessionSchema.ID.make("ses_m0_characterization")
const domainLayer = AppNodeBuilder.build(LayerNode.group([SessionInspection.node, Database.node]), [
  [Database.node, Database.layerFromPath(":memory:")],
])
const runDomain = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect.pipe(Effect.provide(domainLayer)) as Effect.Effect<A, E, never>)

const seedGolden = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: selfID,
      project_id: Project.ID.global,
      slug: "m0-characterization",
      directory: "/project",
      title: "m0 characterization",
      version: "test",
    })
    .run()
    .pipe(Effect.orDie)

  const rows: Array<{ m: string; p: string; t: number; text: string }> = [
    { m: "msg_m0_cu0", p: "prt_m0_cu0", t: 10, text: CONSTRAINT },
    { m: "msg_m0_ca0", p: "prt_m0_ca0", t: 11, text: TOOL_OUTPUT },
    { m: "msg_m0_cc1", p: "prt_m0_cc1", t: 12, text: "" },
    { m: "msg_m0_cs1", p: "prt_m0_cs1", t: 13, text: "M0 summary one" },
    { m: "msg_m0_cc2", p: "prt_m0_cc2", t: 14, text: "" },
    { m: "msg_m0_cs2", p: "prt_m0_cs2", t: 15, text: "M0 summary two" },
    { m: "msg_m0_cu2", p: "prt_m0_cu2", t: 16, text: "M0-TAIL: latest tail turn" },
  ]
  for (const row of rows) {
    yield* db
      .insert(MessageTable)
      .values({
        id: row.m as never,
        session_id: selfID as never,
        time_created: row.t,
        data: {
          role: row.m.includes("cs") ? "assistant" : "user",
          time: { created: row.t },
          ...(row.m.includes("cs") ? { summary: true, finish: "end_turn", parentID: row.m.replace("cs", "cc") } : {}),
        } as never,
      })
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(PartTable)
      .values({
        id: row.p as never,
        message_id: row.m as never,
        session_id: selfID as never,
        time_created: row.t,
        data: row.m.includes("cc")
          ? ({ type: "compaction", pending: false, checkpoint_message_id: row.m.replace("cc", "cs") } as never)
          : ({ type: row.m.includes("cs") ? "text" : row.m.includes("ca") ? "tool" : "text", text: row.text, ...(row.m.includes("ca") ? { tool: "bash", callID: "c1", state: { status: "completed", input: { command: "probe" }, output: row.text, title: "probe", metadata: {}, time: { start: 1, end: 2 } } } : {}), time: { start: row.t } } as never),
        search_text: row.m.includes("ca") ? "tool:bash" : row.text,
      })
      .run()
      .pipe(Effect.orDie)
  }
})

describe("M0 AC-02/AC-03 domain recovery contract (red until M2/M3)", () => {
  test("Core chronology anchors permit byte-capped pages without skipping or duplicating evidence", async () => {
    await runDomain(Effect.gen(function* () {
      yield* seedGolden
      const { db } = yield* Database.Service
      const all = yield* SessionRecall.recall(db, { sessionID: selfID, mode: "recent", limit: 50 })
      const first = yield* SessionRecall.recall(db, { sessionID: selfID, mode: "recent", limit: 4 })
      expect(first.hits.length).toBe(4)
      expect(first.continuationCursors?.length).toBe(4)
      expect(first.nextCursor).toBe(first.continuationCursors?.[3])
      // Emulate the output projector delivering only the first two of four
      // materialized records. Core must resume from that exact delivered row.
      const resumed = yield* SessionRecall.recall(db, {
        sessionID: selfID, mode: "recent", limit: 50,
        cursor: first.continuationCursors![1],
      })
      expect([...first.hits.slice(0, 2), ...resumed.hits].map((hit) => [hit.messageID, hit.partID]))
        .toEqual(all.hits.map((hit) => [hit.messageID, hit.partID]))
      const invalid = yield* Effect.exit(SessionRecall.recall(db, {
        sessionID: selfID, mode: "precompaction", limit: 50,
        cursor: first.continuationCursors![1],
      }))
      expect(invalid._tag).toBe("Failure")
    }))
  })

  test("precompaction recall finds the original early constraint by scoped query with checkpoint relation and fidelity", async () => {
    await runDomain(
      Effect.gen(function* () {
        yield* seedGolden
        const { db } = yield* Database.Service
        const result = yield* (SessionRecall.recall as any)(db, {
          sessionID: selfID,
          mode: "precompaction",
          query: "authorization",
          limit: 8,
        })
        const hits = (result.hits ?? []) as any[]
        expect(hits.length).toBeGreaterThan(0)
        const hit = hits.find((item) => item.messageID === "msg_m0_cu0")
        expect(hit).toBeDefined()
        expect(hit.sessionID).toBe(selfID)
        expect(typeof hit.snippet).toBe("string")
        expect(["bounded-index-projection", "excerpt"]).toContain(hit.fidelity)
        expect(hit.checkpointRelation).toBe("before")
        expect(hit.indexed).toBe(true)
      }),
    )
  })

  test("bounded read returns original persisted bytes with fidelity labels, cursor and truncation indicators", async () => {
    await runDomain(
      Effect.gen(function* () {
        yield* seedGolden
        const inspection = yield* SessionInspection.Service
        const result = yield* (inspection as any).read({
          sessionID: selfID,
          messageID: "msg_m0_ca0",
          partID: "prt_m0_ca0",
          maxBytes: 8192,
        })
        expect(result.ref.sessionID).toBe(selfID)
        expect(result.ref.messageID).toBe("msg_m0_ca0")
        expect(result.fidelity).toBe("original")
        expect(result.text).toContain("M0-TOOL-OUTPUT-SENTINEL")
        expect(result.bytesReturned).toBeLessThanOrEqual(8192)
        expect(typeof result.hasMore).toBe("boolean")
        expect(typeof result.truncated).toBe("boolean")
      }),
    )
  })

  test("read of missing raw content reports unavailable with a reason instead of inventing text", async () => {
    await runDomain(
      Effect.gen(function* () {
        yield* seedGolden
        const inspection = yield* SessionInspection.Service
        const result = yield* (inspection as any).read({
          sessionID: selfID,
          messageID: "msg_m0_does_not_exist",
          maxBytes: 8192,
        })
        expect(result.fidelity).toBe("unavailable")
        expect(typeof result.reasonIfUnavailable).toBe("string")
        expect(result.text).toBeUndefined()
      }),
    )
  })
})

// ---------------------------------------------------------------------------
// OXP supervision contract (red until M4): explicit sessionID only, no self
// alias, and the supervision matrix for the new read actions.
// ---------------------------------------------------------------------------

const suite = path.join(os.tmpdir(), `openfork-m0-oxp-${randomUUID()}`)
const configDir = path.join(suite, ".config")
const stateDir = path.join(suite, ".state")

const controlLayer = Layer.succeed(
  OxpSessionControl.Service,
  OxpSessionControl.Service.of({
    pause: () => Effect.void,
    resume: () => Effect.void,
    abort: () => Effect.void,
    archive: () => Effect.void,
    unarchive: () => Effect.void,
    delete: () => Effect.void,
    setSelection: () => Effect.void,
    steer: () => Effect.succeed({ admittedMessageID: "msg_m0", paused: false }),
    send: () => Effect.succeed({ admittedMessageID: "msg_m0", paused: false }),
    turn: () => Effect.succeed({ admittedMessageID: "msg_m0", paused: false, resultMessageID: "msg_m0_r" }),
    backgroundSubagents: () => Effect.succeed({ promoted: 0 }),
    todoGet: () => Effect.succeed([]),
    todoSet: (_target: never, todos: never) => Effect.succeed(todos),
    checkpoint: () => Effect.succeed({ title: "c", output: "<checkpoints count=\"0\" />", metadata: {} }),
    goal: () => Effect.succeed({ action: "status" } as never),
  } as unknown as OxpSessionControl.Interface),
)

const oxpLayer = AppNodeBuilder.build(
  LayerNode.group([OxpSession.node, OxpRoot.node, OxpConfig.node, Database.node]),
  [
    [Global.node, Global.layerWith({ config: configDir, state: stateDir })],
    [OxpSessionControl.node, controlLayer],
  ],
)
const it = testEffect(oxpLayer)

beforeEach(async () => {
  await fs.rm(suite, { recursive: true, force: true })
  await fs.mkdir(configDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })
  await fs.mkdir(path.join(suite, "approved"), { recursive: true })
  await fs.mkdir(path.join(suite, "outside"), { recursive: true })
})

const approvedID = SessionSchema.ID.make("ses_m0_oxp_approved")
const outsideID = SessionSchema.ID.make("ses_m0_oxp_outside")

const seedOxp = Effect.gen(function* () {
  const { db } = yield* Database.Service
  // Fixture identity is stable across runs; clear it first so the current
  // suite temp paths replace any prior run's rows (cascade clears messages).
  yield* db
    .delete(SessionTable)
    .where(inArray(SessionTable.id, [approvedID, outsideID]))
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make(path.join(suite, "approved")), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values([
      {
        id: approvedID,
        project_id: Project.ID.global,
        slug: "m0-approved",
        directory: path.join(suite, "approved"),
        title: "M0 approved",
        version: "test",
      },
      {
        id: outsideID,
        project_id: Project.ID.global,
        slug: "m0-outside",
        directory: path.join(suite, "outside"),
        title: "M0 outside",
        version: "test",
      },
    ])
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(MessageTable)
    .values({
      id: "msg_m0_oxp" as never,
      session_id: outsideID as never,
      time_created: 10,
      data: { role: "user", time: { created: 10 } } as never,
    })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(PartTable)
    .values({
      id: "prt_m0_oxp" as never,
      message_id: "msg_m0_oxp" as never,
      session_id: outsideID as never,
      time_created: 10,
      data: { type: "text", text: "M0-OXP-EVIDENCE", time: { start: 10 } } as never,
      search_text: "M0-OXP-EVIDENCE",
    })
    .run()
    .pipe(Effect.orDie)
})

describe("M0 OXP session recovery contract (red until M4)", () => {
  it.live("OXP Parameters accept context/recall/read and require explicit sessionID", () =>
    Effect.gen(function* () {
      const ok = Schema.decodeUnknownResult(OxpSession.Parameters)({
        action: "context",
        sessionID: String(outsideID),
      })
      expect(Result.isSuccess(ok)).toBe(true)
      expect(Result.isSuccess(Schema.decodeUnknownResult(OxpSession.Parameters)({ action: "recall", sessionID: String(outsideID), search: "M0-OXP-EVIDENCE" }))).toBe(true)
      expect(Result.isSuccess(Schema.decodeUnknownResult(OxpSession.Parameters)({ action: "read", sessionID: String(outsideID) }))).toBe(true)
      expect(Result.isSuccess(Schema.decodeUnknownResult(OxpSession.Parameters)({ action: "read", sessionID: String(outsideID), messageID: "msg_m0_oxp", partID: "prt_m0_oxp", maxBytes: 8192 }))).toBe(true)
    }),
  )

  it.live("all-native supervision executes context on an outside-root Session and returns evidence-bearing output", () =>
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const sessions = yield* OxpSession.Service
      yield* seedOxp
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "all-native" })
      const result = yield* sessions.execute({ action: "context", sessionID: outsideID } as never)
      const structured = result.structured as Record<string, unknown>
      expect(structured.sessionID).toBe(String(outsideID))
      expect(structured.usage).toBeDefined()
      expect(structured.history).toBeDefined()
      const usage = structured.usage as Record<string, unknown>
      // AC-05 fields stay distinct and typed under the OXP usage grouping
      expect(usage).toHaveProperty("cumulativeUsage")
      expect(usage).toHaveProperty("lastSettledContext")
      expect(usage).toHaveProperty("activeContext")
      expect((usage.activeContext as { status: string }).status).toBe("unavailable")
    }),
  )

  it.live("recall and read return bounded native-matching evidence under all-native supervision", () =>
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const sessions = yield* OxpSession.Service
      yield* seedOxp
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "all-native" })
      const recall = yield* sessions.execute({ action: "recall", sessionID: outsideID, search: "M0-OXP-EVIDENCE" } as never)
      const recallData = recall.structured as { sessionID: string; hits: Array<{ messageID: string; partID?: string; fidelity: string }> }
      expect(recallData.sessionID).toBe(String(outsideID))
      const hit = recallData.hits.find((item) => item.messageID === "msg_m0_oxp")
      expect(hit).toBeDefined()
      expect(hit!.partID).toBe("prt_m0_oxp")
      expect(hit!.fidelity).toBe("bounded-index-projection")

      const read = yield* sessions.execute({ action: "read", sessionID: outsideID, messageID: "msg_m0_oxp", partID: "prt_m0_oxp" } as never)
      const readData = read.structured as { sessionID: string; fidelity: string; text?: string; bytesReturned: number }
      expect(readData.sessionID).toBe(String(outsideID))
      expect(readData.fidelity).toBe("original")
      expect(readData.text).toContain("M0-OXP-EVIDENCE")
      expect(readData.bytesReturned).toBeLessThanOrEqual(32 * 1024)

      const missing = yield* sessions.execute({ action: "read", sessionID: outsideID } as never).pipe(Effect.flip)
      expect(String((missing as { _tag?: string })._tag ?? missing)).toContain("OXP")
    }),
  )

  it.live("sessionSupervision none rejects the new read actions", () =>
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const sessions = yield* OxpSession.Service
      yield* seedOxp
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "none" })
      for (const action of ["context", "recall", "read"] as const) {
        const failure = yield* sessions.execute({ action, sessionID: outsideID } as never).pipe(Effect.flip)
        expect(String((failure as { _tag?: string })._tag ?? failure)).toContain("OXP")
      }
    }),
  )

  it.live("approved-roots supervision rejects out-of-root targets for the new read actions", () =>
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const roots = yield* OxpRoot.Service
      const sessions = yield* OxpSession.Service
      yield* seedOxp
      yield* roots.approve(path.join(suite, "approved"))
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "approved-roots" })
      for (const action of ["context", "recall", "read"] as const) {
        const failure = yield* sessions.execute({ action, sessionID: outsideID } as never).pipe(Effect.flip)
        expect(String((failure as { _tag?: string })._tag ?? failure)).toContain("OXP")
      }
    }),
  )

  it.live("omitted sessionID is rejected for the new read actions (no OXP self alias)", () =>
    Effect.gen(function* () {
      const config = yield* OxpConfig.Service
      const sessions = yield* OxpSession.Service
      yield* seedOxp
      yield* config.setEnabled(true)
      yield* config.setGrant({ sessionSupervision: "all-native" })
      for (const action of ["context", "recall", "read"] as const) {
        const failure = yield* sessions.execute({ action } as never).pipe(Effect.flip)
        expect(String((failure as { _tag?: string })._tag ?? failure)).toContain("OXP")
      }
    }),
  )
})
