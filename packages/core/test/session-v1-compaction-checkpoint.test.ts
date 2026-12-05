import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect, Exit } from "effect"
import { and, eq, sql } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionV1CompactionCheckpoint } from "@opencode-ai/core/session/v1-compaction-checkpoint"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node])))

const sessionID = SessionSchema.ID.make("ses_compaction_cas")
const sourceID = SessionV1.MessageID.make("msg_compaction_source")
const markerMessageID = SessionV1.MessageID.make("msg_compaction_marker")
const markerID = SessionV1.PartID.make("prt_compaction_marker")
const providerID = "provider" as SessionV1.User["model"]["providerID"]
const modelID = "model" as SessionV1.User["model"]["modelID"]

describe("SessionV1CompactionCheckpoint", () => {
  test("streamed source digest preserves the canonical byte representation, including large tool content", () => {
    const text = "x".repeat(512 * 1024)
    const messages = [
      {
        info: { z: 3, optional: undefined, a: { last: 2, first: 1 } },
        parts: [{ type: "text", text }, null, undefined],
      },
    ] as unknown as SessionV1.WithParts[]
    const canonical = `[{"info":{"a":{"first":1,"last":2},"z":3},"parts":[{"text":"${text}","type":"text"},null,null]}]`
    expect(SessionV1CompactionCheckpoint.sourceDigest(messages)).toBe(
      createHash("sha256").update(canonical).digest("hex"),
    )
    expect(SessionV1CompactionCheckpoint.sourceDigest(messages)).toBe(
      SessionV1CompactionCheckpoint.sourceDigest(messages),
    )
    const sparse = Array(3)
    sparse[1] = undefined
    expect(SessionV1CompactionCheckpoint.sourceDigest(sparse as SessionV1.WithParts[])).toBe(
      createHash("sha256").update("[,null,]").digest("hex"),
    )
  })

  it.live("keeps a pending marker on failed admission, allows one winner, and rejects stale PartUpdated", () =>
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
          slug: "compaction-cas",
          projectID: Project.ID.global,
          directory: "/project",
          title: "compaction cas",
          version: "test",
          time: { created: 1, updated: 1 },
        },
      })
      const user: SessionV1.User = {
        id: sourceID,
        sessionID,
        role: "user",
        provenance: { owner: "host", source: "compaction" },
        time: { created: 2 },
        agent: "build",
        model: { providerID, modelID },
      }
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: user })
      const marker: SessionV1.CompactionPart = {
        id: markerID,
        sessionID,
        messageID: markerMessageID,
        type: "compaction",
        auto: true,
        pending: true,
      }
      const markerUser: SessionV1.User = {
        ...user,
        id: markerMessageID,
        provenance: { owner: "host", source: "compaction", sourceMessageID: sourceID },
        time: { created: 3 },
      }
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: markerUser })
      yield* events.publish(SessionV1.Event.PartUpdated, { sessionID, part: marker, time: 3 })
      const summarizedMessages: SessionV1.WithParts[] = [
        { info: user, parts: [] },
        { info: markerUser, parts: [marker] },
      ]
      const historyMessageIDs = [sourceID, markerMessageID]
      const summarizedSourceDigest = SessionV1CompactionCheckpoint.sourceDigest(summarizedMessages)
      const missing = yield* SessionV1CompactionCheckpoint.promote(
        {
          sessionID,
          messageID: markerMessageID,
          part: marker,
          checkpointMessageID: SessionV1.MessageID.make("msg_compaction_missing"),
          historyMessageIDs,
          historyDigest: summarizedSourceDigest,
          latestMessageID: markerMessageID,
          latestUserMessageID: markerMessageID,
        },
        events,
      )
      expect(missing).toBe("conflict")
      const stillPending = yield* db
        .select()
        .from(PartTable)
        .where(and(eq(PartTable.id, markerID), eq(PartTable.session_id, sessionID)))
        .get()
        .pipe(Effect.orDie)
      expect((stillPending?.data as unknown as Record<string, unknown> | undefined)?.pending).toBe(true)

      const checkpoint = (id: string): SessionV1.MessageID => SessionV1.MessageID.make(id)
      const createCheckpoint = (id: SessionV1.MessageID, partID: string, text: string) => ({
        assistant: {
          id,
          sessionID,
          role: "assistant" as const,
          parentID: markerMessageID,
          modelID,
          providerID,
          mode: "compaction",
          agent: "compaction",
          path: { cwd: "/project", root: "/project" },
          summary: true,
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 }, total: 2 },
          time: { created: 4, completed: 5 },
          finish: "stop",
        } satisfies SessionV1.Assistant,
        parts: [
          {
            id: SessionV1.PartID.make(partID),
            sessionID,
            messageID: id,
            type: "text" as const,
            text,
          } satisfies SessionV1.TextPart,
        ],
      })
      const left = checkpoint("msg_compaction_left")
      const right = checkpoint("msg_compaction_right")
      const leftCheckpoint = createCheckpoint(left, "prt_compaction_left_text", `valid summary ${left}`)
      const rightCheckpoint = createCheckpoint(right, "prt_compaction_right_text", `valid summary ${right}`)
      const changedUser = { ...user, agent: "changed-after-summary" }
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: changedUser })
      const currentHistory: SessionV1.WithParts[] = [
        { info: changedUser, parts: [] },
        { info: markerUser, parts: [marker] },
      ]
      const currentSourceDigest = SessionV1CompactionCheckpoint.sourceDigest(currentHistory)
      const staleSource = yield* SessionV1CompactionCheckpoint.promote(
        {
          sessionID,
          messageID: markerMessageID,
          part: marker,
          checkpointMessageID: left,
          historyMessageIDs,
          historyDigest: summarizedSourceDigest,
          latestMessageID: markerMessageID,
          latestUserMessageID: markerMessageID,
          checkpoint: leftCheckpoint,
        },
        events,
      )
      expect(staleSource).toBe("stale-source")

      const failedCommitPart: SessionV1.CompactionPart = {
        ...marker,
        pending: false,
        checkpoint_message_id: left,
      }
      const { id: _partID, messageID: _markerMessageID, sessionID: _sessionID, ...failedCommitData } = failedCommitPart
      const failedCommit = yield* Effect.exit(
        events.publish(
          SessionV1.Event.PartUpdated,
          { sessionID, part: failedCommitPart, time: 5, promotion: leftCheckpoint },
          {
            admit: (_seq, transaction) =>
              transaction
                .update(PartTable)
                .set({ data: failedCommitData as typeof PartTable.$inferInsert.data })
                .where(
                  and(
                    eq(PartTable.id, markerID),
                    eq(PartTable.session_id, sessionID),
                    eq(PartTable.message_id, markerMessageID),
                    sql`json_extract(${PartTable.data}, '$.pending') = 1`,
                    sql`json_extract(${PartTable.data}, '$.checkpoint_message_id') IS NULL`,
                  ),
                )
                .run()
                .pipe(Effect.asVoid, Effect.orDie),
            commit: () => Effect.die(new Error("simulated process crash before durable commit")),
          },
        ),
      )
      expect(Exit.isFailure(failedCommit)).toBe(true)
      const rolledBackAssistant = yield* db
        .select({ id: MessageTable.id })
        .from(MessageTable)
        .where(and(eq(MessageTable.id, left), eq(MessageTable.session_id, sessionID)))
        .get()
        .pipe(Effect.orDie)
      expect(rolledBackAssistant).toBeUndefined()
      const afterFailedCommit = yield* db
        .select()
        .from(PartTable)
        .where(and(eq(PartTable.id, markerID), eq(PartTable.session_id, sessionID)))
        .get()
        .pipe(Effect.orDie)
      expect((afterFailedCommit?.data as unknown as Record<string, unknown> | undefined)?.pending).toBe(true)

      const results = yield* Effect.all(
        [left, right].map((checkpointMessageID) =>
          SessionV1CompactionCheckpoint.promote(
            {
              sessionID,
              messageID: markerMessageID,
              part: marker,
              checkpointMessageID,
              historyMessageIDs,
              historyDigest: currentSourceDigest,
              latestMessageID: markerMessageID,
              latestUserMessageID: markerMessageID,
              checkpoint: checkpointMessageID === left ? leftCheckpoint : rightCheckpoint,
            },
            events,
          ),
        ),
        { concurrency: 2 },
      )
      expect(results).toContain("promoted")
      expect(results.some((result) => result === "conflict" || result === "stale-source")).toBe(true)
      const stored = yield* db
        .select()
        .from(PartTable)
        .where(and(eq(PartTable.id, markerID), eq(PartTable.session_id, sessionID)))
        .get()
        .pipe(Effect.orDie)
      const storedData = stored?.data as unknown as Record<string, unknown> | undefined
      expect(storedData).toMatchObject({ type: "compaction", pending: false })
      const winnerValue = storedData?.checkpoint_message_id
      const winner = winnerValue as SessionV1.MessageID
      expect([left, right]).toContain(winner)

      const retry = yield* SessionV1CompactionCheckpoint.promote(
        {
          sessionID,
          messageID: markerMessageID,
          part: marker,
          checkpointMessageID: winner,
          historyMessageIDs,
          historyDigest: currentSourceDigest,
          latestMessageID: markerMessageID,
          latestUserMessageID: markerMessageID,
          checkpoint: winner === left ? leftCheckpoint : rightCheckpoint,
        },
        events,
      )
      expect(retry).toBe("already-promoted")

      const stale = yield* Effect.exit(
        events.publish(SessionV1.Event.PartUpdated, {
          sessionID,
          part: marker,
          time: 6,
        }),
      )
      expect(Exit.isFailure(stale)).toBe(true)
      const afterStale = yield* db
        .select()
        .from(PartTable)
        .where(and(eq(PartTable.id, markerID), eq(PartTable.session_id, sessionID)))
        .get()
        .pipe(Effect.orDie)
      const afterStaleData = afterStale?.data as unknown as Record<string, unknown> | undefined
      expect(afterStaleData?.checkpoint_message_id).toBe(winner)
      expect(afterStaleData?.pending).toBe(false)
    }),
  )

  it.live("promotes a legacy marker that omits pending exactly once", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const legacySession = SessionSchema.ID.make("ses_compaction_legacy")
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.Created, {
        sessionID: legacySession,
        info: {
          id: legacySession,
          slug: "compaction-legacy",
          projectID: Project.ID.global,
          directory: "/project",
          title: "compaction legacy",
          version: "test",
          time: { created: 1, updated: 1 },
        },
      })
      const source: SessionV1.User = {
        id: SessionV1.MessageID.make("msg_legacy_source"),
        sessionID: legacySession,
        role: "user",
        provenance: { owner: "host", source: "compaction" },
        time: { created: 2 },
        agent: "build",
        model: { providerID, modelID },
      }
      const markerMessage: SessionV1.User = {
        ...source,
        id: SessionV1.MessageID.make("msg_legacy_marker"),
        provenance: { owner: "host", source: "compaction", sourceMessageID: source.id },
        time: { created: 3 },
      }
      // Historical/imported marker: no `pending` field at all.
      const marker: SessionV1.CompactionPart = {
        id: SessionV1.PartID.make("prt_legacy_marker"),
        sessionID: legacySession,
        messageID: markerMessage.id,
        type: "compaction",
        auto: true,
      }
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: legacySession, info: source })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: legacySession, info: markerMessage })
      yield* events.publish(SessionV1.Event.PartUpdated, { sessionID: legacySession, part: marker, time: 3 })
      const checkpointID = SessionV1.MessageID.make("msg_legacy_checkpoint")
      const textPart: SessionV1.TextPart = {
        id: SessionV1.PartID.make("prt_legacy_checkpoint_text"),
        sessionID: legacySession,
        messageID: checkpointID,
        type: "text",
        text: "legacy summary",
      }
      const finishPart: SessionV1.StepFinishPart = {
        id: SessionV1.PartID.make("prt_legacy_checkpoint_finish"),
        sessionID: legacySession,
        messageID: checkpointID,
        type: "step-finish",
        reason: "stop",
        cost: 0.5,
        tokens: { total: 12, input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      }
      const assistant: SessionV1.Assistant = {
        id: checkpointID,
        sessionID: legacySession,
        role: "assistant",
        parentID: markerMessage.id,
        modelID,
        providerID,
        mode: "compaction",
        agent: "compaction",
        path: { cwd: "/project", root: "/project" },
        summary: true,
        cost: 0.5,
        tokens: { total: 12, input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 4, completed: 5 },
        finish: "stop",
      }
      const history = [
        { info: source, parts: [] },
        { info: markerMessage, parts: [marker] },
      ] satisfies SessionV1.WithParts[]
      const result = yield* SessionV1CompactionCheckpoint.promote(
        {
          sessionID: legacySession,
          messageID: markerMessage.id,
          part: marker,
          checkpointMessageID: checkpointID,
          historyMessageIDs: history.map((message) => message.info.id),
          historyDigest: SessionV1CompactionCheckpoint.sourceDigest(history),
          latestMessageID: markerMessage.id,
          latestUserMessageID: markerMessage.id,
          checkpoint: { assistant, parts: [textPart, finishPart] },
        },
        events,
      )
      expect(result).toBe("promoted")

      const storedMarker = yield* db
        .select()
        .from(PartTable)
        .where(and(eq(PartTable.id, marker.id), eq(PartTable.session_id, legacySession)))
        .get()
        .pipe(Effect.orDie)
      const storedData = storedMarker?.data as unknown as Record<string, unknown>
      expect(storedData).toMatchObject({ type: "compaction", pending: false, checkpoint_message_id: checkpointID })
      const storedParts = yield* db
        .select()
        .from(PartTable)
        .where(and(eq(PartTable.session_id, legacySession), eq(PartTable.message_id, checkpointID)))
        .all()
        .pipe(Effect.orDie)
      expect(storedParts.map((part) => part.id)).toEqual(expect.arrayContaining([textPart.id, finishPart.id]))
      const beforeReplay = yield* db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input, output: SessionTable.tokens_output })
        .from(SessionTable)
        .where(eq(SessionTable.id, legacySession))
        .get()
        .pipe(Effect.orDie)
      expect(beforeReplay).toEqual({ cost: 0.5, input: 10, output: 2 })

      // Re-project the exact same durable promotion payload (projector replay).
      const promotedMarker: SessionV1.CompactionPart = {
        ...marker,
        pending: false,
        checkpoint_message_id: checkpointID,
      }
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID: legacySession,
        part: promotedMarker,
        time: 6,
        promotion: { assistant, parts: [textPart, finishPart] },
      })
      const afterReplay = yield* db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input, output: SessionTable.tokens_output })
        .from(SessionTable)
        .where(eq(SessionTable.id, legacySession))
        .get()
        .pipe(Effect.orDie)
      expect(afterReplay).toEqual(beforeReplay)
      const storedMessages = yield* db
        .select({ id: MessageTable.id })
        .from(MessageTable)
        .where(and(eq(MessageTable.session_id, legacySession), eq(MessageTable.id, checkpointID)))
        .all()
        .pipe(Effect.orDie)
      expect(storedMessages).toHaveLength(1)
    }),
  )
})
