import { afterEach, describe, expect } from "bun:test"
import { randomUUID } from "node:crypto"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { TaskFeedback } from "@opencode-ai/core/session/task-feedback"
import { SessionMetadataOwnership } from "@opencode-ai/core/session/metadata-ownership"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { eq } from "drizzle-orm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Project } from "@/project/project"
import { Question } from "@/question"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import { Usage } from "@/usage/usage"
import { Session } from "@/session/session"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { MessageID, SessionID } from "@/session/schema"
import { Tool } from "@/tool/tool"
import { SessionTool } from "@/tool/session"
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { RuntimeFlags } from "@/effect/runtime-flags"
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

const ctx = (sessionID: SessionID, messageID: MessageID) => ({
  sessionID,
  messageID,
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [] as SessionV1.WithParts[],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

type CreateInput = Parameters<Session.Interface["create"]>[0]

const createSession = Effect.fn("SessionDeleteTest.createSession")(function* (input: CreateInput) {
  const test = yield* TestInstance
  const sessions = yield* Session.Service
  return yield* provideInstance(test.directory)(sessions.create(input))
})

/** Public Session creation strips producer-owned metadata, so stamp it like the real provisioner. */
const markSpecialAgent = Effect.fn("SessionDeleteTest.markSpecialAgent")(function* (input: {
  sessionID: SessionID
  ownerID: SessionID
}) {
  const database = yield* Database.Service
  yield* database.db
    .update(SessionTable)
    .set({
      metadata: SessionMetadataOwnership.specialAgent({
        agent: "prompt_revisor",
        ownerKind: "session",
        ownerID: String(input.ownerID),
      }),
    })
    .where(eq(SessionTable.id, input.sessionID))
    .run()
    .pipe(Effect.orDie)
})

const runDelete = Effect.fn("SessionDeleteTest.runDelete")(function* (input: {
  callerID: SessionID
  params?: Record<string, unknown>
}) {
  const test = yield* TestInstance
  const toolInfo = yield* provideInstance(test.directory)(Tool.init(yield* SessionTool))
  const result = yield* provideInstance(test.directory)(
    toolInfo.execute({ action: "delete", ...(input.params ?? {}) } as any, ctx(input.callerID, MessageID.ascending())),
  )
  return { result, output: JSON.parse(result.output) as { deleted: boolean; sessionId: string; title: string; deletedChildren: number } }
})

const deleteMessage = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "")

describe("session tool delete action", () => {
  it.instance("Dreamer capped Session search preserves ranked evidence under a full native output budget", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const caller = yield* createSession({ title: "Dreamer historical AX caller" })
      const { db } = yield* Database.Service
      const original = yield* db.select().from(SessionTable).where(eq(SessionTable.id, caller.id)).get()
      expect(original).toBeDefined()
      if (!original) return

      // Real local SQL rows whose title projections exceed 48 KiB across
      // Session summaries and title matches. Force Dreamer's 20-hit policy
      // from a requested 100, then exercise the actual native Session leaf.
      const suffix = randomUUID().slice(0, 8)
      yield* db.insert(SessionTable).values(Array.from({ length: 30 }, (_, i) => ({
        ...original,
        id: SessionID.make(`ses_ax_dreamer_search_${suffix}_${i}`),
        slug: `ax-dreamer-search-${suffix}-${i}`,
        title: `dreamerindexoverflow ${"historical evidence ".repeat(145)} ${i}`,
        time_created: 1000 + i,
        time_updated: 1000 + i,
      }))).run().pipe(Effect.orDie)

      const tool = yield* provideInstance(test.directory)(Tool.init(yield* SessionTool))
      const result = yield* provideInstance(test.directory)(tool.execute({
        action: "search", scope: "project", query: "dreamerindexoverflow", limit: 100,
      } as any, { ...ctx(caller.id, MessageID.ascending()), agent: "dreamer" }))
      const body = JSON.parse(result.output) as {
        status?: string
        limitCapped?: boolean
        effectiveLimit?: number
        sessions?: Array<{ sessionId: string }>
        projection?: { status: string; available: { titles: number }; delivered: { titles: number } }
      }
      expect(body.status).not.toBe("budget-exhausted")
      expect(body).toMatchObject({ limitCapped: true, effectiveLimit: 20 })
      expect(body.sessions!.length).toBeGreaterThan(0)
      expect(body.sessions!.length).toBeLessThanOrEqual(20)
      expect(body.projection).toMatchObject({ status: "byte-capped", available: { titles: 20 } })
      expect(body.projection!.delivered.titles).toBeLessThan(20)
      expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(48 * 1024)
      expect(result.metadata).toMatchObject({ limitCapped: true, truncated: true })
    }),
  )

  it.instance("Dreamer caps broad discovery requests and marks historical status as unobserved", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const caller = yield* createSession({ title: "Dreamer discovery" })
      const other = yield* createSession({ title: "Historical decision" })
      const tool = yield* provideInstance(test.directory)(Tool.init(yield* SessionTool))
      const context = { ...ctx(caller.id, MessageID.ascending()), agent: "dreamer" }
      const listed = yield* provideInstance(test.directory)(tool.execute({
        action: "list", scope: "project", limit: 100,
      } as any, context))
      expect(JSON.parse(listed.output)).toMatchObject({ limitCapped: true, effectiveLimit: 20 })
      const found = yield* provideInstance(test.directory)(tool.execute({
        action: "search", scope: "project", query: "Historical decision", limit: 100,
      } as any, context))
      expect(JSON.parse(found.output)).toMatchObject({ limitCapped: true, effectiveLimit: 20 })
      const historical = yield* provideInstance(test.directory)(tool.execute({
        action: "get", sessionId: other.id,
      } as any, context))
      expect(JSON.parse(historical.output).session).toMatchObject({ id: other.id, status: "unobserved" })
    }),
  )

  it.instance("Dreamer rejects bulk live-status fanout and waiting through the real Session leaf", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const caller = yield* createSession({ title: "Dreamer bounded inspection" })
      const target = yield* createSession({ title: "Existing historical Session" })
      const tool = yield* provideInstance(test.directory)(Tool.init(yield* SessionTool))
      const context = { ...ctx(caller.id, MessageID.ascending()), agent: "dreamer" }
      for (const params of [
        { action: "list", scope: "project", withStatus: true },
        { action: "status", sessionId: target.id },
        { action: "messages", sessionId: target.id, wait: true },
      ] as const) {
        const denied = yield* provideInstance(test.directory)(tool.execute(params as any, context)).pipe(Effect.exit)
        expect(Exit.isFailure(denied)).toBe(true)
        if (Exit.isFailure(denied)) expect(Cause.pretty(denied.cause)).toContain("Dreamer may only inspect")
      }
    }),
  )

  it.instance("Dreamer cannot delete a Session despite direct leaf invocation", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const caller = yield* createSession({ title: "Dreamer caller" })
      const target = yield* createSession({ title: "Preserve target" })
      const tool = yield* provideInstance(test.directory)(Tool.init(yield* SessionTool))
      const context = { ...ctx(caller.id, MessageID.ascending()), agent: "dreamer" }
      const exit = yield* provideInstance(test.directory)(
        tool.execute({ action: "delete", sessionId: String(target.id) } as any, context),
      ).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(deleteMessage(exit)).toContain("Dreamer may only inspect")
      const preserved = yield* provideInstance(test.directory)((yield* Session.Service).get(target.id))
      expect(preserved.id).toBe(target.id)
    }),
  )
  it.instance("Dreamer refuses global search, index repair, and non-inspection Session actions", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const caller = yield* createSession({ title: "Read-only Dreamer" })
      const tool = yield* provideInstance(test.directory)(Tool.init(yield* SessionTool))
      const context = { ...ctx(caller.id, MessageID.ascending()), agent: "dreamer" }
      for (const params of [
        { action: "search", query: "prior decisions", scope: "global" },
        { action: "search", query: "prior decisions", scope: "project", repairIndex: true },
        { action: "children" },
        { action: "oxp" },
      ]) {
        const exit = yield* provideInstance(test.directory)(tool.execute(params as any, context)).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(deleteMessage(exit)).toContain("Dreamer may only inspect")
      }
    }),
  )
  it.instance("deletes a session and reports its direct children", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const caller = yield* createSession({ title: "Caller" })
      const parent = yield* createSession({ title: "Old parent" })
      const child = yield* createSession({ title: "Old child", parentID: parent.id })

      const { result, output } = yield* runDelete({ callerID: caller.id, params: { sessionId: String(parent.id) } })
      expect(result.title).toBe("Delete session")
      expect(result.metadata).toMatchObject({ action: "delete", sessionId: parent.id, count: 1 })
      expect(output).toMatchObject({ deleted: true, sessionId: parent.id, title: "Old parent", deletedChildren: 1 })

      const sessions = yield* Session.Service
      for (const id of [parent.id, child.id]) {
        const gone = yield* Effect.exit(provideInstance(test.directory)(sessions.get(id)))
        expect(Exit.isFailure(gone)).toBe(true)
      }
      const survivor = yield* provideInstance(test.directory)(sessions.get(caller.id))
      expect(survivor.id).toBe(caller.id)
    }),
  )

  it.instance("deleting a launch session cancels its project-owned background job", () =>
    Effect.gen(function* () {
      const caller = yield* createSession({ title: "Caller" })
      const launcher = yield* createSession({ title: "Launcher" })
      const jobs = yield* BackgroundJob.Service
      const owned = yield* jobs.start({
        id: `job_launcher_${process.pid}`,
        type: "shell",
        title: "launcher-owned shell",
        metadata: { ownerSessionID: String(launcher.id) },
        run: Effect.never,
      })
      const unrelated = yield* jobs.start({
        id: `job_unrelated_${process.pid}`,
        type: "shell",
        title: "unrelated shell",
        metadata: { ownerSessionID: String(caller.id) },
        run: Effect.never,
      })
      try {
        yield* runDelete({ callerID: caller.id, params: { sessionId: String(launcher.id) } })
        expect((yield* jobs.get(owned.id))?.status).toBe("cancelled")
        expect((yield* jobs.get(unrelated.id))?.status).toBe("running")
      } finally {
        yield* jobs.cancel(unrelated.id).pipe(Effect.ignore)
      }
    }),
  )

  it.instance("refuses to delete the calling session", () =>
    Effect.gen(function* () {
      const caller = yield* createSession({ title: "Caller" })
      const exit = yield* Effect.exit(runDelete({ callerID: caller.id, params: { sessionId: String(caller.id) } }))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(deleteMessage(exit)).toContain("Refusing to delete the calling session")
    }),
  )

  it.instance("refuses producer-owned sessions", () =>
    Effect.gen(function* () {
      const caller = yield* createSession({ title: "Caller" })
      const owned = yield* createSession({ title: "Special agent transcript" })
      yield* markSpecialAgent({ sessionID: owned.id, ownerID: caller.id })
      const exit = yield* Effect.exit(runDelete({ callerID: caller.id, params: { sessionId: String(owned.id) } }))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(deleteMessage(exit)).toContain("producer-owned")
    }),
  )

  it.instance("reports not found for an unknown session", () =>
    Effect.gen(function* () {
      const caller = yield* createSession({ title: "Caller" })
      const exit = yield* Effect.exit(runDelete({ callerID: caller.id, params: { sessionId: "ses_missing" } }))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(deleteMessage(exit)).toContain("Session not found")
    }),
  )

  it.instance("requires sessionId and rejects unrelated params", () =>
    Effect.gen(function* () {
      const caller = yield* createSession({ title: "Caller" })
      const missing = yield* Effect.exit(runDelete({ callerID: caller.id }))
      expect(Exit.isFailure(missing)).toBe(true)
      expect(deleteMessage(missing)).toContain("sessionId is required for delete")

      const limited = yield* Effect.exit(runDelete({ callerID: caller.id, params: { sessionId: String(caller.id), limit: 5 } }))
      expect(Exit.isFailure(limited)).toBe(true)
      expect(deleteMessage(limited)).toContain("limit is not valid for delete")
    }),
  )
})
