import { describe, expect } from "bun:test"
import { and, eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { Project } from "../src/project"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionV1 } from "../src/v1/session"
import { SessionSchema } from "../src/session/schema"
import { SessionProjector } from "../src/session/projector"
import { SessionUsageProjection } from "../src/session/usage-projection"
import { MessageTable, PartTable, SessionTable } from "../src/session/sql"
import { SessionMessageUsageTable } from "../src/session/usage-ledger.sql"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node])))

const sessionID = SessionSchema.ID.make("ses_usage_projection")
const userID = SessionV1.MessageID.make("msg_usage_user")

const baseUser = (): SessionV1.User =>
  ({
    id: userID,
    sessionID,
    role: "user",
    agent: "build",
    time: { created: 1001 },
    model: { providerID: "test", modelID: "test" },
  }) as SessionV1.User

const assistant = (id: string, created: number, providerID = "test", modelID = "test"): SessionV1.Assistant =>
  ({
    id: SessionV1.MessageID.make(id),
    sessionID,
    role: "assistant",
    parentID: userID,
    providerID,
    modelID,
    mode: "build",
    agent: "build",
    path: { cwd: "/project", root: "/project" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created },
  }) as SessionV1.Assistant

const step = (
  id: string,
  messageID: SessionV1.MessageID,
  cost: number,
  input: number,
): SessionV1.StepFinishPart =>
  ({
    id: SessionV1.PartID.make(id),
    sessionID,
    messageID,
    type: "step-finish",
    reason: "stop",
    cost,
    tokens: { total: input + 2, input, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
  }) as SessionV1.StepFinishPart

const messageSum = (db: Database.Interface["db"]) =>
  db
    .get<{ total: number }>(
      sql`SELECT coalesce(sum(json_extract(data, '$.cost')), 0) AS total FROM message
          WHERE session_id = ${sessionID} AND json_extract(data, '$.role') = 'assistant'`,
    )
    .pipe(
      Effect.map((row) => ({ total: row?.total ?? 0 })),
      Effect.orDie,
    )

const seed = Effect.gen(function* () {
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
      slug: "usage-projection",
      projectID: Project.ID.global,
      directory: "/project",
      title: "usage projection",
      version: "test",
      time: { created: 1000, updated: 1000 },
    },
  })
  yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: baseUser() })
  return { db, events }
})

describe("SessionUsageProjection", () => {
  it.live("reads exact producer cost and the latest assistant without Part hydration", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const first = assistant("msg_usage_a1", 1002)
      const second = assistant("msg_usage_a2", 1003, "anthropic", "claude-sonnet")
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: first })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1004,
        part: step("prt_usage_a1", first.id, 0.5, 10),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: { ...first, cost: 0.5 },
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: second })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1005,
        part: step("prt_usage_a2", second.id, 0.75, 20),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: { ...second, cost: 0.75, tokens: { input: 20, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } },
      })

      const projection = yield* SessionUsageProjection.readOn(db, sessionID)
      expect(projection?.totalCost).toBe(1.25)
      expect(projection?.latestAssistant).toMatchObject({
        messageID: "msg_usage_a2",
        providerID: "anthropic",
        modelID: "claude-sonnet",
        cost: 0.75,
        tokens: { input: 20, output: 2 },
      })
      expect((yield* messageSum(db)).total).toBe(1.25)
    }),
  )

  it.live("tracks step cost edit, type change, Part removal and Message removal exactly", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const first = assistant("msg_usage_b1", 1002)
      const second = assistant("msg_usage_b2", 1003)
      const firstStep = step("prt_usage_b1", first.id, 0.5, 10)
      const secondStep = step("prt_usage_b2", second.id, 0.75, 20)
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: first })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: second })
      yield* events.publish(SessionV1.Event.PartUpdated, { sessionID, time: 1004, part: firstStep })
      yield* events.publish(SessionV1.Event.PartUpdated, { sessionID, time: 1005, part: secondStep })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...first, cost: 0.5 } })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...second, cost: 0.75 } })

      // Exact step cost edit.
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1006,
        part: step("prt_usage_b1", first.id, 0.9, 11),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...first, cost: 0.9 } })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBeCloseTo(1.65, 10)
      expect((yield* messageSum(db)).total).toBeCloseTo(1.65, 10)

      // A step-finish replaced by a non-usage part clears its contribution.
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1007,
        part: {
          id: firstStep.id,
          sessionID,
          messageID: first.id,
          type: "text",
          text: "replacement",
        } as SessionV1.Part,
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...first, cost: 0 } })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBeCloseTo(0.75, 10)
      expect((yield* messageSum(db)).total).toBeCloseTo(0.75, 10)

      // Removing the newest assistant decrements its cost and falls back to
      // the previous assistant for latest-assistant semantics.
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: second.id })
      const afterRemove = yield* SessionUsageProjection.readOn(db, sessionID)
      expect(afterRemove?.totalCost).toBeCloseTo(0, 10)
      expect(afterRemove?.latestAssistant?.messageID).toBe("msg_usage_b1")
      expect(afterRemove?.latestAssistant?.tokens.input).toBe(0)
      expect((yield* messageSum(db)).total).toBeCloseTo(0, 10)

      // Part removal is exact even when the owning message row itself remains.
      yield* events.publish(SessionV1.Event.PartUpdated, { sessionID, time: 1008, part: step("prt_usage_b3", first.id, 1.25, 30) })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...first, cost: 1.25 } })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(1.25)
      yield* events.publish(SessionV1.Event.PartRemoved, {
        sessionID,
        messageID: first.id,
        partID: SessionV1.PartID.make("prt_usage_b3"),
      })
      // Part removal does not rewrite assistant.info.cost, so the cumulative
      // contribution remains; only a MessageRemoved subtracts it.
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(1.25)
    }),
  )

  it.live("keeps compaction and multi-model sessions exact", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const first = assistant("msg_usage_c1", 1002, "anthropic", "claude-sonnet")
      const second = assistant("msg_usage_c2", 1003, "openai", "gpt-4o")
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: first })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1004,
        part: step("prt_usage_c1", first.id, 1.5, 10),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...first, cost: 1.5 } })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1005,
        part: {
          id: SessionV1.PartID.make("prt_usage_compact"),
          sessionID,
          messageID: first.id,
          type: "compaction",
          auto: true,
        } as SessionV1.Part,
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: second })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1006,
        part: step("prt_usage_c2", second.id, 2.25, 40),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...second, cost: 2.25 } })

      const projection = yield* SessionUsageProjection.readOn(db, sessionID)
      expect(projection?.totalCost).toBeCloseTo(3.75, 10)
      expect(projection?.latestAssistant?.providerID).toBe("openai")
      expect(projection?.latestAssistant?.modelID).toBe("gpt-4o")
      expect((yield* messageSum(db)).total).toBeCloseTo(3.75, 10)
    }),
  )

  it.live("reads legacy backfilled aggregates and skips OPCL references exactly like the V1 history reader", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      const legacyID = SessionSchema.ID.make("ses_usage_legacy")
      yield* db
        .insert(SessionTable)
        .values({
          id: legacyID,
          project_id: Project.ID.global,
          slug: "legacy",
          directory: "/project",
          title: "legacy",
          version: "test",
          cost: 4.5,
          tokens_input: 100,
          tokens_output: 20,
          time_created: 1000,
          time_updated: 2000,
        })
        .run()
        .pipe(Effect.orDie)
      const rows = [
        { id: "msg_usage_legacy_a", created: 1002, cost: 1.5, providerID: "anthropic", modelID: "claude-sonnet" },
        { id: "msg_usage_legacy_b", created: 1003, cost: 3, providerID: "openai", modelID: "gpt-4o" },
      ]
      for (const row of rows) {
        yield* db
          .insert(MessageTable)
          .values({
            id: SessionV1.MessageID.make(row.id) as never,
            session_id: legacyID,
            time_created: row.created,
            time_updated: row.created,
            data: {
              role: "assistant",
              parentID: userID,
              providerID: row.providerID,
              modelID: row.modelID,
              mode: "build",
              agent: "build",
              cost: row.cost,
              tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: row.created },
            } as never,
          })
          .run()
          .pipe(Effect.orDie)
      }
      const legacy = yield* SessionUsageProjection.readOn(db, legacyID)
      expect(legacy?.totalCost).toBe(4.5)
      expect(legacy?.latestAssistant).toMatchObject({
        messageID: "msg_usage_legacy_b",
        providerID: "openai",
        modelID: "gpt-4o",
        cost: 3,
      })

      // OPCL may replace the newest V1 metadata with an opaque reference. The
      // V1 history reader exposes that row without a role, so it is skipped.
      yield* db
        .insert(MessageTable)
        .values({
          id: SessionV1.MessageID.make("msg_usage_legacy_opaque") as never,
          session_id: legacyID,
          time_created: 1004,
          time_updated: 1004,
          context_opaque: true,
          data: { $cdbRef: "cdb_usage_legacy" } as never,
        })
        .run()
        .pipe(Effect.orDie)
      const afterOpaque = yield* SessionUsageProjection.readOn(db, legacyID)
      expect(afterOpaque?.totalCost).toBe(4.5)
      expect(afterOpaque?.latestAssistant?.messageID).toBe("msg_usage_legacy_b")
    }),
  )

  it.live("finds the latest assistant across many trailing non-assistant rows without Part access", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const newestAssistant = assistant("msg_usage_d_assistant", 2000)
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: newestAssistant })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 2001,
        part: step("prt_usage_d", newestAssistant.id, 1.25, 30),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: {
          ...newestAssistant,
          cost: 1.25,
          tokens: { input: 30, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      })
      for (let index = 0; index < 150; index++) {
        yield* db
          .insert(MessageTable)
          .values({
            id: SessionV1.MessageID.make(`msg_usage_d_user_${index}`) as never,
            session_id: sessionID,
            time_created: 3000 + index,
            time_updated: 3000 + index,
            data: {
              role: "user",
              agent: "build",
              time: { created: 3000 + index },
              model: { providerID: "test", modelID: "test" },
            } as never,
          })
          .run()
          .pipe(Effect.orDie)
      }
      // A malformed/opaque Part row must never be needed to answer usage.
      yield* db.run(
        sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
            VALUES ('prt_usage_broken', ${newestAssistant.id}, ${sessionID}, 2002, 2002, 'not-json')`,
      )
      const projection = yield* SessionUsageProjection.readOn(db, sessionID)
      expect(projection?.totalCost).toBe(1.25)
      expect(projection?.latestAssistant?.messageID).toBe("msg_usage_d_assistant")
      expect(projection?.latestAssistant?.tokens.input).toBe(30)
    }),
  )

  it.live("returns base cost with no assistant and undefined for a missing session", () =>
    Effect.gen(function* () {
      const { db } = yield* seed
      const projection = yield* SessionUsageProjection.readOn(db, sessionID)
      expect(projection?.totalCost).toBe(0)
      expect(projection?.latestAssistant).toBeUndefined()
      expect(yield* SessionUsageProjection.readOn(db, "ses_missing_usage_projection")).toBeUndefined()
    }),
  )

  it.live("a stale Session.Updated snapshot cannot clobber the producer cost aggregate", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const current = assistant("msg_usage_stale", 1002)
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: current })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1003,
        part: step("prt_usage_stale", current.id, 5, 10),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...current, cost: 5 } })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(5)

      // Session.patch() read this row before the step-finish commit and then
      // published a full Info snapshot. Projection must not write its stale
      // cost/tokens columns over the usage aggregate.
      yield* events.publish(SessionV1.Event.Updated, {
        sessionID,
        info: {
          id: sessionID,
          slug: "usage-projection",
          projectID: Project.ID.global,
          directory: "/project",
          title: "stale update",
          version: "test",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1000, updated: 2000 },
        } as SessionV1.SessionInfo,
      })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(5)
      expect((yield* messageSum(db)).total).toBe(5)
    }),
  )

  it.live("PartRemoved keeps the message cumulative cost contribution and removal subtracts it once", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const assistantMessage = assistant("msg_usage_part_removed", 1002)
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: assistantMessage })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1003,
        part: step("prt_usage_part_a", assistantMessage.id, 3, 10),
      })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1004,
        part: step("prt_usage_part_b", assistantMessage.id, 4, 20),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: { ...assistantMessage, cost: 7 },
      })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(7)

      // Revert removes the step Part but does not rewrite the assistant cost.
      yield* events.publish(SessionV1.Event.PartRemoved, {
        sessionID,
        messageID: assistantMessage.id,
        partID: SessionV1.PartID.make("prt_usage_part_b"),
      })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(7)
      expect((yield* messageSum(db)).total).toBe(7)

      // Removing the message removes the full authoritative 7 once.
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: assistantMessage.id })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(0)
      expect((yield* messageSum(db)).total).toBe(0)
    }),
  )

  it.live("removing a legacy cost-only assistant clears its aggregate contribution", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const legacyID = SessionSchema.ID.make("ses_usage_legacy_remove")
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: legacyID,
          project_id: Project.ID.global,
          slug: "legacy-remove",
          directory: "/project",
          title: "legacy remove",
          version: "test",
          cost: 5,
          tokens_input: 11,
          tokens_output: 3,
          time_created: 1000,
          time_updated: 2000,
        })
        .run()
        .pipe(Effect.orDie)
      const legacyMessage = SessionV1.MessageID.make("msg_usage_legacy_remove")
      yield* db
        .insert(MessageTable)
        .values({
          id: legacyMessage as never,
          session_id: legacyID,
          time_created: 1002,
          time_updated: 1002,
          data: {
            role: "assistant",
            parentID: userID,
            providerID: "anthropic",
            modelID: "claude-sonnet",
            mode: "build",
            agent: "build",
            cost: 5,
            tokens: { input: 11, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1002 },
          } as never,
        })
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID: legacyID, messageID: legacyMessage })
      expect((yield* SessionUsageProjection.readOn(db, legacyID))?.totalCost).toBe(0)
      const row = yield* db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input, output: SessionTable.tokens_output })
        .from(SessionTable)
        .where(eq(SessionTable.id, legacyID))
        .get()
        .pipe(Effect.orDie)
      expect(row).toEqual({ cost: 0, input: 0, output: 0 })
    }),
  )

  it.live("does not let an older certified assistant hide a newer uncertified legacy assistant", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const certified = assistant("msg_usage_certified", 1002, "anthropic", "claude-sonnet")
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: certified })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1003,
        part: step("prt_usage_certified", certified.id, 1, 10),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...certified, cost: 1 } })
      yield* db
        .insert(MessageTable)
        .values({
          id: SessionV1.MessageID.make("msg_usage_newer_legacy") as never,
          session_id: sessionID,
          time_created: 1004,
          time_updated: 1004,
          data: {
            role: "assistant",
            providerID: "openai",
            modelID: "gpt-4o",
            cost: 2,
            tokens: { input: 5, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1004 },
          } as never,
        })
        .run()
        .pipe(Effect.orDie)
      const projection = yield* SessionUsageProjection.readOn(db, sessionID)
      expect(projection?.latestAssistant).toMatchObject({
        messageID: "msg_usage_newer_legacy",
        providerID: "openai",
        modelID: "gpt-4o",
      })
    }),
  )

  it.live("removal and re-add of the same message ID never duplicates or leaks usage", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const message = assistant("msg_usage_readd", 1002)
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: message })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1003,
        part: step("prt_usage_readd", message.id, 2, 10),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...message, cost: 2 } })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(2)

      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: message.id })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(0)

      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...message, time: { created: 1010 } } })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1011,
        part: step("prt_usage_readd_new", message.id, 3, 20),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: { ...message, cost: 3, time: { created: 1010 } },
      })
      const projection = yield* SessionUsageProjection.readOn(db, sessionID)
      expect(projection?.totalCost).toBe(3)
      expect(projection?.latestAssistant?.messageID).toBe("msg_usage_readd")
      expect((yield* messageSum(db)).total).toBe(3)
    }),
  )

  it.live("message removal clamps instead of going negative when the aggregate never included legacy cost", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const legacyID = SessionV1.MessageID.make("msg_usage_clamp")
      yield* db
        .insert(MessageTable)
        .values({
          id: legacyID as never,
          session_id: sessionID,
          time_created: 1002,
          time_updated: 1002,
          data: {
            role: "assistant",
            providerID: "anthropic",
            modelID: "claude-sonnet",
            cost: 5,
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1002 },
          } as never,
        })
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: legacyID })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(0)
      const row = yield* db
        .select({ cost: SessionTable.cost })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(row?.cost).toBe(0)
    }),
  )

  it.live("A: per-message ledger removes the applied Part contribution, not a larger message cost", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const a = assistant("msg_usage_ledger_a", 1002)
      const b = assistant("msg_usage_ledger_b", 1003)
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: { ...a, cost: 10 },
      })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1004,
        part: step("prt_usage_ledger_a1", a.id, 3, 10),
      })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1005,
        part: step("prt_usage_ledger_a2", a.id, 4, 10),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: b })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1006,
        part: step("prt_usage_ledger_b1", b.id, 5, 10),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: { ...b, cost: 5 } })
      expect((yield* db.select({ cost: SessionTable.cost }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie))?.cost).toBe(12)

      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: a.id })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(5)
    }),
  )

  it.live("B: removing all step Parts then the message does not subtract message tokens twice", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const message = assistant("msg_usage_token_ledger", 1002)
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: message })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1003,
        part: step("prt_usage_token_a", message.id, 1, 10),
      })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1004,
        part: step("prt_usage_token_b", message.id, 1, 20),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: { ...message, cost: 2, tokens: { input: 30, output: 4, reasoning: 0, cache: { read: 0, write: 0 } } },
      })
      yield* events.publish(SessionV1.Event.PartRemoved, {
        sessionID,
        messageID: message.id,
        partID: SessionV1.PartID.make("prt_usage_token_a"),
      })
      yield* events.publish(SessionV1.Event.PartRemoved, {
        sessionID,
        messageID: message.id,
        partID: SessionV1.PartID.make("prt_usage_token_b"),
      })
      const before = yield* db
        .select({ input: SessionTable.tokens_input })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(before?.input).toBe(0)
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: message.id })
      const after = yield* db
        .select({ input: SessionTable.tokens_input })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(after?.input).toBe(0)
    }),
  )

  it.live("C: non-step Parts do not suppress the message-token fallback", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const message = assistant("msg_usage_message_tokens", 1002)
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: message })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1003,
        part: {
          id: SessionV1.PartID.make("prt_usage_text_only"),
          sessionID,
          messageID: message.id,
          type: "text",
          text: "no usage here",
        } as SessionV1.Part,
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: { ...message, tokens: { input: 11, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } },
      })
      // Simulate the migration-era message-level token baseline.
      yield* db
        .update(SessionTable)
        .set({ tokens_input: 11, tokens_output: 2 })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: message.id })
      const row = yield* db
        .select({ input: SessionTable.tokens_input, output: SessionTable.tokens_output })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(row).toEqual({ input: 0, output: 0 })
    }),
  )

  it.live("D: cost/token-only MessageUpdated on a no-Part legacy message reconciles exactly once", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const message = assistant("msg_usage_cost_only_update", 1002)
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: {
          ...message,
          cost: 5,
          tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      })
      // Simulate the legacy aggregate that already includes message-level usage.
      yield* db
        .update(SessionTable)
        .set({ cost: 5, tokens_input: 10, tokens_output: 2 })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: {
          ...message,
          cost: 7,
          tokens: { input: 12, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      })
      const reconciled = yield* db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input, output: SessionTable.tokens_output })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(reconciled).toMatchObject({ cost: 7, input: 12, output: 3 })
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: message.id })
      const removed = yield* db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(removed).toEqual({ cost: 0, input: 0 })
    }),
  )

  it.live("E: a later unchanged MessageUpdated cannot re-add tokens after every step Part was removed", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const message = assistant("msg_usage_replay_after_removal", 1002)
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: message })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1003,
        part: step("prt_usage_replay_a", message.id, 1, 10),
      })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1004,
        part: step("prt_usage_replay_b", message.id, 1, 20),
      })
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: { ...message, cost: 2, tokens: { input: 30, output: 4, reasoning: 0, cache: { read: 0, write: 0 } } },
      })
      for (const partID of ["prt_usage_replay_a", "prt_usage_replay_b"]) {
        yield* events.publish(SessionV1.Event.PartRemoved, {
          sessionID,
          messageID: message.id,
          partID: SessionV1.PartID.make(partID),
        })
      }
      // Duplicate/late unchanged update carries the old message token values.
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: { ...message, cost: 2, tokens: { input: 30, output: 4, reasoning: 0, cache: { read: 0, write: 0 } } },
      })
      const row = yield* db
        .select({ input: SessionTable.tokens_input, output: SessionTable.tokens_output })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(row).toEqual({ input: 0, output: 0 })
    }),
  )

  it.live("F: legacy message-level ledger plus a new step Part adds exactly the new contribution", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const message = assistant("msg_usage_legacy_then_part", 1002, "anthropic", "claude-sonnet")
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: {
          ...message,
          cost: 5,
          tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      })
      // Import/old bootstrap writes the message-level ledger with no Parts.
      yield* db
        .insert(SessionMessageUsageTable)
        .values({
          message_id: message.id,
          session_id: sessionID,
          cost: 5,
          tokens_input: 10,
          tokens_output: 2,
          parts: 0,
        })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .update(SessionTable)
        .set({ cost: 5, tokens_input: 10, tokens_output: 2 })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)

      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1003,
        part: step("prt_usage_legacy_new", message.id, 3, 4),
      })
      const afterPart = yield* db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input, output: SessionTable.tokens_output })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(afterPart).toMatchObject({ cost: 8, input: 14, output: 4 })
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: message.id })
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(0)
    }),
  )

  it.live("G: pre-existing aggregate drift is not silently claimed as exact", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const legacyID = SessionV1.MessageID.make("msg_usage_drifted")
      yield* db
        .update(SessionTable)
        .set({ cost: 12 })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(MessageTable)
        .values({
          id: legacyID as never,
          session_id: sessionID,
          time_created: 1002,
          time_updated: 1002,
          data: {
            role: "assistant",
            providerID: "anthropic",
            modelID: "claude-sonnet",
            cost: 10,
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1002 },
          } as never,
        })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(PartTable)
        .values({
          id: SessionV1.PartID.make("prt_usage_drifted") as never,
          message_id: legacyID as never,
          session_id: sessionID,
          time_created: 1003,
          time_updated: 1003,
          data: {
            type: "step-finish",
            reason: "stop",
            cost: 7,
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          } as never,
        })
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: legacyID })
      // Drift boundary: the applied Part contribution (7) is removed, not a
      // fabricated 10/12. Unknown historical aggregate drift remains visible.
      expect((yield* SessionUsageProjection.readOn(db, sessionID))?.totalCost).toBe(5)
    }),
  )

  it.live("H: uncertified message-only removal reconciles instead of subtract-guessing (S=0)", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const legacyID = SessionV1.MessageID.make("msg_usage_uncertified_zero")
      yield* db
        .insert(MessageTable)
        .values({
          id: legacyID as never,
          session_id: sessionID,
          time_created: 1002,
          time_updated: 1002,
          data: {
            role: "assistant",
            providerID: "anthropic",
            modelID: "claude-sonnet",
            cost: 5,
            tokens: { input: 30, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1002 },
          } as never,
        })
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: legacyID })
      const row = yield* db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(row).toEqual({ cost: 0, input: 0 })
    }),
  )

  it.live("I: uncertified message-only removal reconciles instead of subtract-guessing (S=5)", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const legacyID = SessionV1.MessageID.make("msg_usage_uncertified_five")
      yield* db
        .update(SessionTable)
        .set({ cost: 5, tokens_input: 30 })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(MessageTable)
        .values({
          id: legacyID as never,
          session_id: sessionID,
          time_created: 1002,
          time_updated: 1002,
          data: {
            role: "assistant",
            providerID: "anthropic",
            modelID: "claude-sonnet",
            cost: 5,
            tokens: { input: 30, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1002 },
          } as never,
        })
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: legacyID })
      const row = yield* db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(row).toEqual({ cost: 0, input: 0 })
    }),
  )

  it.live("J: uncertified removal preserves certified surviving ledgers exactly", () =>
    Effect.gen(function* () {
      const { db, events } = yield* seed
      const legacyID = SessionV1.MessageID.make("msg_usage_uncertified_mixed")
      const certified = assistant("msg_usage_certified_survivor", 1003)
      yield* db
        .insert(MessageTable)
        .values({
          id: legacyID as never,
          session_id: sessionID,
          time_created: 1002,
          time_updated: 1002,
          data: {
            role: "assistant",
            providerID: "anthropic",
            modelID: "claude-sonnet",
            cost: 5,
            tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1002 },
          } as never,
        })
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: certified })
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1004,
        part: step("prt_usage_certified_survivor", certified.id, 7, 20),
      })
      yield* db
        .update(SessionTable)
        .set({ cost: 12, tokens_input: 30 })
        .where(eq(SessionTable.id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: legacyID })
      const row = yield* db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      expect(row).toEqual({ cost: 7, input: 20 })
    }),
  )
})
