/**
 * P0 discriminating test: SQLite WAL writer lock vs OpenFork primary
 * connection-permit coupling vs JavaScript event-loop freeze.
 *
 * H1: unrelated primary SELECT waits behind a blocked writer BEGIN on the
 * primary connection; independent readDb serves committed snapshot promptly.
 * H0: the entire database or JS event loop is blocked, so both reads stall.
 * Conditions: hold 0 (control), hold 2600ms (treatment), same file-backed WAL
 * backend and SQL query; test-only data, no installed DB/host.
 *
 * Frozen metric: response-time elapsedMs of SELECT 1 separately on primary
 * and readDb, with successful UPDATE and observed child LOCKED/RELEASED.
 * The 0/2600 comparison is a mechanism test, not a p95 estimate.
 */
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { join, resolve } from "node:path"
import { Effect, Exit, Fiber } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database, type DatabaseShape } from "@opencode-ai/core/database/database"

const scratch = resolve(import.meta.dir, "../node_modules/.cache/openfork-performance/oxp-wal-read-isolation")
const childPath = resolve(import.meta.dir, "fixtures/oxp-wal-read-isolation-child.ts")
const graph = (file: string) => AppNodeBuilder.build(
  LayerNode.group([Database.node]),
  [[Database.node, Database.layerFromPath(file)]],
)
type WriterHandle = { readonly proc: ChildProcessWithoutNullStreams; readonly closed: Promise<void> }

async function stopWriter(writer: WriterHandle): Promise<void> {
  const waitForClose = (timeoutMs: number) => new Promise<boolean>((resolveClosed) => {
    const timer = setTimeout(() => resolveClosed(false), timeoutMs)
    void writer.closed.then(() => {
      clearTimeout(timer)
      resolveClosed(true)
    })
  })
  const running = () => writer.proc.exitCode === null && writer.proc.signalCode === null
  if (running()) writer.proc.kill()
  if (await waitForClose(5_000)) return
  // Cleanup only the child this fixture spawned. An abnormal forced cleanup
  // remains a fixture failure even if the second bounded wait observes close.
  if (running()) writer.proc.kill("SIGKILL")
  if (!(await waitForClose(5_000))) throw new Error("owned writer did not close after forced cleanup")
  throw new Error("owned writer required forced cleanup")
}

async function acquireWriter(file: string, holdMs: number): Promise<WriterHandle> {
  const proc = spawn(process.execPath, [childPath, file, String(holdMs)], {
    cwd: resolve(import.meta.dir, ".."), windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  })
  // Subscribe before readiness or cleanup can race with an early child exit.
  const closed = new Promise<void>((resolveClosed) => proc.once("close", () => resolveClosed()))
  const writer = { proc, closed }
  let output = ""
  let errors = ""
  proc.stderr.on("data", (data) => { errors += String(data) })
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error("writer readiness timeout: " + output + " " + errors))
    }, 10_000)
    const complete = (error?: Error) => {
      clearTimeout(timer)
      if (error) rejectReady(error)
      else resolveReady()
    }
    proc.stdout.on("data", (data) => {
      output += String(data)
      if (output.includes("LOCKED")) complete()
    })
    proc.once("error", complete)
    proc.once("exit", (code) => {
      if (!output.includes("LOCKED")) complete(new Error("writer exited before LOCKED: " + code + " " + errors))
    })
  }).catch(async (error) => {
    try { await stopWriter(writer) }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "writer readiness and cleanup failed") }
    throw error
  })
  return writer
}
function meter(sqlite: Pick<DatabaseShape, "get">) {
  return Effect.gen(function* () {
    const before = performance.now()
    const response = yield* Effect.exit(sqlite.get<{ one: number }>("SELECT 1 AS one"))
    return { elapsedMs: Math.round((performance.now() - before) * 1000) / 1000, ok: Exit.isSuccess(response) }
  })
}
async function runScenario(holdMs: number) {
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, "read-"))
  const file = join(dir, "routing.db")
  try {
    return await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const database = yield* Database.Service
      expect(database.readDb).not.toBe(database.db)
      yield* database.db.run("CREATE TABLE IF NOT EXISTS p0_read_isolation_probe (id INTEGER PRIMARY KEY, value INTEGER)")
      yield* database.db.run("INSERT INTO p0_read_isolation_probe (id, value) VALUES (1, 0)")
      const child = yield* Effect.promise(() => acquireWriter(file, holdMs))
      try {
        const write = yield* Effect.forkScoped(Effect.exit(database.db.transaction(
          (tx) => tx.run("UPDATE p0_read_isolation_probe SET value = value + 1 WHERE id = 1"),
          { behavior: "immediate" },
        )))
        yield* Effect.sleep("350 millis")
        const primary = yield* Effect.forkScoped(meter(database.db))
        const independent = yield* Effect.forkScoped(meter(database.readDb))
        const [onPrimary, onReadDb, writeOutcome] = yield* Effect.all([
          Fiber.join(primary), Fiber.join(independent), Fiber.join(write),
        ], { concurrency: "unbounded" })
        expect(Exit.isSuccess(writeOutcome)).toBe(true)
        expect(onPrimary.ok).toBe(true)
        expect(onReadDb.ok).toBe(true)
        const row = yield* database.readDb.get<{ value: number }>(
          "SELECT value FROM p0_read_isolation_probe WHERE id = 1",
        )
        expect(row?.value).toBe(2)
        return { holdMs, primaryMs: onPrimary.elapsedMs, readDbMs: onReadDb.elapsedMs }
      } finally {
        yield* Effect.promise(() => stopWriter(child))
      }
    }).pipe(Effect.provide(graph(file)))))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}
test("uncontended control: primary and readDb both return committed results", async () => {
  const result = await runScenario(0)
  console.log("P0-READ-CONTROL", JSON.stringify(result))
  expect(result.primaryMs).toBeLessThan(500)
  expect(result.readDbMs).toBeLessThan(500)
}, 120_000)
test("held writer: primary permit delays SELECT while independent readDb remains responsive", async () => {
  const result = await runScenario(2600)
  console.log("P0-READ-TREATMENT", JSON.stringify(result))
  expect(result.primaryMs).toBeGreaterThan(1200)
  expect(result.readDbMs).toBeLessThan(500)
}, 120_000)
