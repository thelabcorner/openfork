/**
 * §18 item-3 durable reservation tests (executed).
 *
 * Proves: atomic admit/exhaust accounting, content-bound idempotent replay,
 * conflict fail-closed, and that a fresh process/connection on the same
 * database file cannot re-grant a consumed allowance (no refund on restart).
 */
import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { Cause, Effect, Exit } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { RecoveryBudgetDurable } from "@/session/recovery-budget-durable"

const sessionID = SessionSchema.ID.make("ses_durable_budget")
const epoch = { sessionID: String(sessionID), boundary: "msg_durable_checkpoint" }
const outputOf = (text: string) => JSON.stringify({ text })

const withDb = <A, E>(file: string, effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(file)), Effect.scoped))

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: ProjectV2.ID.global,
      slug: "durable-budget",
      directory: "/project",
      title: "Durable budget",
      version: "test",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  return db
})

describe("RecoveryBudgetDurable", () => {
  test("admits to the limit, refuses over it, and charges the compact envelope", async () => {
    const file = path.join(os.tmpdir(), `openfork-durable-${randomUUID()}.db`)
    try {
      const result = await withDb(
        file,
        Effect.gen(function* () {
          const db = yield* seed
          const first = yield* RecoveryBudgetDurable.reserve({ db, epoch, output: outputOf("a".repeat(400)), limitBytes: 500 })
          const second = yield* RecoveryBudgetDurable.reserve({ db, epoch, output: outputOf("b".repeat(300)), limitBytes: 500 })
          const third = yield* RecoveryBudgetDurable.reserve({ db, epoch, output: "{}", limitBytes: 500 })
          return { first, second, third }
        }),
      )
      expect(result.first.status).toBe("admitted")
      expect(result.first.scope).toBe("caller-epoch")
      expect(result.second.status).toBe("exhausted")
      expect(result.second.allowedBytes).toBe(0)
      expect(result.third.status).toBe("exhausted")
      expect(result.third.remainingBytes).toBe(0)
      expect(result.third.note).toContain("smaller original-source reads cannot succeed")
    } finally {
      await fs.rm(file, { force: true })
    }
  })

  test("same call identity replays; different content conflicts without recharging", async () => {
    const file = path.join(os.tmpdir(), `openfork-durable-${randomUUID()}.db`)
    try {
      const result = await withDb(
        file,
        Effect.gen(function* () {
          const db = yield* seed
          const first = yield* RecoveryBudgetDurable.reserve({ db, epoch, output: outputOf("x".repeat(100)), callKey: "call_1", limitBytes: 1000 })
          const replay = yield* RecoveryBudgetDurable.reserve({ db, epoch, output: outputOf("x".repeat(100)), callKey: "call_1", limitBytes: 1000 })
          const conflict = yield* RecoveryBudgetDurable.reserve({ db, epoch, output: outputOf("y".repeat(900)), callKey: "call_1", limitBytes: 1000 })
          return { first, replay, conflict }
        }),
      )
      expect(result.first.status).toBe("admitted")
      expect(result.replay.status).toBe("admitted")
      expect(result.replay.duplicateRequest).toBe(true)
      expect(result.replay.allowedBytes).toBe(result.first.allowedBytes)
      expect(result.conflict.status).toBe("conflict")
      expect(result.conflict.allowedBytes).toBe(0)
    } finally {
      await fs.rm(file, { force: true })
    }
  })

  test("restart/reopen never refunds a consumed allowance", async () => {
    const file = path.join(os.tmpdir(), `openfork-durable-${randomUUID()}.db`)
    try {
      await withDb(
        file,
        Effect.gen(function* () {
          const db = yield* seed
          const admitted = yield* RecoveryBudgetDurable.reserve({ db, epoch, output: outputOf("z".repeat(400)), limitBytes: 500 })
          expect(admitted.status).toBe("admitted")
        }),
      )
      // Fresh connection/process over the same file: the ledger survives.
      const after = await withDb(
        file,
        Effect.gen(function* () {
          const db = yield* seed
          return yield* RecoveryBudgetDurable.reserve({ db, epoch, output: outputOf("q".repeat(300)), limitBytes: 500 })
        }),
      )
      expect(after.status).toBe("exhausted")
      expect(after.allowedBytes).toBe(0)
    } finally {
      await fs.rm(file, { force: true })
    }
  })

  test("concurrent independent connections serialize and cannot double-admit", async () => {
    const file = path.join(os.tmpdir(), `openfork-durable-${randomUUID()}.db`)
    try {
      const reserve = () =>
        withDb(
          file,
          Effect.gen(function* () {
            const db = yield* seed
            return yield* RecoveryBudgetDurable.reserve({ db, epoch, output: outputOf("c".repeat(300)), limitBytes: 500 })
          }),
        )
      const [a, b] = await Promise.all([reserve(), reserve()])
      expect([a.status, b.status].toSorted()).toEqual(["admitted", "exhausted"])
      expect((a.status === "admitted" ? a : b).allowedBytes).toBeGreaterThan(300)
    } finally {
      await fs.rm(file, { force: true })
    }
  })

  test("durable unavailability cannot regrant original source bytes, even for a small request", async () => {
    const broken = { transaction: () => Effect.die(new Error("durable layer unavailable")) } as never
    const epochFallback = { sessionID: "ses_fallback_throttle", boundary: "none" }
    const denied = await Effect.runPromise(
      RecoveryBudgetDurable.reserveOrRefuse({
        db: broken,
        epoch: epochFallback,
        output: outputOf("a".repeat(50)),
        limitBytes: 100,
      }),
    )
    expect(denied.status).toBe("unavailable")
    expect(denied.allowedBytes).toBe(0)
    expect(denied.remainingBytes).toBe(0)
    expect(denied.scope).toBe("caller-epoch")
    const refused = await Effect.runPromise(
      RecoveryBudgetDurable.reserveOrRefuse({
        db: broken,
        epoch: epochFallback,
        output: outputOf("b".repeat(2000)),
        limitBytes: 100,
      }),
    )
    expect(refused.status).toBe("unavailable")
    expect(refused.allowedBytes).toBe(0)
  })

  test("a cancelled durable reservation propagates cancellation, not a fabricated accounting outage", async () => {
    const cancelled = { transaction: () => Effect.interrupt } as never
    const exit = await Effect.runPromiseExit(RecoveryBudgetDurable.reserveOrRefuse({
      db: cancelled,
      epoch: { sessionID: "ses_cancelled_budget", boundary: "none" },
      output: "sensitive original source",
    }))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.hasInterrupts(exit.cause)).toBe(true)
  })
})
