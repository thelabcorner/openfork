/**
 * M3 proof: native self-recovery from the REAL ctx.sessionID. A session that
 * underwent two admitted compactions recovers its earlier instruction and tool
 * evidence via session context / recall / read, with AC-05 usage fields kept
 * distinct (cumulativeUsage / lastSettledContext / activeContext).
 */
import { afterEach, describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { TaskFeedback } from "@opencode-ai/core/session/task-feedback"
import { SessionAttachment } from "@opencode-ai/core/session/attachment"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Project } from "@/project/project"
import { Question } from "@/question"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Session } from "@/session/session"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Tool } from "@/tool/tool"
import { SessionTool } from "@/tool/session"
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Usage } from "@/usage/usage"
import { disposeAllInstances, provideInstance, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})

const layer = LayerNode.compile(
  LayerNode.group([
    Agent.node,
    BackgroundJob.node,
    EventV2Bridge.node,
    CrossSpawnSpawner.node,
    Project.node,
    Question.node,
    Session.node,
    SessionProjector.node,
    SessionRunState.node,
    SessionStatus.node,
    Truncate.node,
    ToolRegistry.node,
    Database.node,
    TaskFeedback.node,
    RuntimeFlags.node,
    Ripgrep.node,
    Usage.node,
    SessionTelemetry.node,
  ]),
)

const it = testEffect(layer)

const CONSTRAINT = "M3-CONSTRAINT-SENTINEL: never modify the authorization rules."
const TOOL_OUTPUT = "M3-TOOL-OUTPUT-SENTINEL original body " + "x".repeat(4096)

const ctx = (sessionID: SessionID, messageID: MessageID) => ({
  sessionID,
  messageID,
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [] as SessionV1.WithParts[],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

const seedGolden = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const sessionID = SessionID.make("ses_m3_self")
  // Durable recovery reservations survive restarts; clear this fixture's epoch
  // so reruns start from a fresh allowance (invalidating by session cascades
  // the call rows).
  yield* db
    .delete(SessionRecoveryBudgetTable)
    .where(eq(SessionRecoveryBudgetTable.session_id, sessionID as never))
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTableValues)
    .values({
      id: sessionID as never,
      project_id: "global" as never,
      slug: "m3-self",
      directory: "/project",
      title: "M3 self recovery",
      version: "test",
      tokens_input: 100,
      tokens_output: 50,
      tokens_reasoning: 0,
      tokens_cache_read: 10,
      tokens_cache_write: 5,
      cost: 0.25,
    } as never)
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)

  const message = (id: string, data: Record<string, unknown>, t: number) =>
    db
      .insert(MessageTableValues)
      .values({ id: id as never, session_id: sessionID as never, time_created: t, data: data as never })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  const part = (id: string, messageID: string, data: Record<string, unknown>, text: string, t: number) =>
    db
      .insert(PartTableValues)
      .values({
        id: id as never,
        message_id: messageID as never,
        session_id: sessionID as never,
        time_created: t,
        data: data as never,
        search_text: text,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

  yield* message("msg_m3_u0", { role: "user", time: { created: 10 } }, 10)
  yield* part("prt_m3_u0", "msg_m3_u0", { type: "text", text: CONSTRAINT, time: { start: 10 } }, CONSTRAINT, 10)
  yield* message("msg_m3_a0", { role: "assistant", time: { created: 11 } }, 11)
  yield* part(
    "prt_m3_a0",
    "msg_m3_a0",
    {
      type: "tool",
      tool: "bash",
      callID: "c1",
      state: { status: "completed", input: { command: "probe" }, output: TOOL_OUTPUT, title: "probe", metadata: {}, time: { start: 1, end: 2 } },
    },
    "tool:bash",
    11,
  )
  yield* message("msg_m3_c1", { role: "user", time: { created: 12 } }, 12)
  yield* part("prt_m3_c1", "msg_m3_c1", { type: "compaction", pending: false, checkpoint_message_id: "msg_m3_s1" }, "", 12)
  yield* message("msg_m3_s1", { role: "assistant", parentID: "msg_m3_c1", summary: true, finish: "end_turn", time: { created: 13 } }, 13)
  yield* part("prt_m3_s1", "msg_m3_s1", { type: "text", text: "M3 summary one", time: { start: 13 } }, "M3 summary one", 13)
  yield* message("msg_m3_c2", { role: "user", time: { created: 14 } }, 14)
  yield* part("prt_m3_c2", "msg_m3_c2", { type: "compaction", pending: false, checkpoint_message_id: "msg_m3_s2" }, "", 14)
  yield* message("msg_m3_s2", { role: "assistant", parentID: "msg_m3_c2", summary: true, finish: "end_turn", time: { created: 15 } }, 15)
  yield* part("prt_m3_s2", "msg_m3_s2", { type: "text", text: "M3 summary two", time: { start: 15 } }, "M3 summary two", 15)
  yield* message("msg_m3_u2", { role: "user", time: { created: 16 } }, 16)
  yield* part("prt_m3_u2", "msg_m3_u2", { type: "text", text: "M3 tail turn", time: { start: 16 } }, "M3 tail turn", 16)
  return sessionID
})

import { SessionTable as SessionTableValues, MessageTable as MessageTableValues, PartTable as PartTableValues, SessionRecoveryBudgetTable } from "@opencode-ai/core/session/sql"

describe("SessionTool M3 self-recovery", () => {
  it.instance("recovers a pasted mission upload handle after its original turn without leaking a foreign Session", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const tool = yield* provideInstance(test.directory)(Tool.init(yield* SessionTool))
      const { db } = yield* Database.Service
      const sessionID = SessionID.make("ses_ax_pasted_attachment_index")
      const foreignID = SessionID.make("ses_ax_pasted_attachment_foreign")
      yield* db.insert(SessionTableValues).values([
        {
          id: sessionID, project_id: "global" as never, slug: "ax-pasted-index",
          directory: "/project", title: "AX pasted index", version: "test",
        },
        {
          id: foreignID, project_id: "global" as never, slug: "ax-pasted-foreign",
          directory: "/project", title: "AX foreign", version: "test",
        },
      ] as never).onConflictDoNothing().run().pipe(Effect.orDie)
      const mission = yield* SessionAttachment.registerUpload(db, {
        sessionID,
        messageID: "msg_ax_original_human_turn",
        partID: "prt_ax_mission",
        origin: "user-upload",
        mime: "text/markdown",
        filename: "pasted-2026-11-19.md",
        bytes: new TextEncoder().encode("# Mission\nReview the original acceptance criteria."),
      })
      yield* SessionAttachment.registerUpload(db, {
        sessionID: foreignID, messageID: "msg_ax_foreign", partID: "prt_ax_foreign",
        origin: "user-upload", mime: "text/plain", filename: "private.txt",
        bytes: new TextEncoder().encode("foreign secret"),
      })
      const call = (params: Record<string, unknown>) =>
        provideInstance(test.directory)(tool.execute(
          params as never, ctx(sessionID, MessageID.ascending()) as never,
        ))
      const page = JSON.parse((yield* call({ action: "attachments" })).output)
      expect(page.sessionID).toBe(sessionID)
      expect(page.items.map((item: { handle: string }) => item.handle)).toContain(mission.handle)
      expect(page.items.find((item: { handle: string }) => item.handle === mission.handle)).toMatchObject({
        filename: "pasted-2026-11-19.md", mime: "text/markdown", eligibility: "eligible",
      })
      expect(JSON.stringify(page)).not.toContain("foreign secret")
      expect(JSON.stringify(page)).not.toContain("private.txt")
      expect(JSON.stringify(page)).not.toContain("# Mission")
      const denied = yield* Effect.exit(call({ action: "attachments", sessionId: foreignID }))
      expect(denied._tag).toBe("Failure")

      // The index is discovery only. The model explicitly opens the original
      // bytes later, even though the upload is absent from the current turn.
      const text = JSON.parse((yield* call({ action: "attachment.read", handle: mission.handle, maxBytes: 17 })).output)
      expect(text.kind).toBe("text")
      expect(text.text).toBe("# Mission\nReview ")
      expect(text.nextCursor).toBeDefined()
      const continuation = JSON.parse((yield* call({
        action: "attachment.read", handle: mission.handle, cursor: text.nextCursor, maxBytes: 80,
      })).output)
      expect(text.text + continuation.text).toBe("# Mission\nReview the original acceptance criteria.")
      expect(continuation.hasMore).toBe(false)
      const forbidden = yield* Effect.exit(call({ action: "attachment.read", handle: mission.handle, sessionId: foreignID }))
      expect(forbidden._tag).toBe("Failure")
      const notFound = yield* Effect.exit(call({ action: "attachment.read", handle: "upload-999" }))
      expect(notFound._tag).toBe("Failure")

      const pdf = yield* SessionAttachment.registerUpload(db, {
        sessionID, messageID: "msg_ax_original_pdf", partID: "prt_ax_pdf",
        origin: "user-upload", mime: "application/pdf", filename: "source.pdf",
        bytes: new TextEncoder().encode("%PDF-1.4\nRECOVERY-PDF"),
      })
      const media = yield* call({ action: "attachment.read", handle: pdf.handle })
      expect(JSON.parse(media.output).deliveredAs).toBe("tool-media-attachment")
      expect(media.output).not.toContain("RECOVERY-PDF")
      expect(media.attachments).toHaveLength(1)
      expect(media.attachments?.[0]?.mime).toBe("application/pdf")
    }),
  )

  it.instance("context/recall/read recover pre-compaction evidence from the real ctx.sessionID", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const toolInfo = yield* provideInstance(test.directory)(Tool.init(yield* SessionTool))
      const sessionID = yield* provideInstance(test.directory)(seedGolden)
      const runTool = (params: Record<string, unknown>) =>
        provideInstance(test.directory)(
          toolInfo.execute(params as never, ctx(sessionID, MessageID.ascending()) as never),
        )

      // The upload belongs to the oldest authored user turn; two admitted
      // compaction checkpoints exist later in this exact Session fixture.
      const { db } = yield* Database.Service
      const beforeCompaction = yield* SessionAttachment.registerUpload(db, {
        sessionID, messageID: "msg_m3_u0", partID: "prt_m3_precompaction_upload",
        origin: "user-upload", mime: "text/plain", filename: "early-user-brief.txt",
        bytes: new TextEncoder().encode("ORIGINAL-UPLOAD-SENTINEL preserved after two compactions"),
      })
      const reopened = JSON.parse((yield* runTool({
        action: "attachment.read", handle: beforeCompaction.handle,
      })).output)
      expect(reopened.text).toContain("ORIGINAL-UPLOAD-SENTINEL")
      expect(reopened.hasMore).toBe(false)

      // ---- context: AC-01 self + AC-05 distinct usage fields ----
      const contextResult = JSON.parse((yield* runTool({ action: "context" })).output)
      expect(contextResult.sessionID).toBe(String(sessionID))
      expect(contextResult.checkpoint).toBeDefined()
      expect(contextResult.checkpoint.markerMessageID).toBe("msg_m3_c2")
      expect(contextResult.checkpoint.checkpointMessageID).toBe("msg_m3_s2")
      expect(contextResult.checkpoint.summary.text).toContain("M3 summary two")
      expect(contextResult.effective.fidelity).toBe("reconstructed")
      const tailIDs = contextResult.effective.tail.map((item: { messageID: string }) => item.messageID)
      expect(tailIDs).toContain("msg_m3_u2")
      expect(tailIDs).toContain("msg_m3_s2")
      expect(tailIDs).not.toContain("msg_m3_u0")
      // AC-05: three distinct typed fields; in-flight is never fabricated
      expect(contextResult.cumulativeUsage).toBeDefined()
      expect(contextResult.cumulativeUsage.input).toBe(100)
      expect(contextResult.cumulativeUsage.cacheRead).toBe(10)
      expect(contextResult.cumulativeUsage.cost).toBeCloseTo(0.25)
      expect(contextResult.activeContext).toEqual({ status: "unavailable" })
      expect(contextResult.lastSettledContext === null || typeof contextResult.lastSettledContext === "object").toBe(true)
      if (contextResult.lastSettledContext !== null) {
        expect(contextResult.lastSettledContext.confidence).toBe("estimated")
      }
      expect(contextResult.lastSettledContext === contextResult.cumulativeUsage).toBe(false)

      // ---- recall: AC-02 the original early instruction is recoverable ----
      const recallResult = JSON.parse(
        (yield* runTool({ action: "recall", mode: "precompaction", query: "authorization", limit: 8 })).output,
      )
      const hit = recallResult.hits.find((item: { messageID: string }) => item.messageID === "msg_m3_u0")
      expect(hit).toBeDefined()
      expect(hit.partID).toBe("prt_m3_u0")
      expect(hit.fidelity).toBe("bounded-index-projection")
      expect(hit.checkpointRelation).toBe("before")
      expect(hit.snippet).toContain("authorization")

      // ---- retained relation refinement through the production selector ----
      const recent = JSON.parse((yield* runTool({ action: "recall", mode: "recent", limit: 20 })).output)
      const retained = recent.hits.filter((item: { checkpointRelation: string }) => item.checkpointRelation === "retained")
      expect(retained.map((item: { messageID: string }) => item.messageID)).toContain("msg_m3_u2")

      // ---- read: original bytes by exact locator ----
      const readResult = JSON.parse(
        (yield* runTool({ action: "read", messageId: "msg_m3_a0", partId: "prt_m3_a0", maxBytes: 8192 })).output,
      )
      expect(readResult.fidelity).toBe("original")
      expect(readResult.text).toContain("M3-TOOL-OUTPUT-SENTINEL")
      expect(readResult.ref.messageID).toBe("msg_m3_a0")
      expect(readResult.bytesReturned).toBeLessThanOrEqual(8192)

      // ---- explicit target sessionID (supervisor-style) returns the same ----
      const targeted = JSON.parse((yield* runTool({ action: "context", sessionId: String(sessionID) })).output)
      expect(targeted.sessionID).toBe(String(sessionID))
      expect(targeted.checkpoint.checkpointMessageID).toBe("msg_m3_s2")
    }),
  )
})
