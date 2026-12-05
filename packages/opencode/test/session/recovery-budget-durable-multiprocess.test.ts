/**
 * §18 multi-PROCESS durable reservation stress (executed).
 *
 * Spawns independent Bun processes against one database file. Proves:
 *  - concurrent processes cannot over-admit past the limit;
 *  - the same call identity across processes admits exactly once (idempotent);
 *  - every process sees a durable decision (no per-process reset).
 */
import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionRecoveryBudgetTable, SessionTable } from "@opencode-ai/core/session/sql"

const sessionID = SessionSchema.ID.make("ses_multiprocess_budget")
const boundary = "msg_multiprocess_checkpoint"
const child = path.resolve(import.meta.dir, "../fixtures/reserve-child.ts")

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
      slug: "multiprocess-budget",
      directory: "/project",
      title: "Multiprocess budget",
      version: "test",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

type Receipt = {
  status: string
  allowedBytes: number
  requestedBytes: number
  duplicateRequest: boolean
}

const usedBytes = (file: string) =>
  withDb(
    file,
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const row = yield* db
        .select()
        .from(SessionRecoveryBudgetTable)
        .where(eq(SessionRecoveryBudgetTable.id, `${String(sessionID)}\u0000${boundary}`))
        .get()
        .pipe(Effect.orDie)
      return row?.used_bytes ?? -1
    }),
  )

async function spawnReserve(file: string, bytes: number, limit: number, callKey?: string, mode?: "memory"): Promise<Receipt> {
  const proc = Bun.spawn(
    ["bun", child, file, String(sessionID), boundary, String(bytes), String(limit), callKey ?? "", mode ?? "durable"],
    { cwd: path.resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe", env: { ...process.env } },
  )
  const out = await new Response(proc.stdout).text()
  const err = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`child failed (${code}): ${err}`)
  return JSON.parse(out.trim().split("\n").at(-1)!) as Receipt
}

describe("RecoveryBudgetDurable multi-process", () => {
  test("durable is REQUIRED: process-local ledgers double-spend across processes", async () => {
    const file = path.join(os.tmpdir(), `openfork-multiprocess-${randomUUID()}.db`)
    try {
      await withDb(file, seed)
      // Same corpus and limit as the durable test below, but each process uses
      // only the in-memory policy: every process starts fresh, so all admit.
      const memory = await Promise.all(Array.from({ length: 6 }, () => spawnReserve(file, 120, 500, undefined, "memory")))
      expect(memory.every((receipt) => receipt.status === "admitted")).toBe(true)
      expect(memory.reduce((sum, receipt) => sum + receipt.allowedBytes, 0)).toBeGreaterThan(500)
    } finally {
      await fs.rm(file, { force: true })
    }
  }, 120_000)

  test("independent processes cannot over-admit past the limit", async () => {
    const file = path.join(os.tmpdir(), `openfork-multiprocess-${randomUUID()}.db`)
    try {
      await withDb(file, seed)
      const receipts = await Promise.all(Array.from({ length: 6 }, () => spawnReserve(file, 120, 500)))
      const charged = receipts.reduce((sum, receipt) => sum + receipt.allowedBytes, 0)
      const exhausted = receipts.filter((receipt) => receipt.status === "exhausted")
      expect(receipts.some((receipt) => receipt.status === "admitted")).toBe(true)
      expect(exhausted.length).toBeGreaterThan(0)
      // Exhausted processes admit nothing; the envelope charge is reflected in
      // the durable ledger, not in allowedBytes.
      for (const receipt of exhausted) expect(receipt.allowedBytes).toBe(0)
      expect(charged).toBeLessThanOrEqual(500)
      const after = await usedBytes(file)
      expect(after).toBeLessThanOrEqual(500)
      expect(after).toBeGreaterThanOrEqual(charged)

      // Fresh process after ALL children exited sees the same ledger and cannot
      // re-grant the consumed allowance (restart/no-refund in the same run).
      const later = await spawnReserve(file, 120, 500)
      expect(later.status).toBe("exhausted")
      expect(await usedBytes(file)).toBe(after)
    } finally {
      await fs.rm(file, { force: true })
    }
  }, 120_000)

  test("the same call identity admits exactly once across processes", async () => {
    const file = path.join(os.tmpdir(), `openfork-multiprocess-${randomUUID()}.db`)
    try {
      await withDb(file, seed)
      const receipts = await Promise.all(Array.from({ length: 5 }, () => spawnReserve(file, 120, 1000, "shared_call")))
      expect(receipts.every((receipt) => receipt.status === "admitted")).toBe(true)
      expect(receipts.filter((receipt) => receipt.duplicateRequest === false)).toHaveLength(1)
      const single = receipts.find((receipt) => receipt.duplicateRequest === false)!
      expect(await usedBytes(file)).toBe(single.allowedBytes)
    } finally {
      await fs.rm(file, { force: true })
    }
  }, 120_000)
})
