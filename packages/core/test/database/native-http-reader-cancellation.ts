/**
 * Isolated real Node HTTP -> Effect route -> production lease pool ->
 * native read-only SQLite subprocess cancellation gate. Build for Node, not
 * Bun; run in Node 24 or a genuine Electron utility process.
 * No application profile, user DB, providers, or installed app.
 */
import assert from "node:assert/strict"
import { createServer, get } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { NodeHttpServer } from "@effect/platform-node"
import { HttpRouter, HttpServerResponse } from "effect/unstable/http"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { layer as sqliteNodeLayer } from "../../src/database/sqlite.node"
import { Sqlite } from "../../src/database/sqlite"
import { makeLeasedReaderPool } from "../../src/database/scan-read-pool"

assert.equal(process.versions.node.split(".")[0], "24")
assert(!process.versions.bun, "Run in the real native runtime")
const root = mkdtempSync(join(tmpdir(), "openfork-native-http-cancel-"))
const filename = join(root, "fixture.sqlite")
const writer = new DatabaseSync(filename)
const runaway = "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r WHERE n < 800000000) SELECT sum(n) AS total FROM r"
const timeout = <A, E, R>(work: Effect.Effect<A, E, R>, message: string, duration = 2000) =>
  work.pipe(Effect.timeoutOrElse({ duration, orElse: () => Effect.die(new Error(message)) }))
const interrupted = (exit: Exit.Exit<unknown, unknown>) => Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
const round = (n: number) => Math.round(n * 1000) / 1000
let evidence: string
try {
  writer.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; CREATE TABLE proof(v INTEGER NOT NULL); INSERT INTO proof VALUES (67)")
  const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Effect.scope
    const pool = yield* makeLeasedReaderPool(2, (slot) => Effect.gen(function* () {
      const context = yield* Layer.buildWithScope(sqliteNodeLayer({
        filename, readonly: true, permitLane: "scan-pool", disableWAL: true,
        checkpointOnClose: false, queryTimeoutMs: 10000,
      }), scope)
      const reader = yield* EffectDrizzleSqlite.makeWithDefaults().pipe(Effect.provide(context))
      const native = Context.get(context, Sqlite.Native) as { activitySnapshot(): string }
      return { slot, reader, activity: () => native.activitySnapshot() }
    }).pipe(Effect.orDie), 5000, 1)
    const bulk = { workload: "analytics" as const }
    const foreground = { workload: "interactive-timeline" as const }
    const held = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const bulkHolder = yield* Effect.forkScoped(pool.withLease((conn) => Effect.gen(function* () {
      assert.deepEqual(yield* conn.reader.get("SELECT v FROM proof"), { v: 67 })
      yield* Deferred.succeed(held, undefined)
      yield* Deferred.await(release)
    }), bulk))
    yield* timeout(Deferred.await(held), "bulk lease did not enter", 5000)
    // Warm the distinct foreground slot and record its identity before races.
    const foregroundSlot = yield* pool.withLease(conn => Effect.gen(function* () {
      assert.deepEqual(yield* conn.reader.get("SELECT v FROM proof"), { v: 67 })
      return conn.slot
    }), foreground)

    const queued = yield* Deferred.make<void>()
    const queuedExit = yield* Deferred.make<boolean>()
    const active = yield* Deferred.make<{ slot: number; activity: () => string }>()
    const activeExit = yield* Deferred.make<boolean>()
    let abandonedBodies = 0
    let nativeReturned = false
    const router = yield* HttpRouter.make
    yield* router.add("GET", "/queued", Deferred.succeed(queued, undefined).pipe(
      Effect.andThen(pool.withLease(() => Effect.sync(() => {
        abandonedBodies++
        return HttpServerResponse.empty()
      }), bulk)),
      Effect.onExit(exit => Deferred.succeed(queuedExit, interrupted(exit))),
    ))
    yield* router.add("GET", "/active", pool.withLease(conn =>
      conn.reader.transaction(tx => Effect.gen(function* () {
        assert.deepEqual(yield* tx.get("SELECT v FROM proof"), { v: 67 })
        yield* Deferred.succeed(active, { slot: conn.slot, activity: conn.activity })
        yield* tx.get(runaway)
        nativeReturned = true
        return HttpServerResponse.empty()
      }), { behavior: "deferred" }), foreground).pipe(
        Effect.onExit(exit => Deferred.succeed(activeExit, interrupted(exit))),
        Effect.orDie,
      ))
    yield* router.add("GET", "/read", pool.withLease(conn => Effect.gen(function* () {
      const row = yield* conn.reader.get<{v:number}>("SELECT v FROM proof")
      return HttpServerResponse.jsonUnsafe({ slot: conn.slot, row })
    }), foreground).pipe(Effect.orDie))
    const nativeServer = createServer()
    const listener = yield* NodeHttpServer.make(() => nativeServer, {
      host: "127.0.0.1", port: 0, gracefulShutdownTimeout: "1 second",
    })
    assert(listener.address._tag === "TcpAddress")
    const origin = "http://127.0.0.1:" + listener.address.port
    yield* listener.serve(router.asHttpEffect())
    const socket = (route: string) => Effect.acquireRelease(Effect.sync(() => {
      const request = get(origin + route, { agent: false }, response => response.resume())
      request.on("error", () => {})
      return request
    }), request => Effect.sync(() => { request.destroy() }))
    const read = () => Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(origin + "/read", { signal, headers: { connection: "close" } })
        assert.equal(response.status, 200)
        return await response.json() as { slot: number; row: { v: number } }
      }, catch: e => e,
    })
    const client = yield* socket("/queued")
    yield* timeout(Deferred.await(queued), "queued HTTP route did not enter")
    let start = performance.now()
    client.destroy()
    assert.equal(yield* timeout(Deferred.await(queuedExit), "queued HTTP cancellation was not propagated"), true)
    const queuedCancelMs = round(performance.now() - start)
    assert.equal(abandonedBodies, 0)
    // Keep the bulk holder alive so the active and follow-up requests must
    // reuse the other slot. The native scan has opened a WAL read snapshot.
    const executing = yield* socket("/active")
    const owner = yield* timeout(Deferred.await(active), "native active route did not enter")
    assert.equal(owner.slot, foregroundSlot)
    yield* timeout(Effect.gen(function* () {
      while (!owner.activity().includes("processSql=WITH processPending=1")) yield* Effect.sleep(5)
    }), "native statement never dispatched")
    writer.exec("UPDATE proof SET v=68")
    assert.equal((writer.prepare("SELECT v FROM proof").get() as {v:number}).v, 68)
    start = performance.now()
    executing.destroy()
    assert.equal(yield* timeout(Deferred.await(activeExit), "active HTTP cancellation was not propagated"), true)
    const activeCancelMs = round(performance.now() - start)
    assert.equal(nativeReturned, false)
    assert(owner.activity().includes("processPending=0"))
    start = performance.now()
    const successor = yield* timeout(read(), "cancelled native reader did not recover")
    const recoveryMs = round(performance.now() - start)
    assert.deepEqual(successor, { slot: foregroundSlot, row: { v: 68 } })
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(bulkHolder)
    assert.equal(abandonedBodies, 0)
    assert.deepEqual(yield* pool.withLease(conn => conn.reader.get("SELECT v FROM proof"), bulk), { v: 68 })
    // This is a disposable WAL only. Observe checkpoint success after both
    // readers have relinquished their snapshots.
    const checkpoint = writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number; checkpointed: number }
    assert.equal(checkpoint.busy, 0)
    assert.equal(checkpoint.log, 0)
    return { queuedCancelMs, activeCancelMs, recoveryMs, sameSlot: true, writerProgress: true, checkpointReleased: true,
      abandonedBodies, nativeReturned }
  })))
  evidence = "NATIVE_HTTP_READER_CANCEL_RESULT " + JSON.stringify({
    passed: true, node: process.versions.node, electron: process.versions.electron ?? null, ...result,
  })
} finally {
  writer.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
// Publish success only after scoped scanner shutdown and fixture deletion.
// Electron utilityProcess owns an IPC keepalive; like the real sidecar,
// explicitly exit only after the cleanup barrier has completed.
await new Promise<void>((resolve, reject) => process.stdout.write(evidence + "\n", error => error ? reject(error) : resolve()))
if (process.versions.electron) process.exit(0)
