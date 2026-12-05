import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionRecoveryTurn } from "@opencode-ai/core/session/recovery-turn"
import { SessionExecutionOwnerTable, SessionExecutionGenerationProtocolTable } from "@opencode-ai/core/session/execution-owner.sql"
import { MessageTable, SessionTable, SessionV1GenerationStepTable } from "@opencode-ai/core/session/sql"
import { RuntimeOwnerTable } from "@opencode-ai/core/runtime-owner.sql"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(
  LayerNode.group([Database.node, EventV2.node, SessionProjector.node]),
  [[Database.node, Database.layerFromPath(":memory:")]],
))
const session = "ses_exact_generation_step_test" as typeof SessionTable.$inferSelect.id
const ownerID = "runtime-owner:step-provenance" as typeof RuntimeOwnerTable.$inferSelect.id

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const events = yield* EventV2.Service
  yield* db.insert(ProjectTable).values({
    id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [],
  }).onConflictDoNothing().run()
  yield* db.insert(SessionTable).values({
    id: session, project_id: Project.ID.global, slug: "provenance", directory: "/project",
    title: "provenance", version: "test",
  }).run()
  yield* db.insert(RuntimeOwnerTable).values({
    id: ownerID, pid: 123, started_at: 100, heartbeat_at: 100,
  }).run()
  yield* db.insert(SessionExecutionOwnerTable).values({
    session_id: session, owner_id: ownerID, generation: 9, acquired_at: 200,
  }).run()
  return { db, events }
})

const assistant = (id: string, completed?: number, created = 250) => SessionV1.Assistant.make({
  id: SessionV1.MessageID.make(id),
  sessionID: session,
  role: "assistant",
  time: { created, ...(completed === undefined ? {} : { completed }) },
  parentID: SessionV1.MessageID.make("msg_parent"),
  modelID: "model" as never,
  providerID: "provider" as never,
  mode: "build", agent: "build",
  path: { cwd: "/project", root: "/project" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
})

describe("V1 canonical execution generation provenance", () => {
  it.effect("ties start and completion to the same exact generation through durable MessageUpdated", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const info = assistant("msg_exact_step")
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info,
        execution: { ownerID, generation: 9 },
      })
      const started = yield* db.select().from(SessionV1GenerationStepTable)
        .where(eq(SessionV1GenerationStepTable.message_id, info.id)).get()
      expect(started).toMatchObject({
        session_id: session, owner_id: ownerID, generation: 9,
        state: "open", finish_event_seq: null,
      })
      expect(started?.start_event_seq).toBeGreaterThanOrEqual(0)
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info: assistant(info.id, 300),
      })
      const settled = yield* db.select().from(SessionV1GenerationStepTable)
        .where(eq(SessionV1GenerationStepTable.message_id, info.id)).get()
      expect(settled).toMatchObject({
        session_id: session, owner_id: ownerID, generation: 9, state: "completed",
      })
      expect(settled?.start_event_seq).toBe(started?.start_event_seq)
      expect(settled?.finish_event_seq).toBeGreaterThan(started!.start_event_seq)
      const canonical = yield* db.select().from(MessageTable).where(eq(MessageTable.id, info.id)).get()
      expect(canonical?.recovery_state).toBe("assistant_closed")
    }),
  )

  it.effect("blocks untagged new assistant starts under a versioned owner", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      yield* db.insert(SessionExecutionGenerationProtocolTable).values({
        session_id: session, generation: 9, owner_id: ownerID,
        writer_protocol: 1, acquired_at: 200,
      }).run()
      const info = assistant("msg_unattributed_new")
      const failed = yield* Effect.exit(events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info,
      }))
      expect(Exit.isFailure(failed)).toBe(true)
      expect(yield* db.select().from(MessageTable)
        .where(eq(MessageTable.id, info.id)).get()).toBeUndefined()
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info, execution: { ownerID, generation: 9 },
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: session, info })
      expect(yield* db.select().from(SessionV1GenerationStepTable).all()).toHaveLength(1)
    }),
  )

  it.effect("never inherits a prior generation's coverage marker", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      yield* db.insert(SessionExecutionGenerationProtocolTable).values({
        session_id: session, generation: 8, owner_id: ownerID,
        writer_protocol: 1, acquired_at: 100,
      }).run()
      const info = assistant("msg_old_writer_generation")
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: session, info })
      expect(yield* db.select().from(SessionV1GenerationStepTable).all()).toHaveLength(0)
      expect((yield* db.select().from(MessageTable).where(eq(MessageTable.id, info.id))
        .get())?.recovery_state).toBe("assistant_open")
    }),
  )

  it.effect("refuses to reopen a completed assistant under the same canonical ID", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      yield* db.insert(SessionExecutionGenerationProtocolTable).values({
        session_id: session, generation: 9, owner_id: ownerID,
        writer_protocol: 1, acquired_at: 200,
      }).run()
      const info = assistant("msg_cannot_resurrect")
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info, execution: { ownerID, generation: 9 },
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info: assistant(info.id, 300),
      })
      const before = yield* db.select().from(MessageTable)
        .where(eq(MessageTable.id, info.id)).get()
      const lastSeq = (yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, session)).all()).length
      const stale = yield* Effect.exit(events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info,
      }))
      expect(Exit.isFailure(stale)).toBe(true)
      expect(yield* db.select().from(MessageTable).where(eq(MessageTable.id, info.id)).get()).toEqual(before)
      expect((yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, session)).all()).length)
        .toBe(lastSeq)
      expect((yield* db.select().from(SessionV1GenerationStepTable)
        .where(eq(SessionV1GenerationStepTable.message_id, info.id)).get())?.state)
        .toBe("completed")
    }),
  )

  it.effect("does not attribute a historical assistant without explicit origin", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const info = assistant("msg_legacy_no_origin")
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: session, info })
      expect(yield* db.select().from(SessionV1GenerationStepTable).all()).toHaveLength(0)
      const source = yield* db.select().from(MessageTable).where(eq(MessageTable.id, info.id)).get()
      expect(source?.recovery_state).toBe("assistant_open")
    }),
  )

  it.effect("settles a clock-skewed pre-acquisition step only with an exact durable recovery claim", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const info = assistant("msg_preacquired_but_proven", undefined, 50)
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info, execution: { ownerID, generation: 9 },
      })
      const other = "runtime-owner:recovery-ledger"
      yield* db.insert(RuntimeOwnerTable).values({
        id: other, pid: 456, started_at: 200, heartbeat_at: 200,
      }).run()
      yield* db.update(SessionExecutionOwnerTable)
        .set({ recovery_owner_id: other })
        .where(eq(SessionExecutionOwnerTable.session_id, session)).run()
      const token = {
        sessionID: session, ownerID, generation: 9, recoveryOwnerID: other,
      } as never
      expect(yield* SessionRecoveryTurn.sealInterruptedGeneration(db, events, session, 200, token))
        .toEqual({ state: "sealed", current: 0, v1: 1 })
      const linked = yield* db.select().from(SessionV1GenerationStepTable)
        .where(eq(SessionV1GenerationStepTable.message_id, info.id)).get()
      expect(linked?.state).toBe("interrupted_unknown")
      expect(linked?.finish_event_seq).toBeGreaterThan(linked!.start_event_seq)
      expect(yield* SessionRecoveryTurn.sealInterruptedGeneration(db, events, session, 200, token))
        .toEqual({ state: "sealed", current: 0, v1: 0 })
    }),
  )

  it.effect("refuses a stale recovery token before touching the exact generation step", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const info = assistant("msg_wrong_recovery_claim", undefined, 50)
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info, execution: { ownerID, generation: 9 },
      })
      const invalidToken = {
        sessionID: session, ownerID, generation: 8, recoveryOwnerID: "runtime-owner:missing",
      } as never
      expect(yield* SessionRecoveryTurn.sealInterruptedGeneration(db, events, session, 200, invalidToken))
        .toEqual({ state: "unverifiable", reason: "generation recovery token does not match authority" })
      const linked = yield* db.select().from(SessionV1GenerationStepTable)
        .where(eq(SessionV1GenerationStepTable.message_id, info.id)).get()
      expect(linked?.state).toBe("open")
      expect(linked?.finish_event_seq).toBeNull()
    }),
  )

  it.effect("rejects stale or mismatched generation provenance without a ledger entry", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const info = assistant("msg_wrong_generation")
      const eventsBefore = (yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, session)).all()).length
      const result = yield* Effect.exit(events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info, execution: { ownerID, generation: 8 },
      }))
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* db.select().from(SessionV1GenerationStepTable).all()).toHaveLength(0)
      expect((yield* db.select().from(EventTable)
        .where(eq(EventTable.aggregate_id, session)).all()).length).toBe(eventsBefore)
      expect(yield* db.select().from(MessageTable).where(eq(MessageTable.id, info.id)).get())
        .toBeUndefined()
    }),
  )

  it.effect("rejects an execution origin when a different recovery owner holds authority", () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      yield* db.insert(RuntimeOwnerTable).values({
        id: "runtime-owner:recovery-other", pid: 456, started_at: 200, heartbeat_at: 200,
      }).run()
      yield* db.update(SessionExecutionOwnerTable)
        .set({ recovery_owner_id: "runtime-owner:recovery-other" })
        .where(eq(SessionExecutionOwnerTable.session_id, session)).run()
      const info = assistant("msg_recovery_owned")
      const result = yield* Effect.exit(events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: session, info, execution: { ownerID, generation: 9 },
      }))
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* db.select().from(SessionV1GenerationStepTable).all()).toHaveLength(0)
    }),
  )
})
