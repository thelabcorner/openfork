import { afterAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Cause, Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { EventV2 } from "@opencode-ai/core/event"
import { EventSequenceTable, EventTable } from "@opencode-ai/core/event/sql"
import { Global } from "@opencode-ai/core/global"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpHistoryProjector } from "@opencode-ai/core/oxp-activity/projector"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import {
  OxpHistoryPayloadTable,
  OxpInvocationTable,
  OxpParentActivityTable,
} from "@opencode-ai/core/oxp-activity/sql"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { readHistoryPayload } from "../../src/server/routes/instance/httpapi/handlers/global"
import { OxpAgentCatalog } from "../../src/oxp/agent-catalog"
import { OxpConfig } from "../../src/oxp/config"
import { OxpMcpControl } from "../../src/oxp/mcp-control"
import { OxpModelCatalog } from "../../src/oxp/model-catalog"
import { OxpRequestControl } from "../../src/oxp/request-control"
import { OxpRoot } from "../../src/oxp/root"
import { OxpServer } from "../../src/oxp/server"
import { OxpSessionControl } from "../../src/oxp/session-control"
import { OxpSystemOneControl } from "../../src/oxp/system-one-control"
import { OxpWorkerControl } from "../../src/oxp/worker-control"
import { testEffect } from "../lib/effect"

const scratch = path.join(
  process.cwd(),
  "node_modules",
  ".cache",
  "openfork-performance",
  "renderer-cache",
  "oxp-projector-red",
)

const noSessionControl = Layer.succeed(
  OxpSessionControl.Service,
  OxpSessionControl.Service.of({
    pause: () => Effect.die("not used"),
    resume: () => Effect.die("not used"),
    abort: () => Effect.die("not used"),
    archive: () => Effect.die("not used"),
    unarchive: () => Effect.die("not used"),
    delete: () => Effect.die("not used"),
    setSelection: () => Effect.die("not used"),
    steer: () => Effect.die("not used"),
    send: () => Effect.die("not used"),
    turn: () => Effect.die("not used"),
    backgroundSubagents: () => Effect.die("not used"),
    todoGet: () => Effect.die("not used"),
    todoSet: () => Effect.die("not used"),
    checkpoint: () => Effect.die("not used"),
    goal: () => Effect.die("not used"),
  }),
)
const noRequestControl = Layer.succeed(
  OxpRequestControl.Service,
  OxpRequestControl.Service.of({
    list: () => Effect.die("not used"),
    replyPermission: () => Effect.die("not used"),
    answerQuestion: () => Effect.die("not used"),
    rejectQuestion: () => Effect.die("not used"),
  }),
)
const noWorkerControl = Layer.succeed(
  OxpWorkerControl.Service,
  OxpWorkerControl.Service.of({
    resolveSelection: () => Effect.die("not used"),
    start: () => Effect.die("not used"),
    continue: () => Effect.die("not used"),
    setSelection: () => Effect.die("not used"),
    wait: () => Effect.die("not used"),
    result: () => Effect.die("not used"),
    cancel: () => Effect.die("not used"),
    batchStart: () => Effect.die("not used"),
    batchContinue: () => Effect.die("not used"),
    batchWait: () => Effect.die("not used"),
    batchCancel: () => Effect.die("not used"),
  }),
)
const noMcpControl = Layer.succeed(
  OxpMcpControl.Service,
  OxpMcpControl.Service.of({
    status: () => Effect.die("not used"),
    activate: () => Effect.die("not used"),
    release: () => Effect.die("not used"),
    list: () => Effect.die("not used"),
    call: () => Effect.die("not used"),
  }),
)
const noAgentCatalog = Layer.succeed(
  OxpAgentCatalog.Service,
  OxpAgentCatalog.Service.of({ list: () => Effect.die("not used") }),
)
const noModelCatalog = Layer.succeed(
  OxpModelCatalog.Service,
  OxpModelCatalog.Service.of({ list: () => Effect.die("not used") }),
)
const noSystemOneControl = Layer.succeed(
  OxpSystemOneControl.Service,
  OxpSystemOneControl.Service.of({ infer: () => Effect.die("not used") }),
)

function serverLayer(label: string, withProjector: boolean) {
  const config = path.join(scratch, label, "config")
  const state = path.join(scratch, label, "state")
  const filename = path.join(scratch, label, "server.sqlite")
  const nodes = [
    CrossSpawnSpawner.node,
    OxpServer.node,
    OxpRoot.node,
    OxpConfig.node,
    Database.node,
    ...(withProjector ? [OxpHistoryProjector.node] : []),
  ]
  return AppNodeBuilder.build(LayerNode.group(nodes), [
    [Global.node, Global.layerWith({ config, state })],
    [Database.node, Database.layerFromPath(filename)],
    [OxpSessionControl.node, noSessionControl],
    [OxpRequestControl.node, noRequestControl],
    [OxpWorkerControl.node, noWorkerControl],
    [OxpMcpControl.node, noMcpControl],
    [OxpAgentCatalog.node, noAgentCatalog],
    [OxpModelCatalog.node, noModelCatalog],
    [OxpSystemOneControl.node, noSystemOneControl],
  ])
}

const negative = testEffect(serverLayer("without-projector", false))
const positive = testEffect(serverLayer("with-projector", true))

const integrity = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, OxpActivity.node, OxpHistoryProjector.node]),
    [
      [Database.node, Database.layerFromPath(path.join(scratch, "integrity", "integrity.sqlite"))],
      [Global.node, Global.layerWith({ config: path.join(scratch, "integrity", "config"), state: path.join(scratch, "integrity", "state") })],
    ],
  ),
)

const reader = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node]), [
    [Database.node, Database.layerFromPath(path.join(scratch, "corpus", "corpus.sqlite"))],
    [Global.node, Global.layerWith({ config: path.join(scratch, "corpus", "config"), state: path.join(scratch, "corpus", "state") })],
  ]),
)

afterAll(async () => {
  await fs.rm(scratch, { recursive: true, force: true }).catch(() => {})
})

async function prepareRoot(label: string) {
  const directory = path.join(scratch, label, "workspace")
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, "hello.txt"), "hello projector red\n")
  return directory
}

const executeRead = (rootID: string) =>
  Effect.gen(function* () {
    const server = yield* OxpServer.Service
    const config = yield* OxpConfig.Service
    const roots = yield* OxpRoot.Service
    yield* config.setEnabled(true)
    yield* config.setGrant({ read: true } as never)
    const approved = yield* roots.approve(rootID)
    return yield* Effect.promise(() =>
      server.execute("read", { rootID: approved.id, path: "hello.txt" }, undefined, new AbortController().signal),
    )
  })

const pointerFor = (invocationID: string) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    return yield* database.readDb
      .select()
      .from(OxpHistoryPayloadTable)
      .where(eq(OxpHistoryPayloadTable.invocation_id, invocationID as never))
      .get()
      .pipe(Effect.orDie)
  })

describe("OXP history projector graph RED", () => {
  negative.live(
    "negative control: bare OxpServer fixture without projector records history but no pointer",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => prepareRoot("without-projector"))
        const executed = yield* executeRead(root)
        expect(executed.result.isError).toBeFalsy()
        const database = yield* Database.Service
        const invocations = yield* database.readDb
          .select()
          .from(OxpInvocationTable)
          .all()
          .pipe(Effect.orDie)
        expect(invocations.length).toBeGreaterThan(0)
        const pointer = yield* pointerFor(String(invocations.at(-1)!.id))
        console.log(
          "[graph-red] without projector",
          JSON.stringify({ invocations: invocations.length, pointer: pointer ?? null }),
        )
        expect(pointer).toBeUndefined()
      }),
    { timeout: 120_000 },
  )

  positive.live(
    "positive control: same isolated OxpServer fixture with projector writes both pointers",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => prepareRoot("with-projector"))
        const executed = yield* executeRead(root)
        expect(executed.result.isError).toBeFalsy()
        const database = yield* Database.Service
        const invocations = yield* database.readDb
          .select()
          .from(OxpInvocationTable)
          .all()
          .pipe(Effect.orDie)
        expect(invocations.length).toBeGreaterThan(0)
        const invocationID = String(invocations.at(-1)!.id)
        const pointer = yield* pointerFor(invocationID)
        console.log(
          "[graph-red] with projector",
          JSON.stringify({
            invocations: invocations.length,
            pointer: pointer
              ? { activityID: pointer.activity_id, admittedSeq: pointer.admitted_seq, settledSeq: pointer.settled_seq }
              : null,
          }),
        )
        expect(pointer).toBeDefined()
        expect(pointer?.admitted_seq).not.toBeNull()
        expect(pointer?.settled_seq).not.toBeNull()
      }),
    { timeout: 120_000 },
  )

  test(
    "actual production AppRuntime graph cannot expose EventV2 or OxpHistoryProjector",
    async () => {
      const child = spawn(process.execPath, [path.join(import.meta.dir, "fixtures", "oxp-history-projector-app-runtime-child.ts")], {
        cwd: path.resolve(import.meta.dir, "../.."),
        env: { ...process.env, OPENFORK_PROJECTOR_CHILD_ROOT: path.join(scratch, "app-runtime") },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk)
      })
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk)
      })
      const exit = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill()
          resolve(null)
        }, 120_000)
        child.on("exit", (code) => {
          clearTimeout(timer)
          resolve(code)
        })
      })
      const lines = stdout.split(/\r?\n/).filter((line) => line.startsWith("{"))
      const report = lines.length ? JSON.parse(lines.at(-1)!) : undefined
      console.log("[graph-red] app runtime child", JSON.stringify({ exit, report, stderr: stderr.slice(-500) }))
      expect(exit).toBe(0)
      expect(report?.database).toBe(path.join(scratch, "app-runtime", "app-runtime.sqlite"))
      expect(report?.results).toEqual({
        eventV2: "Failure",
        eventV2Bridge: "Failure",
        historyProjector: "Failure",
      })
    },
    { timeout: 120_000 },
  )

  integrity.live(
    "projector rejects foreign-activity settlement and conflicting duplicate admission",
    () =>
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        const activity = yield* OxpActivity.Service
        const started = yield* activity.begin({
          correlation: { scheme: "test", digest: "foreign-" + Date.now(), scope: "unknown" },
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          startedAt: 1,
        })
        const foreign = yield* Effect.exit(
          OxpHistoryRecorder.settle(events, {
            activityID: OxpActivitySchema.nextActivityID(),
            invocationID: started.invocationID,
            status: "success",
            outcome: { foreign: true },
            completedAt: 2,
          }),
        )
        console.log("[graph-red] foreign settlement", JSON.stringify({ tag: foreign._tag }))
        expect(foreign._tag).toBe("Failure")
        expect(yield* pointerFor(String(started.invocationID))).toBeUndefined()

        const admitted = yield* Effect.exit(
          OxpHistoryRecorder.admit(events, {
            activityID: started.activityID,
            invocationID: started.invocationID,
            hostRunID: "host-red",
            plane: "augmentation",
            tool: "read",
            request: { value: "first" },
            turnKind: "attributed",
            startedAt: 1,
          }),
        )
        expect(admitted._tag).toBe("Success")
        const first = yield* pointerFor(String(started.invocationID))
        const duplicate = yield* Effect.exit(
          OxpHistoryRecorder.admit(events, {
            activityID: started.activityID,
            invocationID: started.invocationID,
            hostRunID: "host-red",
            plane: "augmentation",
            tool: "read",
            request: { value: "second" },
            turnKind: "attributed",
            startedAt: 1,
          }),
        )
        console.log(
          "[graph-red] duplicate admission",
          JSON.stringify({ tag: duplicate._tag, firstSeq: first?.admitted_seq }),
        )
        expect(duplicate._tag).toBe("Failure")
        expect((yield* pointerFor(String(started.invocationID)))?.admitted_seq).toBe(first?.admitted_seq)

        yield* OxpHistoryRecorder.settle(events, {
          activityID: started.activityID,
          invocationID: started.invocationID,
          status: "success",
          outcome: { value: "first-settlement" },
          completedAt: 2,
        })
        const settledPointer = yield* pointerFor(String(started.invocationID))
        const duplicateSettlement = yield* Effect.exit(
          OxpHistoryRecorder.settle(events, {
            activityID: started.activityID,
            invocationID: started.invocationID,
            status: "success",
            outcome: { value: "second-settlement" },
            completedAt: 3,
          }),
        )
        console.log("[graph-red] duplicate settlement", JSON.stringify({ tag: duplicateSettlement._tag }))
        expect(duplicateSettlement._tag).toBe("Failure")
        expect((yield* pointerFor(String(started.invocationID)))?.settled_seq).toBe(settledPointer?.settled_seq)
      }),
    { timeout: 120_000 },
  )

  integrity.live(
    "settled-first then admitted fills both pointer sequences",
    () =>
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        const activity = yield* OxpActivity.Service
        const started = yield* activity.begin({
          correlation: { scheme: "test", digest: "settled-first-" + Date.now(), scope: "unknown" },
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          startedAt: 1,
        })
        yield* OxpHistoryRecorder.settle(events, {
          activityID: started.activityID,
          invocationID: started.invocationID,
          status: "success",
          outcome: { settledFirst: true },
          completedAt: 2,
        })
        const afterSettle = yield* pointerFor(String(started.invocationID))
        expect(afterSettle?.settled_seq).not.toBeNull()
        expect(afterSettle?.admitted_seq).toBeNull()
        yield* OxpHistoryRecorder.admit(events, {
          activityID: started.activityID,
          invocationID: started.invocationID,
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          request: { admittedLater: true },
          turnKind: "attributed",
          startedAt: 1,
        })
        const afterAdmit = yield* pointerFor(String(started.invocationID))
        console.log(
          "[graph-red] settled-first",
          JSON.stringify({ admittedSeq: afterAdmit?.admitted_seq, settledSeq: afterAdmit?.settled_seq }),
        )
        expect(afterAdmit?.admitted_seq).not.toBeNull()
        expect(afterAdmit?.settled_seq).not.toBeNull()
      }),
    { timeout: 120_000 },
  )

  integrity.live(
    "jumbo admitted/settled history remains readable through the pointer",
    () =>
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        const activity = yield* OxpActivity.Service
        const started = yield* activity.begin({
          correlation: { scheme: "test", digest: "jumbo-" + Date.now(), scope: "unknown" },
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          startedAt: 1,
        })
        const requestText = "x".repeat(1_000_000)
        const outcomeText = "y".repeat(1_000_000)
        yield* OxpHistoryRecorder.admit(events, {
          activityID: started.activityID,
          invocationID: started.invocationID,
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          request: { text: requestText },
          turnKind: "attributed",
          startedAt: 1,
        })
        yield* OxpHistoryRecorder.settle(events, {
          activityID: started.activityID,
          invocationID: started.invocationID,
          status: "success",
          outcome: { text: outcomeText },
          completedAt: 2,
        })
        const pointer = yield* pointerFor(String(started.invocationID))
        expect(pointer?.admitted_seq).not.toBeNull()
        expect(pointer?.settled_seq).not.toBeNull()
        const result = yield* readHistoryPayload(started.invocationID)
        const request = result?.request as { text?: string } | undefined
        const outcome = result?.outcome as { text?: string } | undefined
        console.log(
          "[graph-red] jumbo pointer",
          JSON.stringify({ requestChars: request?.text?.length, outcomeChars: outcome?.text?.length }),
        )
        expect(request?.text).toBe(requestText)
        expect(outcome?.text).toBe(outcomeText)
      }),
    { timeout: 180_000 },
  )

  integrity.live(
    "stale or type-mismatched pointer references fail closed",
    () =>
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        const database = yield* Database.Service
        const activity = yield* OxpActivity.Service
        const started = yield* activity.begin({
          correlation: { scheme: "test", digest: "stale-pointer-" + Date.now(), scope: "unknown" },
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          startedAt: 1,
        })
        yield* database.db
          .insert(OxpHistoryPayloadTable)
          .values({ invocation_id: started.invocationID, activity_id: started.activityID, admitted_seq: 999 })
          .run()
          .pipe(Effect.orDie)
        const missing = yield* Effect.exit(readHistoryPayload(started.invocationID))
        const missingCause = missing._tag === "Failure" ? Cause.squash(missing.cause) : undefined
        console.log(
          "[graph-red] stale pointer",
          JSON.stringify({ tag: missing._tag, message: missingCause instanceof Error ? missingCause.message : String(missingCause) }),
        )
        expect(missing._tag).toBe("Failure")

        yield* database.db
          .update(OxpHistoryPayloadTable)
          .set({ activity_id: OxpActivitySchema.nextActivityID() })
          .where(eq(OxpHistoryPayloadTable.invocation_id, started.invocationID as never))
          .run()
          .pipe(Effect.orDie)
        const foreignPointer = yield* Effect.exit(readHistoryPayload(started.invocationID))
        console.log("[graph-red] foreign pointer activity", JSON.stringify({ tag: foreignPointer._tag }))
        expect(foreignPointer._tag).toBe("Failure")

        const typed = yield* activity.begin({
          correlation: { scheme: "test", digest: "typed-pointer-" + Date.now(), scope: "unknown" },
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          startedAt: 1,
        })
        yield* OxpHistoryRecorder.admit(events, {
          activityID: typed.activityID,
          invocationID: typed.invocationID,
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          request: { order: "admitted" },
          turnKind: "attributed",
          startedAt: 1,
        })
        yield* OxpHistoryRecorder.settle(events, {
          activityID: typed.activityID,
          invocationID: typed.invocationID,
          status: "success",
          outcome: { order: "settled" },
          completedAt: 2,
        })
        yield* database.db
          .update(OxpHistoryPayloadTable)
          .set({ admitted_seq: 1, settled_seq: 0 })
          .where(eq(OxpHistoryPayloadTable.invocation_id, typed.invocationID as never))
          .run()
          .pipe(Effect.orDie)
        const mismatched = yield* Effect.exit(readHistoryPayload(typed.invocationID))
        console.log("[graph-red] type-mismatched pointer", JSON.stringify({ tag: mismatched._tag }))
        expect(mismatched._tag).toBe("Failure")
      }),
    { timeout: 120_000 },
  )

  integrity.live(
    "pointer remains readable after a fresh database reopen",
    () =>
      Effect.gen(function* () {
        const events = yield* EventV2.Service
        const database = yield* Database.Service
        const activity = yield* OxpActivity.Service
        const started = yield* activity.begin({
          correlation: { scheme: "test", digest: "restart-" + Date.now(), scope: "unknown" },
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          startedAt: 1,
        })
        yield* OxpHistoryRecorder.admit(events, {
          activityID: started.activityID,
          invocationID: started.invocationID,
          hostRunID: "host-red",
          plane: "augmentation",
          tool: "read",
          request: { restart: true },
          turnKind: "attributed",
          startedAt: 1,
        })
        const before = yield* pointerFor(String(started.invocationID))
        expect(before?.admitted_seq).not.toBeNull()
        const reopened = yield* Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(Database.layerFromPath(database.filename))
            return yield* Effect.provide(pointerFor(String(started.invocationID)), context)
          }),
        )
        console.log(
          "[graph-red] restart pointer",
          JSON.stringify({ before: before?.admitted_seq, after: reopened?.admitted_seq }),
        )
        expect(reopened?.admitted_seq).toBe(before?.admitted_seq)
        expect(reopened?.activity_id).toBe(before?.activity_id)
      }),
    { timeout: 120_000 },
  )

  reader.live(
    "pointerless fallback exceeds the 4096 candidate bound while exact pointer succeeds",
    () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const activityID = OxpActivitySchema.nextActivityID()
        const invocationID = OxpActivitySchema.nextInvocationID()
        yield* database.db
          .insert(OxpParentActivityTable)
          .values({ id: activityID, first_seen_at: 1, last_seen_at: 1 })
          .run()
          .pipe(Effect.orDie)
        yield* database.db
          .insert(OxpInvocationTable)
          .values({
            id: invocationID,
            activity_id: activityID,
            host_run_id: "host-corpus",
            plane: "augmentation",
            tool: "read",
            status: "success",
            time_started: 1,
          })
          .run()
          .pipe(Effect.orDie)

        const admittedDefinition = OxpActivityContract.HistoryEvent.InvocationAdmitted
        const settledDefinition = OxpActivityContract.HistoryEvent.InvocationSettled
        const admittedType = EventV2.versionedType(admittedDefinition.type, admittedDefinition.durable!.version)
        const settledType = EventV2.versionedType(settledDefinition.type, settledDefinition.durable!.version)
        const targetAdmitted = {
          activityID,
          invocationID,
          hostRunID: "host-corpus",
          plane: "augmentation",
          tool: "read",
          request: { target: "admitted" },
          requestProvenance: "original",
          requestPayloadState: "inline",
        }
        const targetSettled = {
          activityID,
          invocationID,
          status: "success",
          outcome: { target: "settled" },
          outcomeProvenance: "original",
          outcomePayloadState: "inline",
        }
        const rows: (typeof EventTable.$inferInsert)[] = [
          { id: EventV2.ID.create(), aggregate_id: activityID, seq: 1, type: admittedType, data: targetAdmitted },
          { id: EventV2.ID.create(), aggregate_id: activityID, seq: 2, type: settledType, data: targetSettled },
        ]
        for (let index = 0; index < 2_048; index++) {
          const other = OxpActivitySchema.nextInvocationID()
          const admittedSeq = 3 + index * 2
          rows.push(
            {
              id: EventV2.ID.create(),
              aggregate_id: activityID,
              seq: admittedSeq,
              type: admittedType,
              data: { activityID, invocationID: other, hostRunID: "host-corpus", plane: "augmentation", tool: "read", request: { other: index }, requestProvenance: "original", requestPayloadState: "inline" },
            },
            {
              id: EventV2.ID.create(),
              aggregate_id: activityID,
              seq: admittedSeq + 1,
              type: settledType,
              data: { activityID, invocationID: other, status: "success", outcome: { other: index }, outcomeProvenance: "original", outcomePayloadState: "inline" },
            },
          )
        }
        yield* database.db
          .insert(EventSequenceTable)
          .values({ aggregate_id: activityID, seq: rows.length })
          .run()
          .pipe(Effect.orDie)
        for (let index = 0; index < rows.length; index += 200) {
          yield* database.db
            .insert(EventTable)
            .values(rows.slice(index, index + 200))
            .run()
            .pipe(Effect.orDie)
        }

        const bounded = yield* Effect.exit(readHistoryPayload(invocationID))
        const boundedCause = bounded._tag === "Failure" ? Cause.squash(bounded.cause) : undefined
        const boundedMessage = boundedCause instanceof Error ? boundedCause.message : String(boundedCause)
        console.log(
          "[graph-red] pointerless corpus",
          JSON.stringify({ tag: bounded._tag, message: boundedMessage.slice(0, 160) }),
        )
        expect(bounded._tag).toBe("Failure")
        expect(boundedMessage).toContain("bounded candidate set")

        yield* database.db
          .insert(OxpHistoryPayloadTable)
          .values({ invocation_id: invocationID, activity_id: activityID, admitted_seq: 1, settled_seq: 2 })
          .run()
          .pipe(Effect.orDie)
        const result = yield* readHistoryPayload(invocationID)
        console.log("[graph-red] pointer corpus", JSON.stringify(result))
        expect(result).toEqual({ request: { target: "admitted" }, outcome: { target: "settled" } })
      }),
    { timeout: 180_000 },
  )

  test(
    "current production graph composition has exactly one projector import and node",
    async () => {
      const serverSource = await Bun.file(
        path.resolve(import.meta.dir, "../../src/server/routes/instance/httpapi/server.ts"),
      ).text()
      const appRuntimeSource = await Bun.file(
        path.resolve(import.meta.dir, "../../src/effect/app-runtime.ts"),
      ).text()
      const activeOxpSource = await Bun.file(
        path.resolve(import.meta.dir, "../../src/oxp/active-runtime.ts"),
      ).text()
      const composition = (source: string) => ({
        imports: [...source.matchAll(/^import \{ OxpHistoryProjector \} from "@opencode-ai\/core\/oxp-activity\/projector"$/gm)].length,
        nodes: [...source.matchAll(/^\s*OxpHistoryProjector\.node,$/gm)].length,
      })
      const result = {
        server: composition(serverSource),
        appRuntime: composition(appRuntimeSource),
        activeOxp: composition(activeOxpSource),
      }
      console.log("[graph-red] production composition", JSON.stringify(result))
      expect(result).toEqual({
        server: { imports: 1, nodes: 1 },
        appRuntime: { imports: 1, nodes: 1 },
        activeOxp: { imports: 1, nodes: 1 },
      })
    },
    30_000,
  )
})
