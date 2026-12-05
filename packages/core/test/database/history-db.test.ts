import { expect, test } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { spawn } from "node:child_process"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import {
  Database,
  historyConnectionFile,
  historyDbProbe,
  isHistoryConnection,
  resetHistoryDbProbe,
} from "@opencode-ai/core/database/database"

function graph(filename: string) {
  return AppNodeBuilder.build(LayerNode.group([Database.node]), [
    [Database.node, Database.layerFromPath(filename)],
  ])
}

async function withDb<T>(label: string, body: (filename: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), `openfork-history-db-${label}-`))
  const filename = join(dir, "history.db")
  try {
    return await body(filename)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {})
  }
}

test("historyDb is a cached, WAL, migration-free single connection", async () => {
  await withDb("cached", async (filename) => {
    resetHistoryDbProbe()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const history = yield* database.historyDb!()
          expect(history).not.toBe(database.db)
          expect(yield* database.historyDb!()).toBe(history)
          expect(isHistoryConnection(history)).toBe(true)
          expect(isHistoryConnection(database.db)).toBe(false)
          const expectedPath = yield* Effect.promise(() => realpath(filename))
          expect(historyConnectionFile(history)).toBe(expectedPath)
          const journal = yield* history.get<{ journal_mode: string }>("PRAGMA journal_mode")
          expect(journal?.journal_mode.toLowerCase()).toBe("wal")
          expect(historyDbProbe.opened).toBe(1)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
    expect(historyDbProbe.closed).toBe(1)
  })
})

test("historyDb opens while a peer holds BEGIN IMMEDIATE without wedging", async () => {
  await withDb("peer-lock", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          yield* database.db.run("CREATE TABLE history_probe (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)")
          const peer = new Native(filename)
          try {
            peer.exec("BEGIN IMMEDIATE")
            const startedAt = performance.now()
            const history = yield* database.historyDb!()
            const openMs = performance.now() - startedAt
            expect(openMs).toBeLessThan(2_000)
            expect(peer.inTransaction).toBe(true)
            peer.exec("COMMIT")
            yield* history.run("INSERT INTO history_probe (id, value) VALUES (1, 1)")
            const row = yield* database.db.get<{ value: number }>(
              "SELECT value FROM history_probe WHERE id = 1",
            )
            expect(row?.value).toBe(1)
          } finally {
            try {
              if (peer.inTransaction) peer.exec("ROLLBACK")
            } catch {}
            peer.close()
          }
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("historyDb does not pin the WAL and a primary PASSIVE checkpoint succeeds", async () => {
  await withDb("checkpoint", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const history = yield* database.historyDb!()
          yield* database.db.run("CREATE TABLE history_probe (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)")
          yield* history.run("INSERT INTO history_probe (id, value) VALUES (1, 1)")
          const checkpoint = yield* database.db.get<{ busy: number }>("PRAGMA wal_checkpoint(PASSIVE)")
          expect(checkpoint?.busy).toBe(0)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("historyDb reports missing schema instead of running migrations or DDL", async () => {
  await withDb("schema", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          yield* database.db.run("DROP TABLE event")
          const exit = yield* Effect.exit(database.historyDb!())
          expect(Exit.isFailure(exit)).toBe(true)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("historyDb teardown closes the connection and a new layer can reopen it", async () => {
  await withDb("teardown", async (filename) => {
    resetHistoryDbProbe()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          yield* database.historyDb!()
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
    expect(historyDbProbe.opened).toBe(1)
    expect(historyDbProbe.closed).toBe(1)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const history = yield* database.historyDb!()
          expect(isHistoryConnection(history)).toBe(true)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
    expect(historyDbProbe.opened).toBe(2)
    expect(historyDbProbe.closed).toBe(2)
  })
})

test("in-memory historyDb aliases the primary connection", async () => {
  resetHistoryDbProbe()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* Database.Service
        const history = yield* database.historyDb!()
        expect(history).toBe(database.db)
        expect(isHistoryConnection(history)).toBe(true)
        expect(historyConnectionFile(history)).toBe(":memory:")
      }),
    ).pipe(Effect.provide(graph(":memory:"))),
  )
})

test("historyDb write under a held writer is bounded and does not wedge the peer", async () => {
  await withDb("busy", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          yield* database.db.run("CREATE TABLE history_probe (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)")
          const history = yield* database.historyDb!()
          const peer = new Native(filename)
          try {
            peer.exec("BEGIN IMMEDIATE")
            const startedAt = performance.now()
            yield* Effect.exit(
              Effect.timeoutOption(
                history.run("INSERT INTO history_probe (id, value) VALUES (1, 1)"),
                2_000,
              ),
            )
            const elapsed = performance.now() - startedAt
            expect(elapsed).toBeLessThan(2_000)
            expect(peer.inTransaction).toBe(true)
            peer.exec("COMMIT")
            yield* history.run("INSERT INTO history_probe (id, value) VALUES (2, 2)")
            const row = yield* database.db.get<{ count: number }>(
              "SELECT COUNT(*) AS count FROM history_probe",
            )
            expect(row?.count).toBeGreaterThanOrEqual(1)
          } finally {
            try {
              if (peer.inTransaction) peer.exec("ROLLBACK")
            } catch {}
            peer.close()
          }
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})

test("historyDb reopens cleanly after a child exits with an uncommitted WAL write", async () => {
  await withDb("crash", async (filename) => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          yield* database.db.run("CREATE TABLE history_probe (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)")
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
    const script = join(dirname(filename), "crash-child.ts")
    await writeFile(
      script,
      [
        'import { Database } from "bun:sqlite"',
        "const db = new Database(process.argv[2])",
        'db.exec("PRAGMA busy_timeout = 25")',
        'db.exec("BEGIN IMMEDIATE")',
        'db.exec("INSERT INTO history_probe (id, value) VALUES (99, 99)")',
        "process.exit(0)",
      ].join("\n"),
      "utf8",
    )
    const child = spawn(process.execPath, [script, filename], { cwd: process.cwd(), stdio: "ignore" })
    await new Promise<void>((resolve) => child.on("exit", () => resolve()))
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Database.Service
          const history = yield* database.historyDb!()
          expect(isHistoryConnection(history)).toBe(true)
          const integrity = yield* database.db.all<{ integrity_check: string }>("PRAGMA integrity_check")
          expect(integrity[0]?.integrity_check).toBe("ok")
          const row = yield* database.db.get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM history_probe WHERE id = 99",
          )
          expect(row?.count).toBe(0)
        }),
      ).pipe(Effect.provide(graph(filename))),
    )
  })
})
