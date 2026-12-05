/**
 * Independent OXP admission oracle. See the separately frozen discrimination
 * contract and capacity/lifecycle addendum. Every database is disposable.
 *
 * The real dispatcher, recorder, Core owner, EventV2 publisher, and canonical
 * projector are composed. A real typed transient listener is held AFTER the
 * invocation is independently visible. A separate process holds the actual
 * WAL writer for the opposing pre-commit intervention. No business operation
 * or transaction is retried, and watchdog expiry is always a fixture failure.
 */
import { afterAll, describe, expect } from "bun:test"
import { Database as NativeRead } from "bun:sqlite"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { and, eq, sql } from "drizzle-orm"
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Scope } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { Global } from "@opencode-ai/core/global"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryPayloadTable, OxpInvocationTable, OxpParentActivityTable } from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivity as ActivityContract } from "@opencode-ai/schema/oxp-activity"
import { OxpActivityIdentity } from "@/oxp/activity-identity"
import { OxpActivityRecorder } from "@/oxp/activity-recorder"
import { OxpAdmissionDiagnostics } from "@/oxp/admission-diagnostics"
import { OxpAgentCatalog } from "@/oxp/agent-catalog"
import { OxpCapability } from "@/oxp/capability"
import { OxpConfig } from "@/oxp/config"
import { OxpMcpControl } from "@/oxp/mcp-control"
import { OxpModelCatalog } from "@/oxp/model-catalog"
import { OxpRequestControl } from "@/oxp/request-control"
import { OxpServer } from "@/oxp/server"
import { OxpSessionControl } from "@/oxp/session-control"
import { OxpSystemOneControl } from "@/oxp/system-one-control"
import { OxpWorkerControl } from "@/oxp/worker-control"
import { awaitWithTimeout, it as bareIt, testEffect } from "../lib/effect"

const suite = join(tmpdir(), `openfork-oxp-admission-independent-${randomUUID()}`)
const originalOutput = "original admission fixture outcome"
const admissionType = EventV2.versionedType(ActivityContract.HistoryEvent.InvocationAdmitted.type, 1)
const settlementType = EventV2.versionedType(ActivityContract.HistoryEvent.InvocationSettled.type, 1)
const WATCHDOG = "10 seconds"
const CASE_BUDGET = 60_000
const CAPACITY_BUDGET = 120_000

afterAll(async () => {
  await rm(suite, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
})

function latch<A>() {
  let complete!: (value: A) => void
  let done = false
  const promise = new Promise<A>((resolve) => { complete = resolve })
  return {
    promise,
    done: () => done,
    resolve: (value: A) => {
      if (done) return
      done = true
      complete(value)
    },
  }
}

const watch = <A, E, R>(effect: Effect.Effect<A, E, R>, label: string) =>
  awaitWithTimeout(effect, `fixture watchdog: ${label}`, WATCHDOG)
const wait = <A>(gate: ReturnType<typeof latch<A>>, label: string) =>
  watch(Effect.promise(() => gate.promise), label)

const identity = Layer.mock(OxpActivityIdentity.Service)({
  pseudonymize: (correlation) => Effect.succeed({
    scheme: correlation.scheme,
    digest: "fixture:" + Buffer.from(correlation.scheme + "\0" + correlation.value).toString("base64url"),
    scope: correlation.scope,
  }),
})

function fixture(label: string, historyMode: "healthy" | "held" | "rejected" = "healthy") {
  const filename = join(suite, label, "fixture.sqlite")
  const state = {
    startedAt: 0,
    database: undefined as Database.Interface | undefined,
    leafCalls: 0,
    leafIDs: [] as string[],
    leafAdmissionSeqs: [] as number[],
    historyAttempts: 0,
    historyEntered: latch<void>(),
    historyRelease: latch<void>(),
    transactionStarts: 0,
    transactionExits: 0,
    lastTransactionExit: undefined as { tag: string; cause?: string } | undefined,
    transactionFailures: [] as string[],
    transactionEntered: undefined as ReturnType<typeof latch<void>> | undefined,
    transactionExited: undefined as ReturnType<typeof latch<void>> | undefined,
    coreBeginCalls: 0,
    coreHandles: [] as string[],
  }

  // Only observe real activity-connection transaction entry and completion.
  // Every SQL operation, return value, and Cause comes from the original owner.
  const databaseLayer = Layer.effect(Database.Service, Effect.gen(function* () {
    const original = yield* Database.Service
    const proxies = new WeakMap<object, Database.DatabaseShape>()
    const observe = (connection: Database.DatabaseShape): Database.DatabaseShape => {
      const cached = proxies.get(connection)
      if (cached) return cached
      const proxy = new Proxy(connection, {
        get(target, property, receiver) {
          if (property !== "transaction") return Reflect.get(target, property, receiver)
          const transaction = ((...args: Parameters<Database.DatabaseShape["transaction"]>) => Effect.suspend(() => {
            state.transactionStarts++
            state.transactionEntered?.resolve(undefined)
            const effect = Reflect.apply(target.transaction, target, args)
            return effect.pipe(Effect.onExit((exit: Exit.Exit<unknown, unknown>) => Effect.sync(() => {
              state.transactionExits++
              state.lastTransactionExit = Exit.isFailure(exit)
                ? { tag: exit._tag, cause: Cause.pretty(exit.cause).slice(0, 2048) }
                : { tag: exit._tag }
              if (Exit.isFailure(exit)) state.transactionFailures.push(Cause.pretty(exit.cause).slice(0, 2048))
              state.transactionExited?.resolve(undefined)
            })))
          })) as Database.DatabaseShape["transaction"]
          return transaction
        },
      })
      proxies.set(connection, proxy)
      return proxy
    }
    return Database.Service.of({
      ...original,
      activityDb: () => original.activityDb!().pipe(Effect.map(observe)),
      activityAdmissionDb: () => original.activityAdmissionDb!().pipe(Effect.map(observe)),
    })
  })).pipe(Layer.provide(Database.layerFromPath(filename)))

  const eventNode = {
    ...EventV2.node,
    implementation: Layer.effect(EventV2.Service, Effect.gen(function* () {
      const original = yield* EventV2.Service
      const publish: EventV2.Interface["publish"] = (definition, data, options) => Effect.suspend(() => {
        if (definition.type !== ActivityContract.HistoryEvent.InvocationAdmitted.type) {
          return original.publish(definition, data, options)
        }
        state.historyAttempts++
        state.historyEntered.resolve(undefined)
        if (historyMode === "rejected") {
          return Effect.die(new Error("fixture canonical admission rejection before commit"))
        }
        if (historyMode === "held") {
          return Effect.promise(() => state.historyRelease.promise).pipe(
            Effect.andThen(original.publish(definition, data, options)),
          )
        }
        return original.publish(definition, data, options)
      })
      return EventV2.Service.of({ ...original, publish })
    })).pipe(Layer.provide(EventV2.node.implementation! as ReturnType<typeof EventV2.layerWith>)),
  }

  const activityNode = {
    ...OxpActivity.node,
    implementation: Layer.effect(OxpActivity.Service, Effect.gen(function* () {
      const original = yield* OxpActivity.Service
      const observeBegin = (effect: Effect.Effect<OxpActivity.BeginResult>) => Effect.suspend(() => {
        state.coreBeginCalls++
        return effect.pipe(Effect.tap((handle) => Effect.sync(() => { state.coreHandles.push(handle.invocationID) })))
      })
      return OxpActivity.Service.of({
        ...original,
        begin: (input) => observeBegin(original.begin(input)),
        beginWithLinks: (input) => observeBegin(original.beginWithLinks(input)),
        beginUnattributed: (input) => observeBegin(original.beginUnattributed(input)),
      })
    })).pipe(Layer.provide(OxpActivity.node.implementation! as Layer.Layer<OxpActivity.Service, unknown, Database.Service | EventV2.Service>)),
  }

  const originalResult = Object.freeze({
    output: originalOutput,
    structured: Object.freeze({ fixture: label }),
    mutation: Object.freeze({ attempted: false, committed: false }),
  })
  const capability = Layer.mock(OxpCapability.Service)({
    execute: () => Effect.gen(function* () {
      // This counter is at the actual dispatcher leaf, not beside recorder.begin.
      state.leafCalls++
      const database = state.database
      if (!database) throw new Error("fixture database is not initialized")
      const running = yield* database.readDb.select().from(OxpInvocationTable)
        .where(eq(OxpInvocationTable.status, "running")).all().pipe(Effect.orDie)
      expect(running).toHaveLength(1)
      const invocation = running[0]!
      const pointer = yield* database.readDb.select().from(OxpHistoryPayloadTable)
        .where(eq(OxpHistoryPayloadTable.invocation_id, invocation.id)).get().pipe(Effect.orDie)
      expect(pointer?.admitted_seq).not.toBeNull()
      expect(pointer?.admitted_seq).not.toBeUndefined()
      const admitted = yield* database.readDb.select().from(EventTable).where(and(
        eq(EventTable.aggregate_id, invocation.activity_id),
        eq(EventTable.seq, pointer!.admitted_seq!),
        eq(EventTable.type, admissionType),
      )).all().pipe(Effect.orDie)
      expect(admitted).toHaveLength(1)
      state.leafIDs.push(invocation.id)
      state.leafAdmissionSeqs.push(pointer!.admitted_seq!)
      return originalResult
    }),
  })

  const layer = AppNodeBuilder.build(LayerNode.group([
    CrossSpawnSpawner.node, Database.node, EventV2.node, OxpHistoryProjector.node,
    OxpActivity.node, OxpActivityRecorder.node, OxpConfig.node, OxpServer.node,
  ]), [
    [Database.node, databaseLayer],
    [Global.node, Global.layerWith({ config: join(suite, label, "config"), state: join(suite, label, "state") })],
    [OxpActivityIdentity.node, identity],
    [EventV2.node, eventNode],
    [OxpActivity.node, activityNode],
    [OxpCapability.node, capability],
    [OxpSessionControl.node, Layer.mock(OxpSessionControl.Service)({})],
    [OxpRequestControl.node, Layer.mock(OxpRequestControl.Service)({})],
    [OxpWorkerControl.node, Layer.mock(OxpWorkerControl.Service)({})],
    [OxpMcpControl.node, Layer.mock(OxpMcpControl.Service)({})],
    [OxpAgentCatalog.node, Layer.mock(OxpAgentCatalog.Service)({})],
    [OxpModelCatalog.node, Layer.mock(OxpModelCatalog.Service)({})],
    [OxpSystemOneControl.node, Layer.mock(OxpSystemOneControl.Service)({})],
  ])
  return { label, filename, state, layer, originalResult, it: testEffect(layer) }
}

type Fixture = ReturnType<typeof fixture>
type Executed = Awaited<ReturnType<OxpServer.Interface["execute"]>>

const initialize = (f: Fixture) => Effect.gen(function* () {
  f.state.startedAt = performance.now()
  f.state.database = yield* Database.Service
  const config = yield* OxpConfig.Service
  yield* config.setEnabled(true)
  yield* config.setGrant({ read: true } as never)
  OxpAdmissionDiagnostics.reset()
  return {
    server: yield* OxpServer.Service,
    events: yield* EventV2.Service,
    activity: yield* OxpActivity.Service,
    recorder: yield* OxpActivityRecorder.Service,
    database: f.state.database,
  }
})

function invoke(f: Fixture, server: OxpServer.Interface, attributed = true) {
  return server.execute("capability", { action: "list" },
    attributed ? { "openai/session": `admission:${f.label}` } : undefined,
    new AbortController().signal)
}

function assertSuccess(executed: Executed, f: Fixture) {
  const result = executed.result.structuredContent as { output?: string; mutation?: unknown }
  expect(executed.result.isError === true).toBe(false)
  expect(result.output).toBe(originalOutput)
  expect(result.mutation).toEqual(f.originalResult.mutation)
}

function assertUnavailable(executed: Executed) {
  const result = executed.result.structuredContent as { error?: { code: string } }
  expect(executed.result.isError).toBe(true)
  expect(result.error?.code).toBe("OXP_HISTORY_UNAVAILABLE")
}

const readState = (database: Database.Interface) => Effect.gen(function* () {
  const activities = yield* database.readDb.select().from(OxpParentActivityTable).all().pipe(Effect.orDie)
  const invocations = yield* database.readDb.select().from(OxpInvocationTable).all().pipe(Effect.orDie)
  const pointers = yield* database.readDb.select().from(OxpHistoryPayloadTable).all().pipe(Effect.orDie)
  const allEvents = yield* database.readDb.select().from(EventTable).all().pipe(Effect.orDie)
  const events = allEvents.filter((row) => row.type === admissionType || row.type === settlementType)
  return { activities, invocations, pointers, events }
})

const assertEmpty = (database: Database.Interface) => Effect.gen(function* () {
  const rows = yield* readState(database)
  expect(rows.activities).toHaveLength(0)
  expect(rows.invocations).toHaveLength(0)
  expect(rows.pointers).toHaveLength(0)
  expect(rows.events).toHaveLength(0)
})

const assertCompleted = (f: Fixture, expected: number) => Effect.gen(function* () {
  const database = f.state.database!
  const rows = yield* readState(database)
  expect(f.state.leafCalls).toBe(expected)
  expect(new Set(f.state.leafIDs).size).toBe(expected)
  expect(rows.invocations).toHaveLength(expected)
  expect(rows.pointers).toHaveLength(expected)
  expect(rows.events.filter((row) => row.type === admissionType)).toHaveLength(expected)
  expect(rows.events.filter((row) => row.type === settlementType)).toHaveLength(expected)
  for (const activity of rows.activities) {
    const hydrated = yield* EventV2.rehydrateEvents(database.readDb, activity.id,
      rows.events.filter((row) => row.aggregate_id === activity.id))
    for (const invocation of rows.invocations.filter((row) => row.activity_id === activity.id)) {
      const pointer = rows.pointers.find((row) => row.invocation_id === invocation.id)!
      expect(pointer.admitted_seq).not.toBeNull()
      expect(pointer.settled_seq).not.toBeNull()
      expect(invocation.status).toBe("success")
      expect(invocation.mutation_attempted).toBe(false)
      expect(invocation.mutation_committed).toBe(false)
      const terminal = hydrated.find((row) => row.seq === pointer.settled_seq)!.data
      expect(terminal.invocationID).toBe(invocation.id)
      expect(terminal.status).toBe("success")
      expect(terminal.mutationAttempted).toBe(false)
      expect(terminal.mutationCommitted).toBe(false)
      expect(terminal.outcomeProvenance).toBe("original")
      expect(terminal.outcomePayloadState).toBe("inline")
      expect(terminal.outcome).toMatchObject({
        projection: "captured-mcp-result/v1",
        output: originalOutput,
        structured: f.originalResult.structured,
        content: [{ type: "text", text: originalOutput }],
        structuredContent: { data: f.originalResult.structured },
        capture: { truncated: false, redacted: false },
      })
    }
  }
  return rows
})

function receipt(f: Fixture, evidence: Record<string, unknown>) {
  console.info("OXP_ADMISSION_ORACLE " + JSON.stringify({
    label: f.label,
    elapsedMs: performance.now() - f.state.startedAt,
    coreBeginCalls: f.state.coreBeginCalls,
    coreReturnedHandles: f.state.coreHandles.length,
    transactionStarts: f.state.transactionStarts,
    transactionExits: f.state.transactionExits,
    lastTransactionExit: f.state.lastTransactionExit,
    transactionFailures: f.state.transactionFailures.slice(-8),
    diagnostics: OxpAdmissionDiagnostics.snapshot(),
    ...evidence,
  }))
}

const observeStarted = (events: EventV2.Interface, database: Database.Interface, holdFirst: boolean) =>
  Effect.gen(function* () {
    const release = latch<void>()
    const entered = latch<{ invocationID: string; activityID: string; committed: boolean }>()
    const trace = {
      active: 0,
      maxActive: 0,
      enteredIDs: [] as string[],
      committedAtEntry: [] as boolean[],
      exits: [] as { invocationID: string; tag: string; interrupted: boolean; cause?: string }[],
      absentAtEntry: [] as string[],
    }
    const waiters: { count: number; gate: ReturnType<typeof latch<void>> }[] = []
    const completed = (count: number) => {
      const gate = latch<void>()
      if (trace.exits.length >= count) gate.resolve(undefined)
      else waiters.push({ count, gate })
      return wait(gate, `Started callbacks completed: ${count}`)
    }
    const unsubscribe = yield* events.listenType(ActivityContract.Event.InvocationStarted, (event) =>
      Effect.gen(function* () {
        trace.active++
        trace.maxActive = Math.max(trace.maxActive, trace.active)
        trace.enteredIDs.push(event.data.invocationID)
        const row = yield* database.readDb.select().from(OxpInvocationTable)
          .where(eq(OxpInvocationTable.id, event.data.invocationID)).get().pipe(Effect.orDie)
        trace.committedAtEntry.push(row !== undefined)
        if (!row) trace.absentAtEntry.push(event.data.invocationID)
        entered.resolve({ ...event.data, committed: row !== undefined })
        if (holdFirst && trace.enteredIDs.length === 1) yield* Effect.promise(() => release.promise)
      }).pipe(Effect.onExit((exit) => Effect.sync(() => {
        trace.active--
        trace.exits.push({
          invocationID: event.data.invocationID,
          tag: exit._tag,
          interrupted: Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause),
          ...(Exit.isFailure(exit) ? { cause: Cause.pretty(exit.cause).slice(0, 2048) } : {}),
        })
        for (const waiter of waiters) {
          if (trace.exits.length >= waiter.count) waiter.gate.resolve(undefined)
        }
      }))),
    )
    yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve(undefined)).pipe(Effect.andThen(unsubscribe)))
    return { release, entered, trace, completed, unsubscribe }
  })

const startWriter = (database: Database.Interface, filename: string) => Effect.gen(function* () {
  yield* database.db.run(sql`CREATE TABLE IF NOT EXISTS oxp_admission_bench_writer (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)`)
  yield* database.db.run(sql`INSERT OR IGNORE INTO oxp_admission_bench_writer (id,value) VALUES (1,0)`)
  const child = spawn(process.execPath, [join(import.meta.dir, "oxp-admission-notification-writer.ts"), filename], {
    cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  })
  const locked = latch<void>()
  const released = latch<void>()
  const exited = latch<number | null>()
  let stdout = ""
  let stderr = ""
  child.stdout!.on("data", (chunk) => {
    stdout += String(chunk)
    if (stdout.includes("LOCKED\n")) locked.resolve(undefined)
    if (stdout.includes("RELEASED\n")) released.resolve(undefined)
  })
  child.stderr!.on("data", (chunk) => { stderr += String(chunk) })
  child.stdin!.on("error", (error) => { stderr += String(error) })
  child.on("close", (code) => exited.resolve(code))
  child.on("error", (error) => { stderr += String(error) })
  let sent = false
  const release = Effect.gen(function* () {
    if (!sent && child.exitCode === null) {
      sent = true
      child.stdin!.end("release\n")
    }
    yield* wait(released, `writer RELEASED (${stderr})`)
    const code = yield* wait(exited, "writer process exit")
    expect(code).toBe(0)
  })
  yield* Effect.addFinalizer(() => Effect.gen(function* () {
    if (exited.done()) return
    if (!sent) {
      sent = true
      child.stdin!.end("release\n")
    }
    yield* wait(exited, "owned writer cleanup").pipe(Effect.catchCause(() => Effect.gen(function* () {
      child.kill()
      yield* wait(exited, "owned writer exit after kill")
    })))
  }).pipe(Effect.orDie))
  yield* wait(locked, "writer LOCKED acknowledgement")
  return { release, exited, output: () => ({ stdout, stderr }) }
})

// A caller result is observed while the optional observer is STILL alive and
// blocked. This rejects implementations that merely time out each callback.
const assertStillHeld = (observer: Effect.Success<ReturnType<typeof observeStarted>>) => {
  expect(observer.release.done()).toBe(false)
  expect(observer.trace.active).toBe(1)
  expect(observer.trace.exits).toHaveLength(0)
}

const blockedAttempt = (f: Fixture, ctx: Effect.Success<ReturnType<typeof initialize>>, cancel: boolean) =>
  Effect.gen(function* () {
    const before = yield* readState(ctx.database)
    const leafCallsBefore = f.state.leafCalls
    const historyBefore = f.state.historyAttempts
    const beginBefore = f.state.coreBeginCalls
    const writer = yield* startWriter(ctx.database, f.filename)
    f.state.transactionEntered = latch<void>()
    f.state.transactionExited = latch<void>()
    const requestStarted = performance.now()
    if (cancel) {
      const producer = yield* Effect.forkChild(ctx.recorder.begin({
        parentCorrelation: { scheme: "openai/session", value: `cancel:${f.label}`, scope: "conversation" },
        tool: "capability", args: { action: "list" },
      }))
      yield* wait(f.state.transactionEntered, "cancellable real transaction entered")
      expect(yield* readState(ctx.database)).toEqual(before)
      yield* watch(Fiber.interrupt(producer), "cancelled producer interruption and completion")
      const exit = yield* Fiber.await(producer)
      yield* wait(f.state.transactionExited, "cancelled transaction owner Exit")
      receipt(f, { stage: "cancelled-writer-attempt", requestElapsedMs: performance.now() - requestStarted,
        tag: exit._tag, interrupted: Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause),
        producerCause: Exit.isFailure(exit) ? Cause.pretty(exit.cause).slice(0, 2048) : undefined,
        leafDelta: f.state.leafCalls - leafCallsBefore, historyAttemptDelta: f.state.historyAttempts - historyBefore,
        existingInvocations: before.invocations.length, writer: writer.output() })
      expect(exit._tag).toBe("Failure")
    } else {
      const caller = invoke(f, ctx.server)
      yield* wait(f.state.transactionEntered, "blocked real activity transaction entered")
      expect(yield* readState(ctx.database)).toEqual(before)
      const result = yield* watch(Effect.promise(() => caller), "blocked writer caller")
      yield* wait(f.state.transactionExited, "blocked real activity transaction exited")
      receipt(f, { stage: "writer-held-attempt", requestElapsedMs: performance.now() - requestStarted,
        callerIsError: result.result.isError === true, leafDelta: f.state.leafCalls - leafCallsBefore,
        historyAttemptDelta: f.state.historyAttempts - historyBefore,
        existingInvocations: before.invocations.length, writer: writer.output() })
      assertUnavailable(result)
    }
    expect(f.state.coreBeginCalls).toBe(beginBefore + 1)
    expect(f.state.leafCalls).toBe(leafCallsBefore)
    expect(f.state.historyAttempts).toBe(historyBefore)
    expect(yield* readState(ctx.database)).toEqual(before)
    yield* writer.release
    expect(yield* readState(ctx.database)).toEqual(before)
    f.state.transactionEntered = undefined
    f.state.transactionExited = undefined
  })

const capacityExercise = (
  f: Fixture,
  ctx: Effect.Success<ReturnType<typeof initialize>>,
  reservationFault?: "failure" | "cancel",
) =>
  Effect.gen(function* () {
    const beginCallsBefore = f.state.coreBeginCalls
    const handlesBefore = f.state.coreHandles.length
    const observer = yield* observeStarted(ctx.events, ctx.database, true)
    const first = yield* watch(Effect.promise(() => invoke(f, ctx.server)), "capacity first caller")
    const firstEntry = yield* wait(observer.entered, "capacity first Started")
    receipt(f, { stage: "capacity-first", isError: first.result.isError === true,
      leafCalls: f.state.leafCalls, firstEntry, active: observer.trace.active, exits: observer.trace.exits })
    assertSuccess(first, f)
    assertStillHeld(observer)
    expect(firstEntry.committed).toBe(true)
    if (reservationFault) {
      yield* blockedAttempt(f, ctx, reservationFault === "cancel")
      assertStillHeld(observer)
    }
    for (let index = 1; index < 65; index++) {
      assertSuccess(yield* watch(Effect.promise(() => invoke(f, ctx.server)), `accepted capacity call ${index + 1}`), f)
    }
    assertStillHeld(observer)
    expect(observer.trace.enteredIDs).toHaveLength(1)
    const beforeOverflow = yield* assertCompleted(f, 65)
    const transactionsBeforeOverflow = f.state.transactionStarts
    const overflow = yield* watch(Effect.promise(() => invoke(f, ctx.server)), "capacity overflow caller")
    assertUnavailable(overflow)
    expect(f.state.leafCalls).toBe(65)
    expect(f.state.transactionStarts).toBe(transactionsBeforeOverflow)
    expect(yield* readState(ctx.database)).toEqual(beforeOverflow)
    observer.release.resolve(undefined)
    yield* observer.completed(65)
    expect(observer.trace.maxActive).toBe(1)
    expect(observer.trace.enteredIDs).toEqual(f.state.leafIDs)
    expect(observer.trace.exits.every((exit) => exit.tag === "Success")).toBe(true)
    assertSuccess(yield* watch(Effect.promise(() => invoke(f, ctx.server)), "capacity recovered caller"), f)
    yield* observer.completed(66)
    yield* assertCompleted(f, 66)
    expect(observer.trace.enteredIDs).toEqual(f.state.leafIDs)
    expect(f.state.coreBeginCalls - beginCallsBefore).toBe(reservationFault ? 68 : 67)
    expect(f.state.coreHandles.length - handlesBefore).toBe(66)
    receipt(f, { stage: "capacity-complete", accepted: f.state.leafCalls,
      notifications: observer.trace.enteredIDs.length, maxActive: observer.trace.maxActive })
  })

describe("OXP begin notifications do not hold canonical admission", () => {
  for (const attributed of [true, false]) {
    const label = attributed ? "healthy-attributed" : "healthy-unattributed"
    const f = fixture(label)
    f.it.live(label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      const observer = yield* observeStarted(ctx.events, ctx.database, false)
      assertSuccess(yield* watch(Effect.promise(() => invoke(f, ctx.server, attributed)), "healthy caller"), f)
      yield* observer.completed(1)
      expect(observer.trace.committedAtEntry).toEqual([true])
      expect(observer.trace.enteredIDs).toEqual(f.state.leafIDs)
      yield* assertCompleted(f, 1)
      expect(f.state.coreBeginCalls).toBe(1)
      expect(f.state.coreHandles).toEqual(f.state.leafIDs)
      receipt(f, { healthy: true, leafCalls: f.state.leafCalls, historyAttempts: f.state.historyAttempts })
    }), { timeout: CASE_BUDGET })
  }

  for (const attributed of [true, false]) {
    const label = attributed ? "held-started-attributed" : "held-started-unattributed"
    const f = fixture(label)
    f.it.live(label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      const observer = yield* observeStarted(ctx.events, ctx.database, true)
      const requestStarted = performance.now()
      const caller = invoke(f, ctx.server, attributed)
      yield* Effect.addFinalizer(() => Effect.sync(() => observer.release.resolve(undefined)).pipe(
        Effect.andThen(watch(Effect.promise(() => caller), "held caller cleanup")), Effect.asVoid, Effect.orDie,
      ))
      const entry = yield* wait(observer.entered, "held Started entered after commit")
      const committed = yield* ctx.database.readDb.select().from(OxpInvocationTable)
        .where(eq(OxpInvocationTable.id, entry.invocationID as typeof OxpInvocationTable.$inferSelect.id)).get().pipe(Effect.orDie)
      const result = yield* watch(Effect.promise(() => caller), "held caller result")
      const captured = yield* readState(ctx.database)
      receipt(f, { requestElapsedMs: performance.now() - requestStarted,
        entry, committed: committed !== undefined, callerIsError: result.result.isError === true,
        leafCalls: f.state.leafCalls, historyAttempts: f.state.historyAttempts, active: observer.trace.active,
        exits: observer.trace.exits, invocations: captured.invocations.map((row) => ({ id: row.id, status: row.status })),
        pointers: captured.pointers })
      expect(entry.committed).toBe(true)
      expect(committed?.id).toBe(entry.invocationID as typeof OxpInvocationTable.$inferSelect.id)
      assertSuccess(result, f)
      assertStillHeld(observer)
      const terminal = yield* assertCompleted(f, 1)
      expect(f.state.coreBeginCalls).toBe(1)
      expect(f.state.coreHandles).toEqual(f.state.leafIDs)
      observer.release.resolve(undefined)
      yield* observer.completed(1)
      expect(observer.trace.exits).toEqual([{ invocationID: entry.invocationID, tag: "Success", interrupted: false }])
      expect(yield* readState(ctx.database)).toEqual(terminal)
      expect(f.state.leafCalls).toBe(1)
    }), { timeout: CASE_BUDGET })
  }

  {
    const f = fixture("mandatory-history-held", "held")
    f.it.live(f.label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      let callerDone = false
      const caller = invoke(f, ctx.server).then((result) => { callerDone = true; return result })
      yield* Effect.addFinalizer(() => Effect.sync(() => f.state.historyRelease.resolve(undefined)).pipe(
        Effect.andThen(watch(Effect.promise(() => caller), "mandatory caller cleanup")), Effect.asVoid, Effect.orDie,
      ))
      yield* wait(f.state.historyEntered, "mandatory canonical admission entered")
      const held = yield* readState(ctx.database)
      expect(held.invocations).toHaveLength(1)
      expect(held.pointers).toHaveLength(0)
      expect(held.events).toHaveLength(0)
      expect(f.state.leafCalls).toBe(0)
      expect(callerDone).toBe(false)
      f.state.historyRelease.resolve(undefined)
      assertSuccess(yield* watch(Effect.promise(() => caller), "mandatory released caller"), f)
      yield* assertCompleted(f, 1)
      expect(f.state.historyAttempts).toBe(1)
    }), { timeout: CASE_BUDGET })
  }

  {
    const f = fixture("mandatory-history-rejected", "rejected")
    f.it.live(f.label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      assertUnavailable(yield* watch(Effect.promise(() => invoke(f, ctx.server)), "rejected canonical caller"))
      const rows = yield* readState(ctx.database)
      expect(f.state.leafCalls).toBe(0)
      expect(f.state.historyAttempts).toBe(1)
      expect(rows.invocations).toHaveLength(1)
      expect(rows.invocations[0]!.status).toBe("failed")
      expect(rows.invocations[0]!.error_code).toBe("OXP_HISTORY_UNAVAILABLE")
      expect(rows.invocations[0]!.mutation_committed).toBe(false)
      expect(rows.pointers).toHaveLength(0)
      expect(rows.events).toHaveLength(0)
    }), { timeout: CASE_BUDGET })
  }

  {
    const f = fixture("writer-held-capacity-recovery")
    f.it.live(f.label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      // Keep the independent H0 control reachable on the unchanged baseline.
      yield* blockedAttempt(f, ctx, false)
      yield* assertEmpty(ctx.database)
      // Repeat while an accepted callback blocks the worker; a leaked pending
      // placeholder cannot quietly drain before the 64 remaining slots fill.
      yield* capacityExercise(f, ctx, "failure")
    }), { timeout: CAPACITY_BUDGET })
  }

  for (const attributed of [true, false]) {
    const f = fixture(attributed ? "context-order-attributed" : "context-order-unattributed")
    f.it.live(f.label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      class Producer extends Context.Service<Producer, { readonly label: string }>()("fixture/AdmissionProducer") {}
      const observed: { type: string; invocationID?: string; activityID: string; marker?: string; scope?: Scope.Scope }[] = []
      const drained = latch<void>()
      const firstStarted = latch<void>()
      const release = latch<void>()
      let heldActive = false
      let heldExited = false
      const scopes: Scope.Scope[] = []
      const listen = <D extends EventV2.Definition>(definition: D, type: string) => ctx.events.listenType(definition, (event) => {
        let isHeld = false
        return Effect.gen(function* () {
          const marker = yield* Effect.serviceOption(Producer)
          const scope = yield* Effect.serviceOption(Scope.Scope)
          const data = event.data as { activityID: string; invocationID?: string }
          observed.push({ type, ...data, marker: Option.getOrUndefined(marker)?.label, scope: Option.getOrUndefined(scope) })
          if (type === "started" && !firstStarted.done()) {
            isHeld = true
            heldActive = true
            firstStarted.resolve(undefined)
            yield* Effect.promise(() => release.promise)
          }
          if (observed.length === 6) drained.resolve(undefined)
        }).pipe(Effect.onExit(() => Effect.sync(() => {
          if (isHeld) { heldActive = false; heldExited = true }
        })))
      })
      const unsubscribes = [
        yield* listen(ActivityContract.Event.Created, "created"),
        yield* listen(ActivityContract.Event.Updated, "updated"),
        yield* listen(ActivityContract.Event.InvocationStarted, "started"),
        yield* listen(ActivityContract.Event.LinkAdded, "link"),
      ]
      yield* Effect.addFinalizer(() => Effect.gen(function* () {
        release.resolve(undefined)
        for (const unsubscribe of unsubscribes) yield* unsubscribe
        for (const scope of scopes) yield* Scope.close(scope, Exit.void)
      }))
      const handles: OxpActivity.BeginResult[] = []
      for (let index = 0; index < 2; index++) {
        const producerScope = yield* Scope.make()
        scopes.push(producerScope)
        const base = {
          hostRunID: `host:${f.label}`, plane: "augmentation" as const, tool: "capability", action: "list",
          initialLinks: [{ kind: "root" as const, ref: `root:${index}`, relation: "target" }],
        }
        const begin = attributed
          ? ctx.activity.beginWithLinks({ ...base, correlation: { scheme: "fixture", digest: f.label, scope: "conversation" } })
          : ctx.activity.beginUnattributed(base)
        const produced = begin.pipe(
          Effect.provideService(Producer, { label: `producer:${index}` }),
          Effect.provideService(Scope.Scope, producerScope),
        )
        if (index === 0) {
          const fiber = yield* Effect.forkChild(produced)
          yield* wait(firstStarted, "context first Started held")
          receipt(f, { stage: "context-held", callbackUsesProducerScope: observed[1]!.scope === producerScope,
            marker: observed[1]!.marker, heldActive, heldExited })
          // Baseline fails on the actual ownership observation, not watchdog.
          expect(observed[1]!.scope).not.toBe(producerScope)
          const exit = yield* watch(Fiber.await(fiber), "context first returned handle")
          handles.push(yield* exit)
        } else {
          handles.push(yield* watch(produced, "context queued returned handle"))
        }
        yield* Scope.close(producerScope, Exit.void)
      }
      expect(observed.map((event) => event.type)).toEqual(["created", "started"])
      expect(heldActive).toBe(true)
      expect(heldExited).toBe(false)
      // Both producer scopes have closed while initial LinkAdded and the entire
      // second batch are still queued. Their eventual delivery is real proof.
      release.resolve(undefined)
      yield* wait(drained, "six ordered begin invalidations")
      expect(observed.map((event) => event.type)).toEqual(["created", "started", "link", "updated", "started", "link"])
      expect(observed.map((event) => event.marker)).toEqual([
        "producer:0", "producer:0", "producer:0", "producer:1", "producer:1", "producer:1",
      ])
      for (let index = 0; index < observed.length; index++) {
        const batch = index < 3 ? 0 : 1
        expect(observed[index]!.scope).toBeDefined()
        expect(observed[index]!.scope).not.toBe(scopes[batch])
        expect(observed[index]!.activityID).toBe(handles[batch]!.activityID)
        if (observed[index]!.invocationID) expect(observed[index]!.invocationID).toBe(handles[batch]!.invocationID)
      }
      expect(f.state.leafCalls).toBe(0)
      for (const unsubscribe of unsubscribes) yield* unsubscribe
    }), { timeout: CASE_BUDGET })
  }

  {
    const f = fixture("cancelled-reservation-capacity-recovery")
    f.it.live(f.label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      yield* blockedAttempt(f, ctx, true)
      yield* assertEmpty(ctx.database)
      yield* capacityExercise(f, ctx, "cancel")
    }), { timeout: CAPACITY_BUDGET })
  }

  {
    const f = fixture("capacity-bound-and-recovery")
    f.it.live(f.label, () => Effect.gen(function* () {
      yield* capacityExercise(f, yield* initialize(f))
    }), { timeout: CAPACITY_BUDGET })
  }

  {
    const f = fixture("scope-close-interrupts-active")
    bareIt.live(f.label, () => Effect.gen(function* () {
      const ownerScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(ownerScope, Exit.void))
      const context = yield* Layer.buildWithScope(f.layer, ownerScope)
      const ctx = yield* initialize(f).pipe(Effect.provide(context))
      const observer = yield* observeStarted(ctx.events, ctx.database, true)
      assertSuccess(yield* watch(Effect.promise(() => invoke(f, ctx.server)), "scope first caller"), f)
      yield* wait(observer.entered, "scope active callback entered")
      assertStillHeld(observer)
      assertSuccess(yield* watch(Effect.promise(() => invoke(f, ctx.server)), "scope pending caller"), f)
      yield* assertCompleted(f, 2)
      expect(observer.trace.enteredIDs).toHaveLength(1)
      yield* watch(Scope.close(ownerScope, Exit.void), "service owner scope close")
      yield* observer.completed(1)
      expect(observer.trace.active).toBe(0)
      expect(observer.trace.exits[0]!.tag).toBe("Failure")
      expect(observer.trace.exits[0]!.interrupted).toBe(true)
      expect(observer.release.done()).toBe(false)
      expect(observer.trace.enteredIDs).toHaveLength(1)
      const transactionsAtClose = f.state.transactionStarts
      const late = yield* watch(Effect.exit(ctx.activity.beginUnattributed({
        hostRunID: `closed:${f.label}`, plane: "augmentation", tool: "capability", action: "list",
      })), "closed owner rejects late begin")
      expect(late._tag).toBe("Failure")
      expect(f.state.transactionStarts).toBe(transactionsAtClose)
      observer.release.resolve(undefined)
      expect(observer.trace.enteredIDs).toHaveLength(1)
      expect(f.state.leafCalls).toBe(2)
      receipt(f, { callbackExit: observer.trace.exits[0], pendingDelivered: observer.trace.enteredIDs.length - 1,
        lateBegin: late._tag, transactionsAfterClose: f.state.transactionStarts - transactionsAtClose })
    }), { timeout: CASE_BUDGET })
  }

  {
    const f = fixture("unexpected-worker-interruption-fails-closed")
    f.it.live(f.label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      // A synchronous, independently owned query-only reader proves commit at
      // callback entry without introducing an await before self-interruption.
      const reader = new NativeRead(f.filename, { readonly: true })
      yield* Effect.addFinalizer(() => Effect.sync(() => reader.close()))
      reader.exec("PRAGMA busy_timeout = 25")
      reader.exec("PRAGMA query_only = ON")
      const callbackExit = latch<{ tag: string; interrupted: boolean; cause?: string }>()
      let callbacks = 0
      let visibleAtCallback = false
      let handlesAtCallback = -1
      let callbackInvocationID = ""
      const unsubscribe = yield* ctx.events.listenType(ActivityContract.Event.InvocationStarted, (event) =>
        Effect.sync(() => {
          callbacks++
          callbackInvocationID = event.data.invocationID
          handlesAtCallback = f.state.coreHandles.length
          visibleAtCallback = reader.query("SELECT id FROM oxp_invocation WHERE id = ?").get(event.data.invocationID) !== null
        }).pipe(
          Effect.andThen(Effect.interrupt),
          Effect.onExit((exit) => Effect.sync(() => callbackExit.resolve({
            tag: exit._tag,
            interrupted: Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause),
            ...(Exit.isFailure(exit) ? { cause: Cause.pretty(exit.cause).slice(0, 2048) } : {}),
          }))),
        ),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const first = yield* watch(Effect.promise(() => invoke(f, ctx.server)), "immediate-interruption first caller")
      const observedExit = yield* wait(callbackExit, "immediate callback interruption Exit")
      receipt(f, { stage: "immediate-interruption-first-result", callerIsError: first.result.isError === true,
        callbackExit: observedExit, visibleAtCallback, handlesAtCallback,
        immediateHandoffActivated: visibleAtCallback && handlesAtCallback === 0, leafCalls: f.state.leafCalls })
      expect(visibleAtCallback).toBe(true)
      // Activation of this particular immediate-handoff intervention; failure
      // here is inconclusive for commit truth, not proof that an async notifier
      // generally must execute every healthy callback before returning a handle.
      expect(handlesAtCallback).toBe(0)
      expect(observedExit).toMatchObject({ tag: "Failure", interrupted: true })
      assertSuccess(first, f)
      expect(callbackInvocationID).toBe(f.state.leafIDs[0])
      const completed = yield* assertCompleted(f, 1)
      expect(f.state.coreBeginCalls).toBe(1)
      const transactionsBefore = f.state.transactionStarts
      const rejected = yield* watch(Effect.promise(() => invoke(f, ctx.server)), "immediate-interruption closed-owner caller")
      receipt(f, { stage: "immediate-interruption-next-result", rejected: rejected.result.isError === true,
        callbackExit: observedExit, callbacks, leafCalls: f.state.leafCalls,
        transactionsAfterTermination: f.state.transactionStarts - transactionsBefore })
      assertUnavailable(rejected)
      expect(f.state.coreBeginCalls).toBe(2)
      expect(f.state.coreHandles).toEqual(f.state.leafIDs)
      expect(f.state.transactionStarts).toBe(transactionsBefore)
      expect(f.state.leafCalls).toBe(1)
      expect(callbacks).toBe(1)
      expect(yield* readState(ctx.database)).toEqual(completed)
    }), { timeout: CASE_BUDGET })
  }

  {
    const f = fixture("queued-worker-interruption-retires-pending")
    f.it.live(f.label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      const callbackExit = latch<{ tag: string; interrupted: boolean; cause?: string }>()
      const callbackEntered = latch<void>()
      const release = latch<void>()
      let callbacks = 0
      let active = 0
      let visibleAtCallback = false
      let callbackInvocationID = ""
      const unsubscribe = yield* ctx.events.listenType(ActivityContract.Event.InvocationStarted, (event) =>
        Effect.gen(function* () {
          callbacks++
          active++
          const row = yield* ctx.database.readDb.select().from(OxpInvocationTable)
            .where(eq(OxpInvocationTable.id, event.data.invocationID)).get().pipe(Effect.orDie)
          visibleAtCallback = row !== undefined
          callbackInvocationID = event.data.invocationID
          callbackEntered.resolve(undefined)
          yield* Effect.promise(() => release.promise)
          yield* Effect.interrupt
        }).pipe(Effect.onExit((exit) => Effect.sync(() => {
          active--
          callbackExit.resolve({
            tag: exit._tag,
            interrupted: Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause),
            ...(Exit.isFailure(exit) ? { cause: Cause.pretty(exit.cause).slice(0, 2048) } : {}),
          })
        }))),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve(undefined)).pipe(Effect.andThen(unsubscribe)))
      const first = yield* watch(Effect.promise(() => invoke(f, ctx.server)), "self-interruption first caller")
      yield* wait(callbackEntered, "self-interrupting callback entered and held")
      receipt(f, { stage: "first-accepted-before-interruption", callerIsError: first.result.isError === true,
        callbackExited: callbackExit.done(), active, visibleAtCallback, leafCalls: f.state.leafCalls })
      expect(visibleAtCallback).toBe(true)
      assertSuccess(first, f)
      yield* assertCompleted(f, 1)
      expect(f.state.coreBeginCalls).toBe(1)
      expect(callbackInvocationID).toBe(f.state.leafIDs[0])
      expect(active).toBe(1)
      expect(callbackExit.done()).toBe(false)
      assertSuccess(yield* watch(Effect.promise(() => invoke(f, ctx.server)), "self-interruption pending accepted caller"), f)
      const completed = yield* assertCompleted(f, 2)
      expect(callbacks).toBe(1)
      expect(active).toBe(1)
      expect(release.done()).toBe(false)
      expect(callbackExit.done()).toBe(false)
      release.resolve(undefined)
      const observedExit = yield* wait(callbackExit, "self-interrupting callback Exit")
      expect(observedExit).toMatchObject({ tag: "Failure", interrupted: true })
      expect(active).toBe(0)
      expect(yield* readState(ctx.database)).toEqual(completed)
      const transactionsBefore = f.state.transactionStarts
      const rejected = yield* watch(Effect.promise(() => invoke(f, ctx.server)), "self-interruption closed-owner caller")
      assertUnavailable(rejected)
      expect(f.state.coreBeginCalls).toBe(3)
      expect(f.state.coreHandles).toEqual(f.state.leafIDs)
      expect(f.state.transactionStarts).toBe(transactionsBefore)
      expect(f.state.leafCalls).toBe(2)
      expect(callbacks).toBe(1)
      expect(yield* readState(ctx.database)).toEqual(completed)
      receipt(f, { stage: "abnormal-owner-closed", callbackExit: observedExit, pendingStartedDelivered: callbacks - 1,
        leafCalls: f.state.leafCalls, transactionsAfterTermination: f.state.transactionStarts - transactionsBefore })
    }), { timeout: CASE_BUDGET })
  }

  {
    const f = fixture("late-notification-after-delete")
    f.it.live(f.label, () => Effect.gen(function* () {
      const ctx = yield* initialize(f)
      const observer = yield* observeStarted(ctx.events, ctx.database, true)
      assertSuccess(yield* watch(Effect.promise(() => invoke(f, ctx.server)), "delete first caller"), f)
      const entry = yield* wait(observer.entered, "delete held Started")
      assertStillHeld(observer)
      assertSuccess(yield* watch(Effect.promise(() => invoke(f, ctx.server)), "delete queued caller"), f)
      yield* assertCompleted(f, 2)
      expect(observer.trace.enteredIDs).toHaveLength(1)
      expect(yield* ctx.activity.deleteHistory(entry.activityID as typeof OxpParentActivityTable.$inferSelect.id)).toBe(true)
      yield* assertEmpty(ctx.database)
      assertStillHeld(observer)
      observer.release.resolve(undefined)
      yield* observer.completed(2)
      expect(observer.trace.enteredIDs).toEqual(f.state.leafIDs)
      expect(observer.trace.absentAtEntry).toEqual([f.state.leafIDs[1]!])
      expect(observer.trace.maxActive).toBe(1)
      expect(observer.trace.exits.every((exit) => exit.tag === "Success")).toBe(true)
      yield* assertEmpty(ctx.database)
      expect(f.state.leafCalls).toBe(2)
      expect(f.state.historyAttempts).toBe(2)
      receipt(f, { leafCalls: f.state.leafCalls, notifications: observer.trace.enteredIDs,
        observedAfterDeletion: observer.trace.absentAtEntry, finalAuthoritativeRows: 0 })
    }), { timeout: CASE_BUDGET })
  }
})
