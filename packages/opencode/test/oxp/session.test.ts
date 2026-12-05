import { afterAll, beforeEach, describe, expect } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { randomUUID } from "crypto"
import { and, eq, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { boundedSqlitePermit } from "@opencode-ai/core/database/sqlite-acquire-timeout"
import { GoalSchema } from "@opencode-ai/core/goal/schema"
import { GoalTable } from "@opencode-ai/core/goal/sql"
import { Goal } from "@opencode-ai/schema/goal"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Global } from "@opencode-ai/core/global"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionSearch } from "@opencode-ai/core/session/search"
import { partSearchText } from "@opencode-ai/core/session/search-text"
import { MessageTable, PartTable, SessionRecoveryBudgetTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { OxpConfig } from "@/oxp/config"
import { RecoveryBudget } from "@/session/recovery-budget"
import { OxpRoot } from "@/oxp/root"
import { OxpSession } from "@/oxp/session"
import { toolResult } from "@/oxp/server"
import { OxpSessionControl } from "@/oxp/session-control"
import { testEffect } from "../lib/effect"

const suite = path.join(os.tmpdir(), `opencode-oxp-session-${randomUUID()}`)
const configDir = path.join(suite, ".config")
const stateDir = path.join(suite, ".state")
type ControlCall =
  | { action: "pause" | "resume" | "abort" | "archive" | "unarchive" | "delete"; target: OxpSessionControl.Target }
  | {
      action: "set_selection"
      target: OxpSessionControl.Target
      input: OxpSessionControl.SelectionInput
    }
  | {
      action: "steer" | "send" | "turn"
      target: OxpSessionControl.Target
      input: OxpSessionControl.PromptInput
    }
  | {
      action: "background_subagents"
      target: OxpSessionControl.Target
    }
  | {
      action: "checkpoint"
      target: OxpSessionControl.Target
      input: OxpSessionControl.CheckpointInput
    }
  | {
      action: "goal"
      target: OxpSessionControl.Target
      input: Parameters<OxpSessionControl.Interface["goal"]>[1]
    }

const controlCalls: ControlCall[] = []
let cancelTurnWait = false
let turnFailure: Error | undefined
let goalFailure: Error | undefined
let goalDefect: Error | undefined
let goalAfterRead: (() => Promise<void>) | undefined
let goalCommitThenLoseAck: ((input: Parameters<OxpSessionControl.Interface["goal"]>[1]) => Effect.Effect<never, Error>) | undefined
let supervisedTodos: Array<{ content: string; status: string; priority: string }> = []

const guarded = <A>(
  target: OxpSessionControl.Target,
  effect: Effect.Effect<A, Error>,
) =>
  Effect.tryPromise({
    try: () => target.commitGuard?.() ?? Promise.resolve(),
    catch: (cause) =>
      cause instanceof Error ? cause : new Error("test commit guard failed"),
  }).pipe(Effect.andThen(effect))

const controlLayer = Layer.succeed(
  OxpSessionControl.Service,
  OxpSessionControl.Service.of({
    pause: (target) =>
      guarded(target, Effect.sync(() => controlCalls.push({ action: "pause", target }))),
    resume: (target) =>
      guarded(target, Effect.sync(() => controlCalls.push({ action: "resume", target }))),
    abort: (target) =>
      guarded(target, Effect.sync(() => controlCalls.push({ action: "abort", target }))),
    archive: (target) =>
      guarded(target, Effect.sync(() => controlCalls.push({ action: "archive", target }))),
    unarchive: (target) =>
      guarded(target, Effect.sync(() => controlCalls.push({ action: "unarchive", target }))),
    delete: (target) =>
      guarded(target, Effect.sync(() => controlCalls.push({ action: "delete", target }))),
    setSelection: (target, input) =>
      guarded(
        target,
        Effect.sync(() => {
          controlCalls.push({ action: "set_selection", target, input })
        }),
      ),
    steer: (target, input) =>
      guarded(
        target,
        Effect.sync(() => {
          controlCalls.push({ action: "steer", target, input })
          return {
            admittedMessageID: "msg_oxp_steer",
            paused: false,
          }
        }),
      ),
    send: (target, input) =>
      guarded(
        target,
        Effect.sync(() => {
          controlCalls.push({ action: "send", target, input })
          return {
            admittedMessageID: "msg_oxp_send",
            paused: false,
          }
        }),
      ),
    turn: (target, input) =>
      guarded(
        target,
        Effect.gen(function* () {
          controlCalls.push({ action: "turn", target, input })
          if (turnFailure) return yield* Effect.fail(turnFailure)
          if (cancelTurnWait) {
            return yield* Effect.fail(
              new OxpSessionControl.WaitCancelled("msg_oxp_turn"),
            )
          }
          return {
            admittedMessageID: "msg_oxp_turn",
            paused: false,
            resultMessageID: "msg_oxp_result",
          }
        }),
      ),
    backgroundSubagents: (target) =>
      guarded(
        target,
        Effect.sync(() => {
          controlCalls.push({ action: "background_subagents", target })
          return { promoted: 2 }
        }),
      ),
    todoGet: (target) =>
      guarded(target, Effect.succeed(supervisedTodos.map((todo) => ({ ...todo })))),
    todoSet: (target, todos) =>
      guarded(
        target,
        Effect.sync(() => {
          supervisedTodos = todos.map((todo) => ({ ...todo }))
          return supervisedTodos.map((todo) => ({ ...todo }))
        }),
      ),
    checkpoint: (target, input) =>
      guarded(
        target,
        Effect.sync(() => {
          controlCalls.push({ action: "checkpoint", target, input })
          return {
            title: "checkpoint " + (input.mode ?? "list"),
            output: "<checkpoints count=\"0\" />",
            metadata: { mode: input.mode ?? "list", ok: true },
          }
        }),
      ),
    goal: (target, input) =>
      guarded(
        target,
        Effect.gen(function* () {
          controlCalls.push({ action: "goal", target, input })
          if (goalFailure) return yield* Effect.fail(goalFailure)
          if (goalDefect) return yield* Effect.die(goalDefect)
          if (goalCommitThenLoseAck && input.action === "block") {
            return yield* goalCommitThenLoseAck(input)
          }
          if (goalAfterRead && input.action === "status") yield* Effect.promise(goalAfterRead)
          return {
            action: input.action,
            goal: {
              goal: {
                id: "goal_fixture",
                projectID: "global",
                title: "Fixture",
                objective: "fixture",
                constraints: [],
                status: "active",
                revision: 1,
                createdAt: 1,
                updatedAt: 1,
              },
              criteria: [],
              steps: [],
              evidence: [],
            },
          } as any
        }),
      ),
  }),
)

const layer = AppNodeBuilder.build(
  LayerNode.group([OxpSession.node, OxpRoot.node, OxpConfig.node, Database.node]),
  [
    [Global.node, Global.layerWith({ config: configDir, state: stateDir })],
    // Per-run isolated database: the suite seeds fixed Session IDs and asserts
    // an exact inventory, so it must never share the developer app database.
    [Database.node, Database.layerFromPath(path.join(suite, "test.sqlite"))],
    [OxpSessionControl.node, controlLayer],
  ],
)
const it = testEffect(layer)

const goalAckID = Goal.ID.make("gol_oxp_ack")
const approvedID = SessionSchema.ID.make("ses_oxp_approved")
const childID = SessionSchema.ID.make("ses_oxp_child")
const outsideID = SessionSchema.ID.make("ses_oxp_outside")

beforeEach(async () => {
  controlCalls.length = 0
  cancelTurnWait = false
  turnFailure = undefined
  goalFailure = undefined
  goalDefect = undefined
  goalAfterRead = undefined
  goalCommitThenLoseAck = undefined
  supervisedTodos = []
  await fs.rm(suite, { recursive: true, force: true })
  await fs.mkdir(configDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })
})
afterAll(async () => fs.rm(suite, { recursive: true, force: true }))

const seed = (approvedDir: string, outsideDir: string) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const now = Date.now()
    yield* db
      .insert(ProjectTable)
      .values({
        id: Project.ID.global,
        worktree: AbsolutePath.make(approvedDir),
        sandboxes: [],
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    yield* db
      .insert(SessionTable)
      .values([
        {
          id: approvedID,
          project_id: Project.ID.global,
          slug: "approved",
          directory: approvedDir,
          title: "Approved Session",
          version: "test",
          model: {
            providerID: "workbuddy",
            id: "deepseek-v4.1-flash@wb-test-account",
            variant: "max",
          },
          time_created: now - 30,
          time_updated: now - 10,
        },
        {
          id: childID,
          project_id: Project.ID.global,
          parent_id: approvedID,
          slug: "child",
          directory: approvedDir,
          title: "Approved Child",
          version: "test",
          time_created: now - 20,
          time_updated: now - 5,
        },
        {
          id: outsideID,
          project_id: Project.ID.global,
          slug: "outside",
          directory: outsideDir,
          title: "Outside Session",
          version: "test",
          time_created: now - 25,
          time_updated: now,
        },
      ])
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    const messageID = SessionV1.MessageID.make("msg_oxp_supervision")
    const partID = SessionV1.PartID.make("prt_oxp_supervision")
    yield* db
      .insert(MessageTable)
      .values({
        id: messageID,
        session_id: approvedID,
        time_created: now,
        data: {
          role: "user",
          time: { created: now },
          agent: "build",
          model: { providerID: "workbuddy", modelID: "deepseek-v4.1-flash@wb-test-account" },
        } as never,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(PartTable)
      .values({
        id: partID,
        message_id: messageID,
        session_id: approvedID,
        data: { type: "text", text: "hello from supervised session", time: { start: now } } as never,
        search_text: "hello from supervised session",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

describe("OxpSession", () => {
  it.live("paginates large native Session inventories without skipping partially consumed pages", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const sessions = yield* OxpSession.Service
    const { db } = yield* Database.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    const now = Date.now()
    yield* db.insert(SessionTable).values(Array.from({ length: 130 }, (_, i) => ({
      id: SessionSchema.ID.make(`ses_oxp_native_page_${String(i).padStart(4, "0")}`),
      project_id: Project.ID.global,
      slug: `native-page-${i}`,
      directory: outsideDir,
      title: `Native pagination fixture ${i}`,
      version: "test",
      time_created: now + i,
      time_updated: now + i,
    }))).onConflictDoNothing().run().pipe(Effect.orDie)

    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "all-native" })

    const first = yield* sessions.execute({ action: "list", limit: 80 })
    const firstData = first.structured as { sessions: Array<{ id: string }>; nextCursor: string; truncated: boolean }
    expect(firstData.sessions).toHaveLength(80)
    expect(firstData.truncated).toBe(true)
    expect(firstData.nextCursor).toBeTruthy()

    const second = yield* sessions.execute({ action: "list", limit: 80, cursor: firstData.nextCursor })
    const secondData = second.structured as { sessions: Array<{ id: string }>; truncated: boolean; nextCursor?: string }
    const all = [...firstData.sessions, ...secondData.sessions].map((row) => row.id)
    expect(all).toHaveLength(133)
    expect(new Set(all).size).toBe(133)
    expect(all).toContain(outsideID)
    expect(all).toContain(approvedID)
    expect(secondData.truncated).toBe(false)
    expect(secondData.nextCursor).toBeUndefined()

    const invalid = yield* sessions.execute({ action: "list", cursor: "bad!" }).pipe(Effect.flip)
    expect(invalid._tag).toBe("OXP_INVALID_ARGUMENT")
  }))

  it.live("supervises all native Sessions independently of OXP filesystem roots, with explicit root filters and revocation", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const initiallyHidden = yield* sessions.execute({ action: "get", sessionID: outsideID }).pipe(Effect.flip)
    expect(initiallyHidden._tag).toBe("OXP_NOT_FOUND")

    yield* config.setGrant({ sessionSupervision: "all-native" })
    const listed = yield* sessions.execute({ action: "list", roots: true, limit: 10 })
    const visible = (listed.structured as { sessions: Array<{ id: string }> }).sessions.map((row) => row.id)
    expect(visible).toContain(outsideID)
    expect(visible).toContain(approvedID)

    const outside = yield* sessions.execute({ action: "get", sessionID: outsideID })
    expect((outside.structured as { location: { scope: string; path: string } }).location)
      .toEqual({ scope: "native-session", path: outsideDir })

    const found = yield* sessions.execute({ action: "search", search: "Outside Session" })
    expect((found.structured as { sessions: Array<{ sessionId: string }> }).sessions.map((row) => row.sessionId))
      .toContain(outsideID)

    const steered = yield* sessions.execute({ action: "steer", sessionID: outsideID, text: "steer existing native Session" })
    expect(steered.mutation).toEqual({ attempted: true, committed: true })
    expect(controlCalls.at(-1)).toMatchObject({ action: "steer", target: { sessionID: outsideID, directory: outsideDir } })

    const sent = yield* sessions.execute({ action: "send", sessionID: outsideID, text: "continue the same research" })
    expect(sent.mutation).toEqual({ attempted: true, committed: true })
    expect(controlCalls.at(-1)).toMatchObject({ action: "send", target: { sessionID: outsideID, directory: outsideDir } })

    const explicitRootDenied = yield* sessions.execute({ action: "get", sessionID: outsideID, rootID: root.id }).pipe(Effect.flip)
    expect(explicitRootDenied._tag).toBe("OXP_NOT_FOUND")

    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    const revoked = yield* sessions.execute({ action: "get", sessionID: outsideID }).pipe(Effect.flip)
    expect(revoked._tag).toBe("OXP_NOT_FOUND")
    const approved = yield* sessions.execute({ action: "get", sessionID: approvedID })
    expect((approved.structured as { id: string }).id).toBe(approvedID)
  }))

  it.live("projects missing native runtime services without erasing the actionable dependency", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    turnFailure = new Error("Service not found: @opencode/core/OfxpPeer")

    const error = yield* sessions.execute({
      action: "turn",
      sessionID: approvedID,
      rootID: root.id,
      text: "exercise dependency projection",
    }).pipe(Effect.flip)

    expect(error._tag).toBe("OXP_DEPENDENCY_UNAVAILABLE")
    expect(error.detail).toContain("@opencode/core/OfxpPeer")
    expect(error.metadata).toMatchObject({
      dependency: "@opencode/core/OfxpPeer",
      nativeError: "Error",
    })
  }))

  it.live("distinguishes Goal validation, SQLite contention and uncertain control outcomes from missing dependencies", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const call = (goal: Parameters<OxpSessionControl.Interface["goal"]>[1]) =>
      sessions.execute({ action: "goal", sessionID: approvedID, rootID: root.id, goal }).pipe(Effect.flip)

    // GoalAgent.focused() returns exactly this tagged validation error when no Goal is focused.
    // An absent Goal is not an absent native runtime service or a retryable dependency outage.
    goalFailure = new GoalSchema.ValidationError({ reason: "this Session has no focused Goal" })
    const missingGoal = yield* call({ action: "status" })
    expect(missingGoal._tag).toBe("OXP_INVALID_ARGUMENT")
    expect(missingGoal.detail).toContain("no focused Goal")

    goalFailure = new GoalSchema.NotFoundError({ goalID: Goal.ID.make("gol_missing") })
    const notFound = yield* call({ action: "status" })
    expect(notFound._tag).toBe("OXP_NOT_FOUND")
    expect(notFound.metadata).toMatchObject({ goalID: "gol_missing" })

    goalFailure = new GoalSchema.InvalidTransitionError({
      goalID: Goal.ID.make("gol_fixture"),
      status: "paused",
      action: "block",
    })
    const invalidTransition = yield* call({ action: "block", blocker: "Cannot block a paused Goal" })
    expect(invalidTransition._tag).toBe("OXP_CONFLICT")
    expect(invalidTransition.metadata).toMatchObject({ goalID: "gol_fixture", status: "paused", action: "block" })

    // Native SQLite uses the existing Core busy classifier; a writer lock must not be
    // misreported as a missing service, or automatically replay a mutation.
    goalFailure = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
    const busy = yield* call({ action: "status" })
    expect(busy._tag).toBe("OXP_BUSY")
    expect(busy.metadata).toMatchObject({ sqliteCode: "SQLITE_BUSY" })

    // Preserve the distinction between an unexpected fault on a read and
    // an uncertain acknowledgment AFTER a mutating native control callback.
    goalFailure = new Error("private native failure context must not leak")
    const internal = yield* call({ action: "status" })
    expect(internal._tag).toBe("OXP_INTERNAL")
    expect(internal.detail).not.toContain("private native failure context")

    const uncertain = yield* call({ action: "block", blocker: "still blocked" })
    expect(uncertain._tag).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
    expect(uncertain.metadata).toMatchObject({ outcomeUnknown: true })
    expect(uncertain.detail).not.toContain("private native failure context")
  }))

  it.live("directs host-owned delegated Sessions to openfork_worker instead of retrying Session control", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    turnFailure = new OxpSessionControl.HostOwned(
      String(approvedID),
      String(approvedID),
      "delegated_worker",
    )

    const error = yield* sessions.execute({
      action: "turn",
      sessionID: approvedID,
      rootID: root.id,
      text: "wrong control surface",
    }).pipe(Effect.flip)

    expect(error._tag).toBe("OXP_CONFLICT")
    expect(error.detail).toContain("openfork_worker continue")
    expect(error.metadata).toMatchObject({
      sessionID: approvedID,
      ownerKind: "delegated_worker",
      ownerSurface: "openfork_worker",
    })
  }))

  it.live("supervises checkpoint reads and independently gates restore commits on OXP write authority", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const listed = yield* sessions.execute({
      action: "checkpoint",
      sessionID: approvedID,
      rootID: root.id,
      checkpoint: { mode: "list" },
    })
    expect(listed.output).toContain("checkpoints")
    expect(controlCalls.at(-1)).toMatchObject({ action: "checkpoint", input: { mode: "list" } })

    const denied = yield* sessions.execute({
      action: "checkpoint",
      sessionID: approvedID,
      rootID: root.id,
      checkpoint: { mode: "restore", checkpointID: "cp_fixture", dryRun: false, confirm: "RESTORE_CHECKPOINT" },
    }).pipe(Effect.flip)
    expect(denied._tag).toBe("OXP_AUTH_DENIED")

    yield* config.setGrant({ write: true })
    const restored = yield* sessions.execute({
      action: "checkpoint",
      sessionID: approvedID,
      rootID: root.id,
      checkpoint: { mode: "restore", checkpointID: "cp_fixture", dryRun: false, confirm: "RESTORE_CHECKPOINT" },
    })
    expect(restored.mutation).toEqual({ attempted: true, committed: true })
  }))

  it.live("routes Goal operations only through an explicitly supervised existing Session", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const status = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "status" },
    })
    expect(status.structured).toMatchObject({ sessionID: approvedID, action: "status" })
    expect(controlCalls.at(-1)).toMatchObject({ action: "goal", input: { action: "status" } })

    yield* config.setGrant({ sessionSupervision: "none" })
    const unauthorizedResume = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "resume", expectedRevision: 1 },
    }).pipe(Effect.flip)
    expect(unauthorizedResume._tag).toBe("OXP_AUTH_DENIED")
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    goalFailure = new OxpSessionControl.GoalRevisionConflict("goal_fixture", 4, 7)
    const conflict = yield* sessions
      .execute({
        action: "goal",
        sessionID: approvedID,
        rootID: root.id,
        goal: { action: "request_verification", expectedRevision: 4 },
      })
      .pipe(Effect.flip)
    expect(conflict._tag).toBe("OXP_CONFLICT")
    expect(conflict.metadata).toMatchObject({
      goalID: "goal_fixture",
      expectedRevision: 4,
      actualRevision: 7,
    })
    goalFailure = undefined

    const requested = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "request_verification", expectedRevision: 1 },
    })
    expect(requested.structured).toMatchObject({
      sessionID: approvedID,
      action: "request_verification",
      verificationDispatch: "scheduled",
    })

    const hidden = yield* sessions.execute({
      action: "goal",
      sessionID: outsideID,
      rootID: root.id,
      goal: { action: "status" },
    }).pipe(Effect.flip)
    expect(hidden._tag).toBe("OXP_NOT_FOUND")
  }))

  it.live("native Goal.block carries a true Session owner epoch and maps writer-owner drift as revoked, not missing dependency", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    const corrected = yield* sessions.execute({
      action: "goal", sessionID: approvedID, rootID: root.id,
      goal: { action: "block", expectedRevision: 1, blocker: "Release remains blocked" },
    })
    expect(corrected.mutation).toEqual({ attempted: true, committed: true })
    const control = controlCalls.at(-1)
    expect(control?.action).toBe("goal")
    if (control?.action === "goal") {
      const owner = control.target.goalExpectedOwner
      expect(owner).toMatchObject({
        sessionID: approvedID,
        directory: approvedDir,
      })
      expect(typeof owner?.createdAt).toBe("number")
      expect(owner?.projectID).toBeDefined()
    }
    goalFailure = new GoalSchema.OwnerChangedError({ sessionID: approvedID })
    const refused = yield* sessions.execute({
      action: "goal", sessionID: approvedID, rootID: root.id,
      goal: { action: "block", expectedRevision: 1, blocker: "Must be refused" },
    }).pipe(Effect.flip)
    expect(refused._tag).toBe("OXP_AUTH_REVOKED")
    expect(refused.metadata).toMatchObject({ causeClass: "native-goal-owner-changed" })
    goalFailure = undefined
    const status = yield* sessions.execute({
      action: "goal", sessionID: approvedID, rootID: root.id,
      goal: { action: "status" },
    })
    expect(status.structured).toMatchObject({ sessionID: approvedID, action: "status" })
    const statusControl = controlCalls.at(-1)
    if (statusControl?.action === "goal") expect(statusControl.target.goalExpectedOwner).toBeUndefined()
  }))

  it.live("Goal status refuses egress after native Session moves without any grant change", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const { db } = yield* Database.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    // Preserve the original grant unchanged: the Tier-3 status consumer read
    // the old Session while an independent native owner rehomed it before
    // egress. A grant revalidate alone cannot prove the Session still owns
    // the original approved path, even if the grant itself remains valid.
    goalAfterRead = () => Effect.runPromise(
      db.update(SessionTable)
        .set({ directory: outsideDir })
        .where(eq(SessionTable.id, approvedID))
        .run(),
    ).then(() => {})
    const denied = yield* sessions.execute({
      action: "goal", sessionID: approvedID, rootID: root.id,
      goal: { action: "status" },
    }).pipe(Effect.flip)
    expect(denied._tag).toBe("OXP_AUTH_REVOKED")
    expect(JSON.stringify(denied)).not.toContain("goal_fixture")
    expect(controlCalls.filter((call) => call.action === "goal")).toHaveLength(1)
    const rehomed = yield* db.select({ directory: SessionTable.directory })
      .from(SessionTable).where(eq(SessionTable.id, approvedID)).get()
    expect(rehomed?.directory).toBe(outsideDir)
  }))

  it.live("Goal status egress rejects same-root Session rehome and creation-epoch replacement, not only grant revocation", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const { db } = yield* Database.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    const movedDir = path.join(approvedDir, "relocated")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
      fs.mkdir(movedDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    const original = yield* db.select({ createdAt: SessionTable.time_created })
      .from(SessionTable).where(eq(SessionTable.id, approvedID)).get()
    expect(original).toBeDefined()

    const call = () => sessions.execute({
      action: "goal", sessionID: approvedID, rootID: root.id,
      goal: { action: "status" },
    }).pipe(Effect.flip)

    // The new location is STILL inside the SAME approved root. An OXP
    // grant check without the actual Session row epoch check would pass.
    goalAfterRead = () => Effect.runPromise(
      db.update(SessionTable).set({ directory: movedDir })
        .where(eq(SessionTable.id, approvedID)).run(),
    ).then(() => {})
    const rehomed = yield* call()
    expect(rehomed._tag).toBe("OXP_AUTH_REVOKED")
    expect(JSON.stringify(rehomed)).not.toContain("goal_fixture")

    // Restore the original approved location. Now a recreated Session's
    // creation epoch changes without any root/path grant change at all.
    yield* db.update(SessionTable).set({ directory: approvedDir })
      .where(eq(SessionTable.id, approvedID)).run()
    goalAfterRead = () => Effect.runPromise(
      db.update(SessionTable).set({ time_created: original!.createdAt + 1 })
        .where(eq(SessionTable.id, approvedID)).run(),
    ).then(() => {})
    const replaced = yield* call()
    expect(replaced._tag).toBe("OXP_AUTH_REVOKED")
    expect(JSON.stringify(replaced)).not.toContain("goal_fixture")
    expect(controlCalls.filter((c) => c.action === "goal")).toHaveLength(2)
  }))

  it.live("revoking native Goal status supervision during Tier-3 read suppresses sensitive Goal egress", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    goalAfterRead = () => Effect.runPromise(config.setGrant({ sessionSupervision: "none" })).then(() => {})
    const denied = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "status" },
    }).pipe(Effect.flip)
    expect(denied._tag).toBe("OXP_AUTH_REVOKED")
    expect(JSON.stringify(denied)).not.toContain("goal_fixture")
    expect(controlCalls.filter((call) => call.action === "goal")).toHaveLength(1)
  }))

  it.live("does not leak native Goal SQL defects or falsely classify them as missing dependencies", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    goalDefect = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })
    const mutation = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "block", blocker: "Needs an external decision", expectedRevision: 1 },
    }).pipe(Effect.flip)
    expect(mutation._tag).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
    expect(mutation.metadata).toMatchObject({ outcomeUnknown: true, sqliteCode: "SQLITE_BUSY" })

    const read = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "status" },
    }).pipe(Effect.flip)
    expect(read._tag).toBe("OXP_BUSY")
    expect(read.metadata).toMatchObject({ sqliteCode: "SQLITE_BUSY" })

    goalDefect = new Error("impossible invariant in native Goal SQL")
    const internal = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "status" },
    }).pipe(Effect.flip)
    expect(internal._tag).toBe("OXP_INTERNAL")
    expect(JSON.stringify(internal)).not.toContain("impossible invariant")
  }))

  it.live("preserves SQLite cause classification across a native V1 runPromise FiberFailure", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    // Effect.runPromise wraps a Core Goal Effect.die(SqlError) in the same
    // FiberFailure object handled by the real V1 runtime bridge.
    const wrapped = yield* Effect.promise(() =>
      Effect.runPromise(
        Effect.die(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })),
      ).then(
        () => new Error("expected a failing native Effect"),
        (cause: unknown) => cause instanceof Error ? cause : new Error("unreadable native failure"),
      ),
    )
    goalFailure = wrapped

    const mutation = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "block", blocker: "Needs external approval", expectedRevision: 1 },
    }).pipe(Effect.flip)
    expect(mutation._tag).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
    expect(mutation.metadata).toMatchObject({ outcomeUnknown: true, sqliteCode: "SQLITE_BUSY" })

    const read = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "status" },
    }).pipe(Effect.flip)
    expect(read._tag).toBe("OXP_BUSY")
    expect(read.metadata).toMatchObject({ sqliteCode: "SQLITE_BUSY" })

    // The native permit deadline is a SqlError(reason.operation="acquire"),
    // not SQLITE_BUSY. V1 runPromise wraps it as FiberFailure before OXP sees it.
    const permitFailure = yield* Effect.promise(() =>
      Effect.runPromise(boundedSqlitePermit(Effect.never, 2)).then(
        () => new Error("expected expired SQLite permit"),
        (cause: unknown) => cause instanceof Error ? cause : new Error("unreadable native permit failure"),
      ),
    )
    goalFailure = permitFailure
    const expiredRead = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "status" },
    }).pipe(Effect.flip)
    expect(expiredRead._tag).toBe("OXP_BUSY")
    expect(expiredRead.metadata).toMatchObject({ causeClass: "sqlite-permit-timeout" })

    const expiredMutation = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "block", blocker: "Needs external approval", expectedRevision: 1 },
    }).pipe(Effect.flip)
    expect(expiredMutation._tag).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
    expect(expiredMutation.metadata).toMatchObject({
      outcomeUnknown: true,
      causeClass: "sqlite-permit-timeout",
    })
  }))

  it.live("keeps a real committed native Goal blocker correction ambiguous after its terminal ACK is lost", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const { db } = yield* Database.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    yield* db.insert(GoalTable).values({
      id: goalAckID,
      project_id: Project.ID.global,
      title: "Disposable blocked Goal ACK probe",
      objective: "Correct blocker without releasing",
      status: "blocked",
      revision: 1,
      blocker: "original blocker",
    }).run().pipe(Effect.orDie)

    goalCommitThenLoseAck = (input) => Effect.gen(function* () {
      // The native SQL writer is already provided to this test's legitimate
      // Session scope. Do not resolve another Database service inside the
      // injected Tier-3 port: that would create an unbound ambient dependency.
      const updated = yield* db.transaction(
        (tx) => tx.update(GoalTable)
          .set({
            status: "blocked",
            blocker: input.blocker!,
            revision: sql`${GoalTable.revision} + 1`,
          })
          .where(and(
            eq(GoalTable.id, goalAckID),
            eq(GoalTable.revision, input.expectedRevision ?? -1),
          ))
          .returning({ revision: GoalTable.revision })
          .get(),
        { behavior: "immediate" },
      ).pipe(Effect.orDie)
      if (!updated) {
        return yield* Effect.fail(new OxpSessionControl.GoalRevisionConflict(
          goalAckID, input.expectedRevision ?? -1, 2,
        ))
      }
      return yield* Effect.die(new Error("OXP Goal terminal response vanished after SQL COMMIT"))
    })
    const ambiguous = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "block", blocker: "corrected without release", expectedRevision: 1 },
    }).pipe(Effect.flip)
    expect(ambiguous._tag).toBe("OXP_AMBIGUOUS_EXTERNAL_RESULT")
    expect(ambiguous.metadata).toMatchObject({ outcomeUnknown: true })

    // Read authoritative SQL state after the uncertain response, BEFORE any
    // explicit second request. The adapter does not automatically redispatch.
    const current = yield* db.select().from(GoalTable).where(eq(GoalTable.id, goalAckID)).get().pipe(Effect.orDie)
    expect(current).toMatchObject({
      status: "blocked",
      revision: 2,
      blocker: "corrected without release",
    })
    expect(controlCalls.filter((call) => call.action === "goal")).toHaveLength(1)

    // A separately initiated, stale expectedRevision attempt is refused by
    // the real native SQL CAS; no second blocker correction can be committed.
    const stale = yield* sessions.execute({
      action: "goal",
      sessionID: approvedID,
      rootID: root.id,
      goal: { action: "block", blocker: "must not overwrite", expectedRevision: 1 },
    }).pipe(Effect.flip)
    expect(stale._tag).toBe("OXP_CONFLICT")
    const after = yield* db.select().from(GoalTable).where(eq(GoalTable.id, goalAckID)).get().pipe(Effect.orDie)
    expect(after).toMatchObject({
      status: "blocked",
      revision: 2,
      blocker: "corrected without release",
    })
  }))

  it.live("reads and replaces todo state only through an explicitly supervised real Session", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([fs.mkdir(approvedDir), fs.mkdir(outsideDir)]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const empty = yield* sessions.execute({ action: "todo_get", sessionID: approvedID, rootID: root.id })
    expect(empty.structured).toEqual({ sessionID: approvedID, todos: [] })

    const todos = [
      { content: "prove OXP parity", status: "in_progress", priority: "high" },
      { content: "run regressions", status: "pending", priority: "medium" },
    ]
    const updated = yield* sessions.execute({ action: "todo_set", sessionID: approvedID, rootID: root.id, todos })
    expect(updated.structured).toEqual({ sessionID: approvedID, todos })
    expect(updated.mutation).toEqual({ attempted: true, committed: true })

    const hidden = yield* sessions.execute({ action: "todo_get", sessionID: outsideID, rootID: root.id }).pipe(Effect.flip)
    expect(hidden._tag).toBe("OXP_NOT_FOUND")
  }))

  it.live("keeps durable list/get/messages/children bootstrap-free and filters every row through approved-root supervision", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const listed = yield* sessions.execute({ action: "list", roots: true })
    const listData = listed.structured as { temporal: Record<string, unknown>; sessions: Array<any> }
    expect(listData.temporal).toMatchObject({
      retrievedAt: expect.any(Number),
      retrievedAtIso: expect.any(String),
      order: "session_record_updated_desc",
      updatedAtBasis: "session_record",
    })
    expect(listData.sessions.map((item) => item.id)).toEqual([approvedID])
    expect(JSON.stringify(listed)).not.toContain(approvedDir)
    expect(JSON.stringify(listed)).not.toContain(outsideDir)
    expect(listData.sessions[0]?.location).toEqual({ rootID: root.id, path: "/" + root.alias })
    expect(listData.sessions[0]).toMatchObject({
      createdAtIso: expect.any(String),
      updatedAtIso: expect.any(String),
      updatedAtBasis: "session_record",
      updatedAgeMs: expect.any(Number),
      observedAt: expect.any(Number),
      observedAtIso: expect.any(String),
    })
    expect(listData.sessions[0]?.model).toMatchObject({
      providerID: "workbuddy",
      modelID: "deepseek-v4.1-flash",
      accountID: "wb-test-account",
      variant: "max",
    })

    const got = yield* sessions.execute({ action: "get", sessionID: approvedID })
    expect(JSON.stringify(got)).not.toContain(approvedDir)
    const messages = yield* sessions.execute({ action: "messages", sessionID: approvedID })
    expect(messages.output).toContain("hello from supervised session")
    expect(messages.output).toContain('"owner":"user"')
    expect((messages.structured as any).temporal).toMatchObject({
      retrievedAt: expect.any(Number),
      retrievedAtIso: expect.any(String),
      order: "oldest_to_newest",
      pagingDirection: "toward_older_messages",
    })
    expect((messages.structured as any).messages[0]).toMatchObject({
      createdAtIso: expect.any(String),
      ageMs: expect.any(Number),
    })
    const children = yield* sessions.execute({ action: "children", sessionID: approvedID })
    expect((children.structured as any).temporal).toMatchObject({
      retrievedAt: expect.any(Number),
      retrievedAtIso: expect.any(String),
      order: "session_record_updated_desc",
    })
    expect((children.structured as { sessions: Array<any> }).sessions.map((item) => item.id)).toEqual([childID])

    const { db } = yield* Database.Service
    const older = Array.from({ length: 6 }, (_, i) => SessionSchema.ID.make("ses_oxp_child_page_" + i))
    const hiddenChild = SessionSchema.ID.make("ses_oxp_secret_child_page")
    const now = Date.now()
    yield* db.insert(SessionTable).values([
      ...older.map((id, i) => ({
        id, project_id: Project.ID.global, parent_id: approvedID,
        directory: approvedDir, title: "Approved paged child " + i,
        slug: "oxp-child-" + i, version: "test",
        time_created: now - 1_000 - i, time_updated: now - 2_000 - i,
      })),
      {
        id: hiddenChild, project_id: Project.ID.global, parent_id: approvedID,
        directory: outsideDir, title: "HIDDEN-OXP-CHILD",
        slug: "hidden-oxp-child", version: "test",
        time_created: now - 5, time_updated: now + 1_000,
      },
    ]).run().pipe(Effect.orDie)

    const seen: string[] = []
    let cursor: string | undefined
    let firstCursor: string | undefined
    for (let n = 0; n < 10; n++) {
      const page = yield* sessions.execute({
        action: "children", sessionID: approvedID, limit: 2,
        order: "created", ...(cursor ? { cursor } : {}),
      })
      const result = page.structured as {
        sessions: Array<{ id: string }>; nextCursor?: string; truncated: boolean
        temporal: { order: string }
      }
      expect(result.temporal.order).toBe("session_created_desc")
      expect(page.output).not.toContain(String(hiddenChild))
      expect(page.output).not.toContain("HIDDEN-OXP-CHILD")
      seen.push(...result.sessions.map((row) => row.id))
      if (!result.nextCursor) {
        expect(result.truncated).toBe(false)
        break
      }
      if (n === 0) {
        firstCursor = result.nextCursor
        // A not-yet-seen worker updates between pages.
        yield* db.update(SessionTable).set({ time_updated: now + 10_000 })
          .where(eq(SessionTable.id, older[5]!)).run().pipe(Effect.orDie)
      }
      cursor = result.nextCursor
    }
    expect(new Set(seen).size).toBe(7)
    expect(seen.slice().sort()).toEqual([String(childID), ...older.map(String)].sort())
    const wrongOrder = yield* sessions.execute({
      action: "children", sessionID: approvedID, limit: 2, order: "recent", cursor: firstCursor,
    }).pipe(Effect.flip)
    expect(wrongOrder._tag).toBe("OXP_INVALID_ARGUMENT")
    expect(JSON.stringify(wrongOrder)).not.toContain(String(hiddenChild))
    const wrongRoot = yield* sessions.execute({
      action: "children", sessionID: approvedID, limit: 2,
      order: "created", rootID: root.id, cursor: firstCursor,
    }).pipe(Effect.flip)
    expect(wrongRoot._tag).toBe("OXP_INVALID_ARGUMENT")
    const invalidOrdering = yield* sessions.execute({
      action: "list", order: "created", limit: 2,
    }).pipe(Effect.flip)
    expect(invalidOrdering._tag).toBe("OXP_INVALID_ARGUMENT")

    const selected = yield* sessions.execute({ action: "selection", sessionID: approvedID })
    expect(selected.structured).toMatchObject({
      sessionID: approvedID,
      model: {
        providerID: "workbuddy",
        modelID: "deepseek-v4.1-flash",
        accountID: "wb-test-account",
        variant: "max",
      },
    })

    // All five operations above are Tier 0/1 reads. A regression that enters
    // InstanceStore/SessionPrompt would hit this counter through the host port.
    expect(controlCalls).toEqual([])
  }))

  it.live("scopes Session search before FTS ranking and never leaks unauthorized native paths", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const { db } = yield* Database.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const toolMessageID = SessionV1.MessageID.make("msg_oxp_search_tool")
    yield* db
      .insert(MessageTable)
      .values({
        id: toolMessageID,
        session_id: approvedID,
        time_created: Date.now(),
        data: { role: "assistant", time: { created: Date.now() } } as never,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const toolPart = SessionV1.ToolPart.make({
      id: SessionV1.PartID.make("prt_oxp_search_tool"),
      sessionID: approvedID,
      messageID: toolMessageID,
      type: "tool",
      callID: "call_oxp_search_read",
      tool: "read",
      state: {
        status: "completed",
        input: { path: "needle.txt" },
        output: "ok",
        title: "read",
        metadata: {},
        time: { start: Date.now(), end: Date.now() + 1 },
      },
    })
    const { id: toolPartID, messageID: _, sessionID: __, ...toolData } = toolPart
    yield* db
      .insert(PartTable)
      .values({
        id: toolPartID,
        message_id: toolMessageID,
        session_id: approvedID,
        time_created: Date.now(),
        data: toolData as never,
        search_text: partSearchText(toolPart),
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    // This fixture writes PartTable directly, bypassing SessionProjector.
    yield* SessionSearch.repairChunk(db, { maxRows: 64 })

    const outsideMessage = SessionV1.MessageID.make("msg_oxp_outside_rank")
    yield* db
      .insert(MessageTable)
      .values({
        id: outsideMessage,
        session_id: outsideID,
        time_created: Date.now() + 1_000,
        data: { role: "user", time: { created: Date.now() + 1_000 } } as never,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(PartTable)
      .values({
        id: SessionV1.PartID.make("prt_oxp_outside_rank"),
        message_id: outsideMessage,
        session_id: outsideID,
        time_created: Date.now() + 1_000,
        data: {
          type: "text",
          text: "supervised supervised supervised supervised supervised session",
          time: { start: Date.now() + 1_000 },
        } as never,
        search_text: "supervised supervised supervised supervised supervised session",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    const result = yield* sessions.execute({
      action: "search",
      rootID: root.id,
      search: "supervised",
      limit: 1,
    })
    const structured = result.structured as {
      sessions: Array<{ sessionId: string; directory: string }>
      coverage: { complete: boolean }
    }

    expect(structured.sessions.map((item) => item.sessionId)).toEqual([approvedID])
    expect(structured.sessions[0]?.directory).toBe("/" + root.alias)
    expect(result.output).not.toContain(outsideID)
    expect(result.output).not.toContain(outsideDir)
    expect(result.output).not.toContain(approvedDir)
    expect(result.mutation).toEqual({ attempted: false, committed: false })
    expect(result.metadata).toMatchObject({ count: 1, authorizedRoots: 1 })
    expect(controlCalls).toEqual([])

    const toolOnly = yield* sessions.execute({
      action: "search",
      rootID: root.id,
      search: "tool:read needle",
      limit: 1,
    })
    expect(toolOnly.mutation).toEqual({ attempted: false, committed: false })
    expect((toolOnly.structured as {
      tool?: string
      hits: { tools: Array<{ partId?: string; tool: string }> }
    })).toMatchObject({
      tool: "read",
      hits: { tools: [{ partId: "prt_oxp_search_tool", tool: "read" }] },
    })

    // Real OXP dispatcher, not just Exchange: a large authorized search must
    // preserve useful ranked hits, enforce one bounded structured/text result,
    // and continue to exclude a stronger matching row from an ungranted root.
    yield* db.insert(SessionTable).values([
      ...Array.from({ length: 100 }, (_, i) => ({
        id: SessionSchema.ID.make(`ses_oxp_overflow_${i.toString().padStart(3, "0")}`),
        project_id: Project.ID.global,
        slug: `overflow-${i}`,
        directory: approvedDir,
        title: `overflowmarker ${"a forensic title ".repeat(60)} ${i}`,
        version: "test",
        time_created: 100 + i,
        time_updated: 100 + i,
      })),
      {
        id: SessionSchema.ID.make("ses_oxp_overflow_forbidden"),
        project_id: Project.ID.global,
        slug: "overflow-forbidden",
        directory: outsideDir,
        title: `overflowmarker ${"forbidden ".repeat(100)}`,
        version: "test",
        time_created: 100_000,
        time_updated: 100_000,
      },
    ]).run().pipe(Effect.orDie)
    const large = yield* sessions.execute({
      action: "search",
      rootID: root.id,
      search: "overflowmarker",
      limit: 100,
    })
    expect(large.metadata).toMatchObject({ byteCapped: true, truncated: true, authorizedRoots: 1 })
    expect(Buffer.byteLength(large.output, "utf8")).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)
    expect(Buffer.byteLength(JSON.stringify({ output: large.output, structured: large.structured }), "utf8") +
      RecoveryBudget.DISCOVERY_TRANSPORT_RESERVE_BYTES).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)
    expect(Buffer.byteLength(JSON.stringify(large), "utf8")).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)
    expect(JSON.parse(large.output)).toEqual(large.structured)
    const largeBody = large.structured as {
      sessions: Array<{ sessionId: string; directory: string }>
      projection: { status: string; available: { titles: number }; delivered: { titles: number } }
    }
    expect(largeBody.sessions.length).toBeGreaterThan(0)
    expect(largeBody.sessions.length).toBeLessThan(100)
    expect(largeBody.projection).toMatchObject({
      status: "byte-capped",
      available: { titles: 100 },
    })
    expect(largeBody.projection.delivered.titles).toBeLessThan(100)
    expect(largeBody.sessions[0]?.directory).toBe("/" + root.alias)
    expect(large.output).not.toContain("ses_oxp_overflow_forbidden")
    expect(large.output).not.toContain(approvedDir)
    expect(large.output).not.toContain(outsideDir)
    expect(controlCalls).toEqual([])
  }))

  it.live("keeps set_selection account identity first-class and attributes control to the OXP connector principal", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    const connector = (yield* config.get()).connector.id

    const updated = yield* sessions.execute({
      action: "set_selection",
      sessionID: approvedID,
      rootID: root.id,
      model: {
        providerID: "workbuddy",
        modelID: "deepseek-v4.1-flash",
        accountID: "wb-new-account",
        variant: "max",
      },
    })
    expect(updated.mutation).toEqual({ attempted: true, committed: true })
    expect(controlCalls).toHaveLength(1)
    expect(controlCalls[0]).toMatchObject({
      action: "set_selection",
      input: {
        actorRef: "oxp:" + connector,
        model: {
          providerID: "workbuddy",
          modelID: "deepseek-v4.1-flash",
          accountID: "wb-new-account",
          variant: "max",
        },
      },
    })
    expect(JSON.stringify(controlCalls[0])).not.toContain(
      "deepseek-v4.1-flash@wb-new-account",
    )

    const smuggled = yield* sessions
      .execute({
        action: "set_selection",
        sessionID: approvedID,
        model: {
          providerID: "workbuddy",
          modelID: "deepseek-v4.1-flash@wb-new-account",
        },
      })
      .pipe(Effect.flip)
    expect(smuggled._tag).toBe("OXP_INVALID_ARGUMENT")
    expect(controlCalls).toHaveLength(1)
  }))

  it.live("makes steer, send, and turn execution guarantees explicit while preserving cancelled-wait durability", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    const connector = (yield* config.get()).connector.id

    const steered = yield* sessions.execute({
      action: "steer",
      sessionID: approvedID,
      text: "incorporate this at the next safe boundary",
    })
    expect(steered.structured).toMatchObject({
      sessionID: approvedID,
      action: "steer",
      delivery: "safe_boundary",
      waited: false,
      execution: "pending",
      admittedMessageID: "msg_oxp_steer",
      paused: false,
    })
    expect(controlCalls[0]).toMatchObject({
      action: "steer",
      input: {
        text: "incorporate this at the next safe boundary",
        actorRef: "oxp:" + connector,
      },
    })

    const sent = yield* sessions.execute({
      action: "send",
      sessionID: approvedID,
      text: "queue this as a new turn",
    })
    expect(sent.structured).toMatchObject({
      sessionID: approvedID,
      action: "send",
      delivery: "queued_turn",
      waited: false,
      execution: "pending",
      admittedMessageID: "msg_oxp_send",
      paused: false,
    })
    expect(sent.mutation).toEqual({ attempted: true, committed: true })
    expect(controlCalls[1]).toMatchObject({
      action: "send",
      input: {
        text: "queue this as a new turn",
        actorRef: "oxp:" + connector,
      },
    })

    const turned = yield* sessions.execute({
      action: "turn",
      sessionID: approvedID,
      text: "finish this exact turn",
    })
    expect(turned.structured).toMatchObject({
      sessionID: approvedID,
      action: "turn",
      delivery: "queued_turn",
      waited: true,
      execution: "completed",
      admittedMessageID: "msg_oxp_turn",
      resultMessageID: "msg_oxp_result",
    })

    cancelTurnWait = true
    const cancelled = yield* sessions
      .execute({
        action: "turn",
        sessionID: approvedID,
        text: "keep running after I stop waiting",
      })
      .pipe(Effect.flip)
    expect(cancelled._tag).toBe("OXP_CANCELLED")
    expect(cancelled.metadata).toMatchObject({
      admittedMessageID: "msg_oxp_turn",
      committed: true,
    })
  }))

  it.live("delegates background_subagents to native runtime ownership instead of inferring from child Sessions", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const result = yield* sessions.execute({
      action: "background_subagents",
      sessionID: approvedID,
    })
    expect(result.structured).toEqual({
      sessionID: approvedID,
      promoted: 2,
    })
    expect(result.mutation).toEqual({ attempted: true, committed: true })
    expect(controlCalls).toHaveLength(1)
    expect(controlCalls[0]).toMatchObject({
      action: "background_subagents",
      target: { sessionID: approvedID, directory: approvedDir },
    })
  }))

  it.live("does not reveal whether an unauthorized Session exists", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const outside = yield* sessions.execute({ action: "get", sessionID: outsideID }).pipe(Effect.flip)
    const missing = yield* sessions.execute({ action: "get", sessionID: "ses_missing" }).pipe(Effect.flip)
    expect(outside._tag).toBe("OXP_NOT_FOUND")
    expect(missing._tag).toBe("OXP_NOT_FOUND")
    expect(outside.message).toBe(missing.message)
    expect(controlCalls).toEqual([])
  }))

  it.live("refuses recursive delete when any descendant falls outside the approved OXP root", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const { db } = yield* Database.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    yield* db
      .update(SessionTable)
      .set({ parent_id: approvedID })
      .where(eq(SessionTable.id, outsideID))
      .run()
      .pipe(Effect.orDie)

    const error = yield* sessions.execute({
      action: "delete",
      sessionID: approvedID,
      rootID: root.id,
    }).pipe(Effect.flip)

    expect(error._tag).toBe("OXP_NOT_FOUND")
    expect(controlCalls).toEqual([])
  }))

  it.live("enters Tier-3 runtime control only after live grant/root revalidation", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const paused = yield* sessions.execute({ action: "pause", sessionID: approvedID, rootID: root.id })
    expect(paused.mutation).toEqual({ attempted: true, committed: true })
    expect(controlCalls).toHaveLength(1)
    expect(controlCalls[0]).toMatchObject({
      action: "pause",
      target: { sessionID: approvedID, directory: approvedDir },
    })

    const archived = yield* sessions.execute({ action: "archive", sessionID: approvedID, rootID: root.id })
    const unarchived = yield* sessions.execute({ action: "unarchive", sessionID: approvedID, rootID: root.id })
    const deleted = yield* sessions.execute({ action: "delete", sessionID: approvedID, rootID: root.id })
    expect(archived.mutation).toEqual({ attempted: true, committed: true })
    expect(unarchived.mutation).toEqual({ attempted: true, committed: true })
    expect(deleted.mutation).toEqual({ attempted: true, committed: true })
    expect(controlCalls.map((call) => call.action)).toEqual(["pause", "archive", "unarchive", "delete"])

    yield* config.setGrant({ sessionSupervision: "none" })
    const denied = yield* sessions.execute({ action: "resume", sessionID: approvedID, rootID: root.id }).pipe(Effect.flip)
    expect(denied._tag).toBe("OXP_AUTH_DENIED")
    expect(controlCalls).toHaveLength(4)
  }))

  it.live("holds approved-root supervision under 1/3/6 concurrent reads and controls", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const approvedDir = path.join(suite, "approved")
    const outsideDir = path.join(suite, "outside")
    yield* Effect.promise(() => Promise.all([
      fs.mkdir(approvedDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ]))
    yield* seed(approvedDir, outsideDir)
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    for (const count of [1, 3, 6] as const) {
      const reads = yield* Effect.all(
        Array.from({ length: count }, () =>
          sessions.execute({ action: "get", sessionID: approvedID, rootID: root.id }),
        ),
        { concurrency: "unbounded" },
      )
      expect(reads).toHaveLength(count)
      for (const result of reads) {
        expect(JSON.stringify(result)).not.toContain(approvedDir)
      }

      controlCalls.length = 0
      const controls = yield* Effect.all(
        Array.from({ length: count }, () =>
          sessions.execute({ action: "pause", sessionID: approvedID, rootID: root.id }),
        ),
        { concurrency: "unbounded" },
      )
      expect(controls).toHaveLength(count)
      expect(controlCalls).toHaveLength(count)
      expect(controlCalls.every((call) => call.action === "pause")).toBe(true)
    }
  }))

  it.live("propagates request cancellation before durable scanning or runtime control", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const sessions = yield* OxpSession.Service
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })
    const controller = new AbortController()
    controller.abort()

    const error = yield* sessions.execute({ action: "list" }, controller.signal).pipe(Effect.flip)
    expect(error._tag).toBe("OXP_CANCELLED")
    expect(controlCalls).toEqual([])
  }))

  it.live("uses bounded external invocation egress without treating the inspected Session as its caller", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const { db } = yield* Database.Service
    const approvedDir = path.join(suite, "approved")
    yield* Effect.promise(() => fs.mkdir(approvedDir, { recursive: true }))
    yield* seed(approvedDir, path.join(suite, "outside"))
    const root = yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    // OXP's own bounded invocation can admit a 32 KiB page. It has no native
    // caller Session and therefore cannot debit the inspected target's epoch.
    const bigMessage = SessionV1.MessageID.make("msg_oxp_budget_big")
    yield* db
      .insert(MessageTable)
      .values({
        id: bigMessage,
        session_id: approvedID,
        time_created: Date.now(),
        data: { role: "user", time: { created: Date.now() } } as never,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const bigPart = SessionV1.PartID.make("prt_oxp_budget_big")
    yield* db
      .insert(PartTable)
      .values({
        id: bigPart,
        message_id: bigMessage,
        session_id: approvedID,
        time_created: Date.now(),
        data: { type: "text", text: "O".repeat(40_000), time: { start: Date.now() } } as never,
        search_text: "",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    const read = yield* sessions.execute({ action: "read", sessionID: approvedID, messageID: bigMessage, partID: bigPart, maxBytes: 32 * 1024 })
    const envelope = JSON.parse(read.output) as {
      sessionID: string
      text?: string
      fidelity?: string
    }
    expect(read.structured).toEqual(envelope)
    expect(envelope.fidelity).toBe("original")
    expect(envelope.text).toContain("O".repeat(512))
    expect(Buffer.byteLength(read.output, "utf8")).toBeLessThanOrEqual(RecoveryBudget.INVOCATION_LIMIT_BYTES)

    // MCP decode path: both representations expose the SAME authorized page.
    const mcp = toolResult(read)
    expect(mcp.content[0]).toEqual({ type: "text", text: read.output })
    expect(mcp.structuredContent).toMatchObject({ output: read.output, data: envelope })
    // OXP Code selects `structured ?? output`; both must be the governed page.
    expect(read.structured ?? read.output).toEqual(envelope)

    // Independent external invocations remain bounded individually, but must
    // NOT share the inspected Session's native recovery ledger.
    for (let i = 0; i < 16; i++) {
      const page = yield* sessions.execute({ action: "read", sessionID: approvedID, messageID: bigMessage, partID: bigPart, maxBytes: 2048 })
      const parsed = JSON.parse(page.output) as typeof envelope
      expect(parsed.fidelity).toBe("original")
      expect(page.structured).toEqual(parsed)
    }
  }))

  it.live("external OXP reads cannot debit the inspected Session's native ledger across checkpoints", Effect.gen(function* () {
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    const sessions = yield* OxpSession.Service
    const { db } = yield* Database.Service
    const approvedDir = path.join(suite, "approved")
    yield* Effect.promise(() => fs.mkdir(approvedDir, { recursive: true }))
    yield* seed(approvedDir, path.join(suite, "outside"))
    yield* roots.approve(approvedDir)
    yield* config.setEnabled(true)
    yield* config.setGrant({ sessionSupervision: "approved-roots" })

    const small = SessionV1.MessageID.make("msg_oxp_epoch_small")
    yield* db
      .insert(MessageTable)
      .values({
        id: small,
        session_id: approvedID,
        time_created: Date.now(),
        data: { role: "user", time: { created: Date.now() } } as never,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const smallPart = SessionV1.PartID.make("prt_oxp_epoch_small")
    yield* db
      .insert(PartTable)
      .values({
        id: smallPart,
        message_id: small,
        session_id: approvedID,
        time_created: Date.now(),
        data: { type: "text", text: "small evidence", time: { start: Date.now() } } as never,
        search_text: "small evidence",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    const budgetRows = () =>
      db
        .select()
        .from(SessionRecoveryBudgetTable)
        .where(eq(SessionRecoveryBudgetTable.session_id, approvedID))
        .all()
        .pipe(Effect.orDie)

    yield* db.insert(SessionRecoveryBudgetTable).values({
      id: `${approvedID}\u0000none`,
      session_id: approvedID,
      boundary: "none",
      limit_bytes: RecoveryBudget.DEFAULT_LIMIT_BYTES,
      used_bytes: RecoveryBudget.DEFAULT_LIMIT_BYTES,
      updated_at: Date.now(),
    }).run().pipe(Effect.orDie)

    yield* sessions.execute({ action: "read", sessionID: approvedID, messageID: small, partID: smallPart, maxBytes: 2048 })
    const first = yield* budgetRows()
    expect(first).toHaveLength(1)
    const usedOne = first[0]!.used_bytes
    expect(usedOne).toBe(RecoveryBudget.DEFAULT_LIMIT_BYTES)

    yield* sessions.execute({ action: "read", sessionID: approvedID, messageID: small, partID: smallPart, maxBytes: 2048 })
    const second = yield* budgetRows()
    expect(second).toHaveLength(1)
    expect(second[0]!.used_bytes).toBe(usedOne)

    // Admit a new checkpoint for this Session: the next read must start a NEW
    // durable epoch rather than inheriting the consumed allowance.
    const marker = SessionV1.MessageID.make("msg_oxp_epoch_marker")
    yield* db
      .insert(MessageTable)
      .values({
        id: marker,
        session_id: approvedID,
        time_created: Date.now() + 1000,
        data: { role: "user", time: { created: Date.now() + 1000 } } as never,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(PartTable)
      .values({
        id: "prt_oxp_epoch_marker" as never,
        message_id: marker,
        session_id: approvedID,
        time_created: Date.now() + 1000,
        context_compaction: true,
        data: { type: "compaction", pending: false, checkpoint_message_id: "msg_oxp_epoch_summary" } as never,
        search_text: "",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const summary = SessionV1.MessageID.make("msg_oxp_epoch_summary")
    yield* db
      .insert(MessageTable)
      .values({
        id: summary,
        session_id: approvedID,
        time_created: Date.now() + 1001,
        data: { role: "assistant", parentID: marker, summary: true, finish: "stop", time: { created: Date.now() + 1001 } } as never,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(PartTable)
      .values({
        id: "prt_oxp_epoch_summary" as never,
        message_id: summary,
        session_id: approvedID,
        time_created: Date.now() + 1001,
        data: { type: "text", text: "checkpoint summary", time: { start: Date.now() + 1001 } } as never,
        search_text: "",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    yield* sessions.execute({ action: "read", sessionID: approvedID, messageID: small, partID: smallPart, maxBytes: 2048 })
    const afterReset = yield* budgetRows()
    expect(afterReset).toHaveLength(1)
    expect(afterReset[0]!.used_bytes).toBe(usedOne)
  }))
})
