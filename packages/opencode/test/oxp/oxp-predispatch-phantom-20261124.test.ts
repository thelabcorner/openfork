/**
 * P0 pre-dispatch OXP activity phantom oracle.
 *
 * This is a disposable, file-backed WAL fixture. A real second OS process holds
 * SQLite's single WAL writer while the recorder's mandatory history admission
 * fails. The already-committed invocation must not be silently treated as a
 * successful tool, and an unavailable compensation write must remain visible as
 * `running` until durable recovery settles the exact invocation.
 *
 * No production database, installed app, sidecar, Session or approved root is
 * touched.
 */
import { afterAll, beforeEach, describe, expect } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Exit, Fiber, Layer } from "effect"
import { sql } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { Global } from "@opencode-ai/core/global"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { RuntimeOwner } from "@opencode-ai/core/runtime-owner"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { OxpActivityIdentity } from "@/oxp/activity-identity"
import { OxpActivityRecorder } from "@/oxp/activity-recorder"
import { pollWithTimeout, testEffect } from "../lib/effect"

const suite = path.join(os.tmpdir(), `openfork-oxp-predispatch-phantom-${randomUUID()}`)
const dbFile = path.join(suite, "phantom.sqlite")
const configDir = path.join(suite, "config")
const stateDir = path.join(suite, "state")
const writerScript = path.join(import.meta.dir, "oxp-activity-admission-writer.ts")
const crashChildScript = path.join(import.meta.dir, "fixtures/oxp-predispatch-crash-child.ts")
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const fakeIdentity = Layer.succeed(
  OxpActivityIdentity.Service,
  OxpActivityIdentity.Service.of({
    pseudonymize: (correlation) =>
      Effect.succeed({
        scheme: correlation.scheme,
        digest: "digest:" + Buffer.from(correlation.scheme + "\0" + correlation.value).toString("base64url"),
        scope: correlation.scope,
      }),
  }),
)

const correlation = (value: string) => ({ scheme: "openai/session", value, scope: "conversation" }) as const

let historyGate: Promise<void> | undefined
let releaseHistory: (() => void) | undefined
let historyPublishAttempts = 0

function resetHistoryGate() {
  historyPublishAttempts = 0
  historyGate = new Promise<void>((resolve) => {
    releaseHistory = resolve
  })
}

const failingHistoryEvent = Layer.mock(EventV2.Service)({
  publish: <D extends never>(definition: D & { readonly type: string }, data: unknown) => {
    const type = (definition as unknown as { readonly type: string }).type
    if (type === OxpActivityContract.HistoryEvent.InvocationAdmitted.type) {
      historyPublishAttempts++
      return Effect.promise(() => historyGate!).pipe(
        Effect.andThen(Effect.die(new Error("synthetic mandatory history admission failure"))),
      )
    }
    return Effect.succeed({ id: "evt-test", type, data } as never)
  },
} as unknown as Parameters<typeof Layer.mock>[1])

const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    OxpActivity.node,
    OxpActivityRecorder.node,
    OxpActivityInspection.node,
    RuntimeOwner.node,
  ]),
  [
    [Database.node, Database.layerFromPath(dbFile)],
    [Global.node, Global.layerWith({ config: configDir, state: stateDir })],
    [OxpActivityIdentity.node, fakeIdentity],
    [EventV2.node, failingHistoryEvent],
  ],
)

const it = testEffect(layer)

interface WriterHandle {
  readonly child: ReturnType<typeof spawn>
  readonly waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<void>
  readonly done: Promise<number | null>
}

function startWriter(durationMs: number): WriterHandle {
  const child = spawn(
    process.execPath,
    [writerScript, dbFile, "hold", String(durationMs)],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  )
  let output = ""
  let errors = ""
  const waiters: Array<() => void> = []
  child.stdout?.on("data", (chunk) => {
    output += String(chunk)
    for (const waiter of waiters.splice(0)) waiter()
  })
  child.stderr?.on("data", (chunk) => {
    errors += String(chunk)
  })
  const waitFor = async (pattern: RegExp, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs
    while (!pattern.test(output)) {
      if (Date.now() >= deadline) throw new Error(`writer readiness timeout: ${output} ${errors}`)
      await new Promise<void>((resolve) => {
        waiters.push(resolve)
        setTimeout(resolve, 25)
      })
    }
  }
  const done = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)))
  return { child, waitFor, done }
}

async function stopWriter(writer: WriterHandle | undefined) {
  if (!writer) return
  if (writer.child.exitCode === null) writer.child.kill()
  await Promise.race([writer.done, sleep(3_000)])
  if (writer.child.exitCode === null && writer.child.pid) {
    spawnSync("taskkill", ["/pid", String(writer.child.pid), "/T", "/F"], { stdio: "ignore" })
  }
}

beforeEach(async () => {
  await fs.rm(suite, { recursive: true, force: true })
  await fs.mkdir(configDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })
  resetHistoryGate()
})

afterAll(async () => {
  await fs.rm(suite, { recursive: true, force: true }).catch(() => {})
})

describe("OXP pre-dispatch phantom", () => {
  it.live(
    "a crash between the activity commit and history admission is recoverable by exact host generation",
    Effect.gen(function* () {
      const activity = yield* OxpActivity.Service
      const inspection = yield* OxpActivityInspection.Service

      const child = spawn(process.execPath, [crashChildScript, dbFile, configDir, stateDir], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
      let stdout = ""
      let stderr = ""
      child.stdout?.on("data", (chunk) => { stdout += String(chunk) })
      child.stderr?.on("data", (chunk) => { stderr += String(chunk) })
      const exitCode = yield* Effect.promise(() => new Promise<number | null>((resolve) => child.on("exit", resolve)))
      expect(exitCode).toBe(0)

      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1)
      expect(line).toBeDefined()
      const info = JSON.parse(line!) as {
        hostRunID: string
        activityID: string
        invocationID: string
      }

      const activityID = OxpActivitySchema.ActivityID.make(info.activityID)
      const invocationID = OxpActivitySchema.InvocationID.make(info.invocationID)
      const before = yield* inspection.invocations({ activityID })
      expect(before.items.find((item) => item.id === invocationID)?.status).toBe("running")

      const interrupted = yield* activity.interruptHostRun(info.hostRunID)
      expect(interrupted).toBe(1)
      const after = yield* inspection.invocations({ activityID })
      expect(after.items.find((item) => item.id === invocationID)?.status).toBe("interrupted")
      expect(after.items.find((item) => item.id === invocationID)?.error_code).toBe("OXP_HOST_INTERRUPTED")
      expect(historyPublishAttempts).toBe(0)
      expect(stderr).toBe("")
    }),
    { timeout: 30_000 },
  )

  it.live(
    "a failed history admission with an unavailable compensation write is retried by the current host and preserves the causal receipt",
    Effect.gen(function* () {
      const database = yield* Database.Service
      const activity = yield* OxpActivity.Service
      const recorder = yield* OxpActivityRecorder.Service
      const inspection = yield* OxpActivityInspection.Service
      const runtime = yield* RuntimeOwner.Service

      yield* database.db.run(sql`CREATE TABLE IF NOT EXISTS oxp_admission_bench_writer (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)`)
      yield* database.db.run(sql`INSERT OR IGNORE INTO oxp_admission_bench_writer (id, value) VALUES (1, 0)`)

      const beginFiber = yield* Effect.forkChild(
        recorder.begin({
          parentCorrelation: correlation("phantom-parent"),
          tool: "read",
          args: { path: "src/index.ts" },
        }),
      )

      const running = yield* pollWithTimeout(
        Effect.gen(function* () {
          const activities = yield* inspection.list()
          for (const row of activities) {
            const page = yield* inspection.invocations({ activityID: row.id })
            const invocation = page.items.find((item) => item.status === "running")
            if (invocation) return { activityID: row.id, invocationID: invocation.id }
          }
          return undefined
        }),
        "recorder did not commit a running invocation before history admission",
        "5 seconds",
      )

      // Hold the single WAL writer only after activity.begin has committed.
      // History admission then fails, but the compensation settle cannot write
      // until this peer releases the writer. This is the source-level limit:
      // activityDb and EventV2 are separate native connections to the SAME WAL.
      const writer = startWriter(1_800)
      try {
        yield* Effect.promise(() => writer.waitFor(/LOCKED/))
        releaseHistory!()
        const exit = yield* Fiber.await(beginFiber)
        expect(Exit.isFailure(exit)).toBe(true)

        const stillRunning = yield* inspection.invocations({ activityID: running.activityID })
        expect(stillRunning.items.find((item) => item.id === running.invocationID)?.status).toBe("running")
      } finally {
        yield* Effect.promise(() => stopWriter(writer))
      }

      // Once the peer writer releases, the recorder's scoped exact-invocation
      // retry must settle only this pre-dispatch invocation with the original
      // causal error. It must not create a second history event or replay a tool.
      const recovered = yield* pollWithTimeout(
        Effect.gen(function* () {
          const page = yield* inspection.invocations({ activityID: running.activityID })
          const row = page.items.find((item) => item.id === running.invocationID)
          return row?.status === "failed" ? row : undefined
        }),
        "late compensation retry did not settle the exact invocation",
        "10 seconds",
      )
      expect(recovered.error_code).toBe("OXP_HISTORY_UNAVAILABLE")

      // Recovery is idempotent and must not overwrite a settled row or publish
      // a duplicate history event.
      expect(yield* activity.interruptHostRun(runtime.id)).toBe(0)
      expect(historyPublishAttempts).toBe(1)
    }),
    { timeout: 30_000 },
  )
})
