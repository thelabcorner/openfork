/**
 * M0 probe (ExecPlan openfork-session-context-recovery-oxp-execplan-2026-11-17):
 * prove persistence/availability of ORIGINAL text across time.compacted,
 * two ADMITTED compactions, and a DB reopen (restart-equivalent storage proof)
 * for V1 parts, and compare raw stored source to PartTable.search_text.
 *
 * Scope claim honesty: the prune-write here publishes the exact
 * `SessionV1.Event.PartUpdated` mutation that Session.updatePart (and therefore
 * SessionCompaction.prune) publishes; the full prune() service orchestration is
 * exercised by test/session/compaction.test.ts, and an LLM-driven compaction run
 * stays an M3/M7 item. Current-host (V2) rows get a storage-persistence probe
 * only; V1-style checkpoint semantics are NOT claimed for current-host.
 */
import { describe, expect, test } from "bun:test"
import { randomUUID } from "crypto"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { MessageTable, MessageTable as V1MessageTable, PartTable, SessionMessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { hasUsableCompactionCheckpoint } from "@/session/compaction-checkpoint"
import { MessageV2 } from "@/session/message-v2"

const CONSTRAINT_SENTINEL = "M0-CONSTRAINT-SENTINEL: never modify the authorization rules."
const TOOL_OUTPUT_SENTINEL = "M0-TOOL-OUTPUT-SENTINEL\n" + "payload-".repeat(8 * 1024)
const SUMMARY_ONE = "M0-SUMMARY-ONE covers later work only"
const SUMMARY_TWO = "M0-SUMMARY-TWO covers the tail only"
const V2_CONTENT_SENTINEL = "M0-V2-CONTENT-SENTINEL host-owned current message body"

const sessionID = SessionSchema.ID.make("ses_m0_persist")
const providerID = "test" as SessionV1.User["model"]["providerID"]
const modelID = "test-model" as SessionV1.User["model"]["modelID"]

const msg = {
  u0: SessionV1.MessageID.make("msg_m0_u0"),
  a0: SessionV1.MessageID.make("msg_m0_a0"),
  c1: SessionV1.MessageID.make("msg_m0_c1"),
  s1: SessionV1.MessageID.make("msg_m0_s1"),
  u1: SessionV1.MessageID.make("msg_m0_u1"),
  a1: SessionV1.MessageID.make("msg_m0_a1"),
  c2: SessionV1.MessageID.make("msg_m0_c2"),
  s2: SessionV1.MessageID.make("msg_m0_s2"),
  u2: SessionV1.MessageID.make("msg_m0_u2"),
}
const toolPartID = SessionV1.PartID.make("prt_m0_tool_output")

const userInfo = (id: SessionV1.MessageID, text: string, created: number): SessionV1.User =>
  ({
    id,
    sessionID,
    role: "user",
    agent: "build",
    time: { created },
    model: { providerID, modelID },
    ...(text === "" ? { provenance: { owner: "host", source: "compaction" } as const } : {}),
  }) as SessionV1.User

const assistantInfo = (
  id: SessionV1.MessageID,
  parentID: SessionV1.MessageID,
  created: number,
  extra: object = {},
): SessionV1.Assistant =>
  ({
    id,
    sessionID,
    role: "assistant",
    parentID,
    modelID,
    providerID,
    mode: "build",
    agent: "build",
    path: { cwd: "/project", root: "/project" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created },
    ...extra,
  }) as SessionV1.Assistant

const textPart = (id: string, messageID: SessionV1.MessageID, text: string): SessionV1.TextPart =>
  ({
    id: SessionV1.PartID.make(id),
    sessionID,
    messageID,
    type: "text",
    text,
    time: { start: 1 },
  }) as SessionV1.TextPart

const toolPart = (compacted?: number): SessionV1.ToolPart =>
  ({
    id: toolPartID,
    sessionID,
    messageID: msg.a0,
    type: "tool",
    callID: "call_m0",
    tool: "bash",
    state: {
      status: "completed",
      input: { command: "m0-probe" },
      output: TOOL_OUTPUT_SENTINEL,
      title: "m0-probe",
      metadata: {},
      time: { start: 2, end: 3, ...(compacted === undefined ? {} : { compacted }) },
    },
  }) as SessionV1.ToolPart

const markerPart = (id: string, checkpointID: SessionV1.MessageID): SessionV1.CompactionPart =>
  ({
    id: SessionV1.PartID.make(id),
    sessionID,
    messageID: checkpointID === msg.s1 ? msg.c1 : msg.c2,
    type: "compaction",
    auto: true,
    pending: false,
    checkpoint_message_id: checkpointID,
  }) as SessionV1.CompactionPart

const writeLayer = (file: string) =>
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node]),
    [[Database.node, Database.layerFromPath(file)]],
  )

const readLayer = (file: string) =>
  AppNodeBuilder.build(LayerNode.group([Database.node]), [[Database.node, Database.layerFromPath(file)]])

const runWith = <A, E>(layer: Parameters<typeof Effect.provide<A, never, never>>[1] extends never ? never : any, effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(layer)) as Effect.Effect<A, E, never>)

describe("M0 persistence probe", () => {
  test("original V1 tool output survives prune-write, two admitted compactions, and DB reopen, while search_text stays a bounded projection", async () => {
    const dir = path.join(os.tmpdir(), `openfork-m0-persist-${randomUUID()}`)
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, "m0.sqlite")
    try {
      // ---- phase 1: real write path (EventV2 publish -> SessionProjector) ----
      await runWith(
        writeLayer(file),
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          const events = yield* EventV2.Service
          yield* db
            .insert(ProjectTable)
            .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
            .onConflictDoNothing()
            .run()
            .pipe(Effect.orDie)
          yield* events.publish(SessionV1.Event.Created, {
            sessionID,
            info: {
              id: sessionID,
              slug: "m0-persist",
              projectID: Project.ID.global,
              directory: "/project",
              title: "m0 persistence",
              version: "test",
              time: { created: 1, updated: 1 },
            },
          })
          const publishMessage = (info: SessionV1.User | SessionV1.Assistant) =>
            events.publish(SessionV1.Event.MessageUpdated, { sessionID, info } as never)
          const publishPart = (part: SessionV1.Part, time: number) =>
            events.publish(SessionV1.Event.PartUpdated, { sessionID, part, time } as never)

          yield* publishMessage(userInfo(msg.u0, CONSTRAINT_SENTINEL, 10))
          yield* publishPart(textPart("prt_m0_u0", msg.u0, CONSTRAINT_SENTINEL), 10)
          yield* publishMessage(assistantInfo(msg.a0, msg.u0, 11))
          yield* publishPart(toolPart(), 11)

          // compaction cycle 1: marker + admitted summary (hasUsableCompactionCheckpoint)
          yield* publishMessage(userInfo(msg.c1, "", 12))
          yield* publishPart(markerPart("prt_m0_c1", msg.s1), 12)
          yield* publishMessage(assistantInfo(msg.s1, msg.c1, 13, { summary: true, finish: "stop" }))
          yield* publishPart(textPart("prt_m0_s1", msg.s1, SUMMARY_ONE), 13)

          yield* publishMessage(userInfo(msg.u1, "M0-STEP-TWO: continue", 14))
          yield* publishPart(textPart("prt_m0_u1", msg.u1, "M0-STEP-TWO: continue"), 14)
          yield* publishMessage(assistantInfo(msg.a1, msg.u1, 15))
          yield* publishPart(textPart("prt_m0_a1", msg.a1, "working two"), 15)

          // compaction cycle 2: marker + admitted summary
          yield* publishMessage(userInfo(msg.c2, "", 16))
          yield* publishPart(markerPart("prt_m0_c2", msg.s2), 16)
          yield* publishMessage(assistantInfo(msg.s2, msg.c2, 17, { summary: true, finish: "end_turn" }))
          yield* publishPart(textPart("prt_m0_s2", msg.s2, SUMMARY_TWO), 17)

          yield* publishMessage(userInfo(msg.u2, "M0-TAIL: latest tail turn", 18))
          yield* publishPart(textPart("prt_m0_u2", msg.u2, "M0-TAIL: latest tail turn"), 18)

          // prune-write: the exact PartUpdated mutation Session.updatePart/prune publishes
          yield* publishPart(toolPart(Date.now()), 19)

          // current-host (V2) storage persistence probe (no V1 checkpoint semantics claimed)
          yield* db
            .insert(SessionMessageTable)
            .values({
              id: "msg_m0_v2" as never,
              session_id: sessionID as never,
              type: "synthetic",
              seq: 1,
              time_created: 20,
              data: { text: V2_CONTENT_SENTINEL, time: { created: 20 } } as never,
              search_text: V2_CONTENT_SENTINEL,
            })
            .run()
            .pipe(Effect.orDie)
        }),
      )

      // ---- phase 2: reopen the same file with a fresh connection stack ----
      await runWith(
        readLayer(file),
        Effect.gen(function* () {
          const { db } = yield* Database.Service

          // (2a) ORIGINAL bytes persisted across prune-write + reopen
          const rawTool = yield* db
            .select()
            .from(PartTable)
            .where(eq(PartTable.id, toolPartID as never))
            .get()
            .pipe(Effect.orDie)
          expect(rawTool).toBeDefined()
          const storedState = (rawTool!.data as { state?: { output?: string; time?: { compacted?: number } } }).state
          expect(storedState?.output).toBe(TOOL_OUTPUT_SENTINEL)
          expect(typeof storedState?.time?.compacted).toBe("number")

          // (2b) search_text is a bounded projection: tool input/name indexed, output body NOT
          expect(rawTool!.search_text ?? "").not.toContain("M0-TOOL-OUTPUT-SENTINEL")
          expect(rawTool!.search_text ?? "").toContain("tool:bash")

          // (2c) early user constraint row remains addressable by immutable ID
          const rawUser = yield* db
            .select()
            .from(V1MessageTable)
            .where(eq(V1MessageTable.id, msg.u0 as never))
            .get()
            .pipe(Effect.orDie)
          expect(rawUser).toBeDefined()
          const u0Part = yield* db
            .select()
            .from(PartTable)
            .where(eq(PartTable.id, "prt_m0_u0" as never))
            .get()
            .pipe(Effect.orDie)
          expect((u0Part!.data as { text?: string }).text).toBe(CONSTRAINT_SENTINEL)

          // (2d) current-host row persisted across reopen
          const v2Row = yield* db
            .select()
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.id, "msg_m0_v2" as never))
            .get()
            .pipe(Effect.orDie)
          expect(v2Row).toBeDefined()
          expect((v2Row!.data as { text?: string }).text).toBe(V2_CONTENT_SENTINEL)

          // (2e) production selector: effective history stops at the SECOND admitted
          // checkpoint; original early constraint/tool evidence stays stored but
          // outside effective context (the recovery premise of AC-02)
          const effective = yield* MessageV2.streamCompacted(sessionID as never)
          const effectiveIDs = effective.map((item) => String(item.info.id))
          expect(effectiveIDs).toEqual([String(msg.c2), String(msg.s2), String(msg.u2)])
          expect(effectiveIDs).not.toContain(String(msg.u0))
          expect(effectiveIDs).not.toContain(String(msg.s1))

          // (2f) both summaries are admitted checkpoints per the canonical rule
          const asWithParts = (id: SessionV1.MessageID, parts: SessionV1.Part[], extra: object) =>
            ({ info: { id, sessionID, role: "assistant", parentID: id, ...extra }, parts }) as SessionV1.WithParts
          expect(
            hasUsableCompactionCheckpoint(
              asWithParts(msg.s1, [textPart("prt_m0_s1", msg.s1, SUMMARY_ONE)], {
                summary: true,
                finish: "stop",
              }),
            ),
          ).toBe(true)
          expect(
            hasUsableCompactionCheckpoint(
              asWithParts(msg.s2, [textPart("prt_m0_s2", msg.s2, SUMMARY_TWO)], {
                summary: true,
                finish: "end_turn",
              }),
            ),
          ).toBe(true)
        }),
      )
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }, 30_000)
})
