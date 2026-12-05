import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerAdmissionCoordinator } from "@opencode-ai/core/oxp-activity/ledger-admission-coordinator"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "oxp-ledger-p6-bounded-admission-"))
  const main = join(dir, "native.db")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_session_probe (id INTEGER PRIMARY KEY)")
  native.close()
  const canonicalMainFilename = await realpath(main)
  const expected = { canonicalMainFilename, manifestDigest: "b6".repeat(32), generation: 61 }
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const target = new Sqlite(ledger, { create: true })
  target.exec("PRAGMA journal_mode=WAL")
  for (const step of OxpLedgerSchema.reviewedSnapshot().statements) target.exec(step.sql)
  for (const step of OxpLedgerDispatch.REVIEWED_DDL) target.exec(step.sql)
  target.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  target.exec(OxpLedgerGeneration.MIGRATION_DDL)
  target.query("INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,61,?,?,'active',1000,2000)")
    .run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  target.close()
  return { main, ledger, expected, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }) }
}

function prepared(label: string) {
  return OxpLedgerCall.prepare({
    turnKind: "attributed",
    beginning: {
      invocationID: OxpActivitySchema.nextInvocationID(),
      startedAt: Date.now(),
      correlation: { scheme: "mcp-session-id", digest: "queue-" + label, scope: "unknown" },
      hostRunID: "p6-admission-worker",
      plane: "augmentation",
      tool: "read",
      action: "read",
      rootID: "known-root",
      detail: { args: { label } },
    },
    historyRequest: { label },
    executableArgs: { label, privateArg: "raw-" + label },
  })
}

function controlled(
  domain: OxpLedgerDomain.Interface,
  began: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
  order: string[],
): OxpLedgerDomain.Interface {
  // Install the deterministic gate on the actual isolated test-only activity
  // service instead of returning a forged copy of the OWNER domain. A shape
  // alias must never become a valid admission authority.
  const activity = domain.activity as {
    beginReservedWithHistory: typeof domain.activity.beginReservedWithHistory
  }
  const original = activity.beginReservedWithHistory.bind(activity)
  activity.beginReservedWithHistory = (input, publish) =>
    Effect.gen(function* () {
      order.push(String(input.invocationID))
      yield* Deferred.succeed(began, undefined)
      yield* Deferred.await(release)
      return yield* original(input, publish)
    })
  return domain
}

const until = (predicate: () => boolean, label: string) =>
  Effect.gen(function* () {
    for (let i = 0; i < 150; i++) {
      if (predicate()) return
      yield* Effect.sleep("10 millis")
    }
    throw new Error("timed out waiting for " + label)
  })

async function withLedger(
  testBody: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
  const f = await fixture()
  try { await testBody(f) } finally { await f.cleanup() }
}

describe("P6 bounded FIFO ledger admission coordinator: source-only, no live routing", () => {
  test("12 concurrent original EventV2 admissions remain separate from a permanently write-locked native Session WAL", async () =>
    withLedger(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const queue = yield* OxpLedgerAdmissionCoordinator.make(domain, {
            capacity: 16,
            maxQueuedMs: 30_000,
          })
          const inputs = Array.from({ length: 12 }, (_, index) => prepared("batch12-" + index))
          const results = yield* Effect.forEach(inputs, (input) => queue.admit(input), { concurrency: 12 })
          expect(results.map((result) => result.invocationID))
            .toEqual(inputs.map((input) => input.invocationID))
          expect(queue.metrics()).toMatchObject({
            accepted: 12, committed: 12, failedOrUnknown: 0,
            queued: 0, active: 0, rejectedOverflow: 0,
          })
          const count = yield* domain.database.db.get<{ invocations: number; history: number; claims: number }>(
            "SELECT (SELECT COUNT(*) FROM oxp_invocation) AS invocations,(SELECT COUNT(*) FROM event) AS history,(SELECT COUNT(*) FROM oxp_ledger_dispatch_claim) AS claims",
          )
          expect(count).toEqual({ invocations: 12, history: 12, claims: 12 })
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
      } finally {
        native.exec("ROLLBACK")
        native.close()
      }
      const source = new Sqlite(f.main, { readonly: true })
      try {
        expect(source.query<{ count: number }, []>(
          "SELECT count(*) AS count FROM native_session_probe",
        ).get()?.count).toBe(0)
      } finally { source.close() }
    }), 30_000)

  test("held native Session writer: bounded FIFO admits three originals and refuses a fourth without SQLite dispatch", async () =>
    withLedger(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const began = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const order: string[] = []
          const queue = yield* OxpLedgerAdmissionCoordinator.make(
            controlled(domain, began, release, order), { capacity: 2 },
          )
          const inputs = Array.from({ length: 4 }, (_, i) => prepared("fifo-" + i))
          const first = yield* Effect.forkScoped(queue.admit(inputs[0]!))
          yield* Deferred.await(began)
          const second = yield* Effect.forkScoped(queue.admit(inputs[1]!))
          const third = yield* Effect.forkScoped(queue.admit(inputs[2]!))
          yield* until(() => queue.metrics().queued === 2, "two FIFO waiters")
          const before = queue.metrics()
          expect(before).toMatchObject({
            queued: 2, active: 1, buffered: 2,
            accepted: 3, peakQueued: 2, rejectedOverflow: 0,
          })
          const blocked = yield* Effect.exit(queue.admit(inputs[3]!))
          expect(Exit.isFailure(blocked)).toBe(true)
          expect(queue.metrics().rejectedOverflow).toBe(1)
          yield* Deferred.succeed(release, undefined)
          const results = [
            yield* Fiber.join(first),
            yield* Fiber.join(second),
            yield* Fiber.join(third),
          ]
          expect(results.map((r) => r.invocationID)).toEqual(inputs.slice(0, 3).map((input) => input.invocationID))
          expect(order).toEqual(inputs.slice(0, 3).map((input) => input.invocationID))
          expect(queue.metrics()).toMatchObject({
            queued: 0, active: 0, buffered: 0, committed: 3, rejectedOverflow: 1,
          })
          expect(yield* domain.database.db.get<{ total: number }>(
            "SELECT count(*) AS total FROM oxp_invocation",
          )).toEqual({ total: 3 })
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
      } finally {
        native.exec("ROLLBACK")
        native.close()
      }
      const untouched = new Sqlite(f.main, { readonly: true })
      expect(untouched.query<{ count: number }, []>(
        "SELECT count(*) AS count FROM native_session_probe",
      ).get()?.count).toBe(0)
      untouched.close()
    }), 40_000)

  test("a separately held OXP ledger writer forces a failed admission, never tool execution or fallback to native storage", async () =>
    withLedger(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const queue = yield* OxpLedgerAdmissionCoordinator.make(domain, { capacity: 2 })
        const competing = new Sqlite(f.ledger, { create: false })
        competing.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
        try {
          const input = prepared("ledger-physical-lock")
          const result = yield* Effect.exit(queue.admit(input))
          expect(Exit.isFailure(result)).toBe(true)
          expect(queue.metrics()).toMatchObject({ committed: 0, failedOrUnknown: 1 })
        } finally {
          competing.exec("ROLLBACK")
          competing.close()
        }
        expect(yield* domain.database.db.get<{ count: number }>(
          "SELECT count(*) AS count FROM oxp_invocation",
        )).toEqual({ count: 0 })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("12 seconds"))))
      const source = new Sqlite(f.main, { readonly: true })
      try {
        expect(source.query<{ count: number }, []>(
          "SELECT count(*) AS count FROM native_session_probe",
        ).get()?.count).toBe(0)
      } finally { source.close() }
    }), 20_000)

  test("a duplicate caller-reserved ID is refused while in-flight; durable PK denies replay after it completes", async () =>
    withLedger(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const began = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const queue = yield* OxpLedgerAdmissionCoordinator.make(controlled(domain, began, release, []), { capacity: 2 })
        const input = prepared("same-ID")
        const first = yield* Effect.forkScoped(queue.admit(input))
        yield* Deferred.await(began)
        expect(Exit.isFailure(yield* Effect.exit(queue.admit(input)))).toBe(true)
        expect(queue.metrics().rejectedDuplicate).toBe(1)
        yield* Deferred.succeed(release, undefined)
        expect((yield* Fiber.join(first)).invocationID).toBe(input.invocationID)
        const replay = yield* Effect.exit(queue.admit(input))
        expect(Exit.isFailure(replay)).toBe(true)
        expect(queue.metrics().committed).toBe(1)
        expect(yield* domain.database.db.get<{ count: number }>(
          "SELECT count(*) AS count FROM oxp_invocation",
        )).toEqual({ count: 1 })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
    }))

  test("cancellation while QUEUED never starts an SQLite transaction or creates history for that ID", async () =>
    withLedger(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const began = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const order: string[] = []
        const queue = yield* OxpLedgerAdmissionCoordinator.make(controlled(domain, began, release, order), { capacity: 2 })
        const active = prepared("active")
        const canceled = prepared("cancel-before-start")
        const first = yield* Effect.forkScoped(queue.admit(active))
        yield* Deferred.await(began)
        const waiting = yield* Effect.forkScoped(queue.admit(canceled))
        yield* until(() => queue.metrics().queued === 1, "queued cancellation target")
        yield* Fiber.interrupt(waiting)
        expect(queue.metrics()).toMatchObject({
          queued: 0, cancelledBeforeStart: 1, active: 1,
        })
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(first)
        yield* until(() => queue.metrics().buffered === 0, "canceled slot retirement")
        expect(order).toEqual([active.invocationID])
        expect(yield* OxpLedgerCall.reconcile(domain, canceled)).toEqual({
          status: "absent", dispatchPermitted: false,
        })
        expect(yield* domain.database.db.get<{ count: number }>(
          "SELECT count(*) AS count FROM oxp_invocation",
        )).toEqual({ count: 1 })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
    }))

  test("cancellation AFTER worker starts gives no acknowledged receipt even if the atomic COMMIT subsequently succeeds", async () =>
    withLedger(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const began = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const queue = yield* OxpLedgerAdmissionCoordinator.make(controlled(domain, began, release, []), { capacity: 1 })
        const input = prepared("lost-waiter")
        const awaiting = yield* Effect.forkScoped(queue.admit(input))
        yield* Deferred.await(began)
        yield* Fiber.interrupt(awaiting)
        expect(queue.metrics().abandonedAfterStart).toBe(1)
        yield* Deferred.succeed(release, undefined)
        yield* until(() => queue.metrics().committed === 1, "orphaned acknowledged database commit")
        expect(yield* OxpLedgerCall.reconcile(domain, input)).toMatchObject({
          status: "admitted", dispatchPermitted: false,
        })
        expect(yield* OxpLedgerDispatch.inspect(domain.database.db, domain.expected, input.invocationID))
          .toEqual({ state: "admitted", dispatchPermitted: false })
        const retry = yield* Effect.exit(queue.admit(input))
        expect(Exit.isFailure(retry)).toBe(true)
        expect(yield* domain.database.db.get<{ count: number }>(
          "SELECT count(*) AS count FROM event",
        )).toEqual({ count: 1 })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
    }))

  test("stale queued requests are expired BEFORE writer acquisition rather than dispatched after a long backlog", async () =>
    withLedger(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const began = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const order: string[] = []
        const queue = yield* OxpLedgerAdmissionCoordinator.make(
          controlled(domain, began, release, order), { capacity: 1, maxQueuedMs: 25 },
        )
        const firstInput = prepared("fast-first")
        const stale = prepared("stale-second")
        const first = yield* Effect.forkScoped(queue.admit(firstInput))
        yield* Deferred.await(began)
        const second = yield* Effect.forkScoped(queue.admit(stale))
        yield* until(() => queue.metrics().queued === 1, "stale queued request")
        yield* Effect.sleep("55 millis")
        // The waiting caller fails *while* the preceding worker is still
        // held at its gate; expiration is not delayed until FIFO dequeue.
        const secondExit = yield* Fiber.await(second)
        expect(Exit.isFailure(secondExit)).toBe(true)
        expect(queue.metrics()).toMatchObject({
          expiredBeforeStart: 1, active: 1, queued: 0,
        })
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(first)
        expect(queue.metrics()).toMatchObject({ expiredBeforeStart: 1, committed: 1 })
        expect(order).toEqual([firstInput.invocationID])
        expect(yield* OxpLedgerCall.reconcile(domain, stale)).toMatchObject({
          status: "absent", dispatchPermitted: false,
        })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
    }))

  test("closing the owner with active and buffered admissions cannot issue late acknowledgments or write history", async () =>
    withLedger(async (f) => {
      const firstInput = prepared("shutdown-active")
      const secondInput = prepared("shutdown-buffered")
      const owner = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const began = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const queue = yield* OxpLedgerAdmissionCoordinator.make(
          controlled(domain, began, release, []), { capacity: 1 },
        )
        yield* Effect.forkScoped(queue.admit(firstInput))
        yield* Deferred.await(began)
        yield* Effect.forkScoped(queue.admit(secondInput))
        yield* until(() => queue.metrics().queued === 1, "buffered shutdown request")
        return queue
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
      expect(owner.metrics()).toMatchObject({ closed: true, queued: 0, active: 0 })
      expect(Exit.isFailure(await Effect.runPromise(
        Effect.exit(owner.admit(prepared("after-shutdown"))),
      ))).toBe(true)
      const stored = new Sqlite(f.ledger, { readonly: true })
      try {
        expect(stored.query<{ count: number }, []>("SELECT count(*) AS count FROM oxp_invocation")
          .get()?.count).toBe(0)
        expect(stored.query<{ count: number }, []>("SELECT count(*) AS count FROM event")
          .get()?.count).toBe(0)
      } finally {
        stored.close()
      }
    }), 25_000)

  test("one bounded FIFO owner per private database survives wrapper aliasing and reopens after scope release", async () =>
    withLedger(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        yield* Effect.scoped(Effect.gen(function* () {
          const first = yield* OxpLedgerAdmissionCoordinator.make(domain, { capacity: 2 })
          expect(first.metrics()).toMatchObject({ capacity: 2, active: 0, queued: 0 })
          // Spreading the domain wrapper must not bypass the true DB owner.
          const second = yield* Effect.exit(OxpLedgerAdmissionCoordinator.make({
            ...domain,
          }, { capacity: 2 }))
          expect(Exit.isFailure(second)).toBe(true)
        }))
        const reopened = yield* OxpLedgerAdmissionCoordinator.make(domain, { capacity: 1 })
        expect(reopened.metrics()).toMatchObject({ capacity: 1, closed: false })
        const ack = yield* reopened.admit(prepared("reopened-coordinator"))
        expect(ack.dispatchPermitted).toBe(false)
        expect(reopened.metrics()).toMatchObject({ committed: 1, queued: 0 })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
    }))

  test("impossible capacity/wait policies reject synchronously with no ledger transaction", async () =>
    withLedger(async (f) => {
      expect(() => OxpLedgerAdmissionCoordinator.make({} as OxpLedgerDomain.Interface, { capacity: 0 }))
        .toThrow("invalid capacity policy")
      expect(() => OxpLedgerAdmissionCoordinator.make({} as OxpLedgerDomain.Interface, { capacity: 257 }))
        .toThrow("invalid capacity policy")
      expect(() => OxpLedgerAdmissionCoordinator.make({} as OxpLedgerDomain.Interface, { maxQueuedMs: 0 }))
        .toThrow("invalid maxQueuedMs policy")
      expect(() => OxpLedgerAdmissionCoordinator.make({} as OxpLedgerDomain.Interface, { maxQueuedMs: Infinity }))
        .toThrow("invalid maxQueuedMs policy")
      const db = new Sqlite(f.ledger, { readonly: true })
      expect(db.query<{ count: number }, []>("SELECT count(*) AS count FROM oxp_invocation").get()?.count).toBe(0)
      db.close()
    }))
})
