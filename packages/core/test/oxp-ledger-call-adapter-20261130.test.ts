import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerAdmissionCoordinator } from "@opencode-ai/core/oxp-activity/ledger-admission-coordinator"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-p6-call-adapter-"))
  const main = join(dir, "native.sqlite")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL")
  native.exec("CREATE TABLE native_session_probe(id TEXT PRIMARY KEY)")
  native.close()
  const canonicalMainFilename = await realpath(main)
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const expected = { canonicalMainFilename, manifestDigest: "fc".repeat(32), generation: 42 }
  const store = new Sqlite(ledger, { create: true })
  store.exec("PRAGMA journal_mode=WAL")
  for (const step of OxpLedgerSchema.reviewedSnapshot().statements) store.exec(step.sql)
  for (const step of OxpLedgerDispatch.REVIEWED_DDL) store.exec(step.sql)
  store.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  store.exec(OxpLedgerGeneration.MIGRATION_DDL)
  store.query(
    "INSERT INTO oxp_ledger_generation (id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,42,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  store.close()
  return {
    dir, main, ledger, expected,
    close: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }),
  }
}

async function runActive<T>(
  work: (f: Awaited<ReturnType<typeof fixture>>) => Promise<T>,
): Promise<T> {
  const f = await fixture()
  try { return await work(f) } finally { await f.close() }
}

function newInput(label: string, kind: "attributed" | "unattributed" = "attributed") {
  const invocationID = OxpActivitySchema.nextInvocationID()
  const beginning = {
    invocationID,
    startedAt: Date.now(),
    hostRunID: "p6-actual-host",
    plane: "augmentation" as const,
    tool: "write",
    action: "write",
    rootID: "trusted-available-root",
    detail: { args: { password: "[REDACTED]", label } },
    ...(kind === "attributed"
      ? { correlation: { scheme: "mcp-session-id", digest: "p6-" + label, scope: "unknown" as const } }
      : {}),
  }
  return {
    turnKind: kind,
    beginning,
    historyRequest: { action: "write", label, password: "[REDACTED]" },
    executableArgs: { action: "write", label, password: "secret-" + label },
  } as OxpLedgerCall.Input
}

describe("P6 private ledger call adapter, source-only, no installed host integration", () => {
  test("copied or forged private domain cannot admit, reconcile or own the FIFO while authentic owner is live", async () =>
    runActive(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const fake = { ...domain }
        const prepared = OxpLedgerCall.prepare(newInput("forged-domain"))
        const forbidden = yield* Effect.exit(OxpLedgerCall.admit(fake, prepared))
        expect(Exit.isFailure(forbidden)).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerCall.reconcile(fake, prepared)))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerCall.reconcileSettlement(fake, {
          invocationID: prepared.invocationID,
          activityID: OxpActivitySchema.nextActivityID(),
          hostRunID: "p6-actual-host",
        })))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(
          Effect.scoped(OxpLedgerAdmissionCoordinator.make(fake)),
        ))).toBe(true)
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM oxp_invocation",
        ))?.n).toBe(0)
        const allowed = yield* OxpLedgerCall.admit(domain, prepared)
        expect(allowed.invocationID).toBe(prepared.invocationID)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 30_000)

  test("domain captured after its exclusive owner scope closes cannot submit or inspect further SQL", async () =>
    runActive(async (f) => {
      const former = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, OxpLedgerCall.prepare(newInput("closed-owner-existing")))
        return { domain, ack }
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      const another = OxpLedgerCall.prepare(newInput("closed-owner-new"))
      expect(Exit.isFailure(await Effect.runPromise(Effect.exit(
        OxpLedgerCall.admit(former.domain, another),
      )))).toBe(true)
      expect(Exit.isFailure(await Effect.runPromise(Effect.exit(
        OxpLedgerCall.reconcile(former.domain, another),
      )))).toBe(true)
      expect(Exit.isFailure(await Effect.runPromise(Effect.exit(
        OxpLedgerCall.reconcileSettlement(former.domain, {
          invocationID: former.ack.invocationID, activityID: former.ack.activityID,
          hostRunID: "p6-actual-host",
        }),
      )))).toBe(true)
      expect(Exit.isFailure(await Effect.runPromise(Effect.exit(
        Effect.scoped(OxpLedgerAdmissionCoordinator.make(former.domain)),
      )))).toBe(true)
    }), 30_000)

  test("preconstructed execute/settle Effects cannot execute AFTER their authentic Flock owner closes", async () =>
    runActive(async (f) => {
      let dispatched = 0
      const lazy = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, OxpLedgerCall.prepare(newInput("deferred-after-close")))
        return {
          execution: OxpLedgerCall.executeOnce(
            domain, ack,
            () => Effect.succeed(true),
            () => Effect.sync(() => { dispatched++; return "must-not-execute" }),
          ),
          settlement: OxpLedgerCall.settle(domain, ack, {
            status: "failed", completedAt: Date.now(), outcome: { result: "must-not-write" },
          }),
        }
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      const deniedExecution = await Effect.runPromise(Effect.exit(lazy.execution))
      const deniedSettlement = await Effect.runPromise(Effect.exit(lazy.settlement))
      expect(Exit.isFailure(deniedExecution)).toBe(true)
      expect(Exit.isFailure(deniedSettlement)).toBe(true)
      if (Exit.isFailure(deniedExecution)) {
        expect(Cause.pretty(deniedExecution.cause)).toContain("not a live authenticated in-process owner")
      }
      if (Exit.isFailure(deniedSettlement)) {
        expect(Cause.pretty(deniedSettlement.cause)).toContain("not a live authenticated in-process owner")
      }
      expect(dispatched).toBe(0)
    }), 30_000)

  test("closing the actual Flock owner DURING post-claim authority cannot dispatch an external mutation", async () =>
    runActive(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const ownerScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(ownerScope, Exit.void))
        const service = yield* Layer.buildWithScope(OxpLedgerDomain.candidateLayer(f.expected), ownerScope)
        const domain = Context.get(service, OxpLedgerDomain.Service)
        const ack = yield* OxpLedgerCall.admit(
          domain, OxpLedgerCall.prepare(newInput("close-during-post-claim")),
        )
        const insideSecondAuthority = yield* Deferred.make<void>()
        const allowAuthorityReturn = yield* Deferred.make<void>()
        let checks = 0
        let externalCalls = 0
        const task = yield* Effect.forkScoped(
          Effect.exit(OxpLedgerCall.executeOnce(
            domain, ack,
            () => Effect.gen(function* () {
              checks++
              if (checks === 2) {
                yield* Deferred.succeed(insideSecondAuthority, undefined)
                yield* Deferred.await(allowAuthorityReturn)
              }
              return true
            }),
            () => Effect.sync(() => { externalCalls++; return "MUTATED" }),
          )),
        )
        yield* Deferred.await(insideSecondAuthority)
        expect(checks).toBe(2)
        // The irreversible claim has already committed before the second
        // authority gate. The owner is now ACTUALLY closed, not merely a
        // forged service object or a preconstructed lazy Effect.
        yield* Scope.close(ownerScope, Exit.void)
        yield* Deferred.succeed(allowAuthorityReturn, undefined)
        const outcome = yield* Fiber.join(task)
        expect(Exit.isFailure(outcome)).toBe(true)
        if (Exit.isFailure(outcome)) {
          expect(Cause.pretty(outcome.cause)).toContain("not a live authenticated in-process owner")
        }
        expect(externalCalls).toBe(0)
        const physical = new Sqlite(f.ledger, { readonly: true })
        try {
          expect(physical.query<{ state: string }, [string]>(
            "SELECT state FROM oxp_ledger_dispatch_claim WHERE invocation_id = ?",
          ).get(ack.invocationID)?.state).toBe("claimed")
        } finally { physical.close() }
      })))
    }), 30_000)

  test("closing the actual Flock owner DURING pre-claim authority cannot commit a claim or dispatch", async () =>
    runActive(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const ownerScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(ownerScope, Exit.void))
        const service = yield* Layer.buildWithScope(OxpLedgerDomain.candidateLayer(f.expected), ownerScope)
        const domain = Context.get(service, OxpLedgerDomain.Service)
        const ack = yield* OxpLedgerCall.admit(
          domain, OxpLedgerCall.prepare(newInput("close-during-pre-claim")),
        )
        const insideFirstAuthority = yield* Deferred.make<void>()
        const allowAuthorityReturn = yield* Deferred.make<void>()
        let checks = 0
        let externalCalls = 0
        const task = yield* Effect.forkScoped(
          Effect.exit(OxpLedgerCall.executeOnce(
            domain, ack,
            () => Effect.gen(function* () {
              checks++
              if (checks === 1) {
                yield* Deferred.succeed(insideFirstAuthority, undefined)
                yield* Deferred.await(allowAuthorityReturn)
              }
              return true
            }),
            () => Effect.sync(() => { externalCalls++; return "MUTATED" }),
          )),
        )
        yield* Deferred.await(insideFirstAuthority)
        yield* Scope.close(ownerScope, Exit.void)
        yield* Deferred.succeed(allowAuthorityReturn, undefined)
        const outcome = yield* Fiber.join(task)
        expect(Exit.isFailure(outcome)).toBe(true)
        if (Exit.isFailure(outcome)) {
          expect(Cause.pretty(outcome.cause)).toContain("not a live authenticated in-process owner")
        }
        expect(checks).toBe(1)
        expect(externalCalls).toBe(0)
        const physical = new Sqlite(f.ledger, { readonly: true })
        try {
          expect(physical.query<{ state: string }, [string]>(
            "SELECT state FROM oxp_ledger_dispatch_claim WHERE invocation_id = ?",
          ).get(ack.invocationID)?.state).toBe("admitted")
        } finally { physical.close() }
      })))
    }), 30_000)

  test("native writer locked: one acknowledged atomic admission and immutable executable args dispatch exactly once", async () =>
    runActive(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const original = newInput("immutability")
          const prepared = OxpLedgerCall.prepare(original)
          expect(prepared.dispatchPermitted).toBe(false)
          // The original transport and sanitized history objects are mutable,
          // but an admitted request must NEVER observe later caller mutation.
          ;(original.executableArgs as Record<string, unknown>).password = "post-prepare-overwrite"
          ;(original.historyRequest as Record<string, unknown>).label = "post-prepare-overwrite"
          ;((original.beginning.detail as {args: {label: string}}).args).label = "post-prepare-overwrite"
          const ack = yield* OxpLedgerCall.admit(domain, prepared)
          expect(ack.phase).toBe("atomic-admission-acknowledged")
          expect(ack.dispatchPermitted).toBe(false)
          expect(yield* OxpLedgerCall.reconcile(domain, prepared)).toMatchObject({
            status: "admitted",
            dispatchPermitted: false,
            invocationID: original.beginning.invocationID,
          })
          expect((yield* domain.inspection.invocationDetail(ack.invocationID))?.request)
            .toEqual({ args: { label: "immutability", password: "[REDACTED]" } })
          let verified = 0
          const actual: unknown[] = []
          const auth = () => Effect.sync(() => { verified++; return true })
          const executor = (args: Readonly<Record<string, unknown>>) =>
            Effect.sync(() => { actual.push(args); return { completed: true } })
          expect(yield* OxpLedgerCall.executeOnce(domain, ack, auth, executor)).toMatchObject({
            state: "executed", dispatchPermitted: false, result: { completed: true },
          })
          expect(yield* OxpLedgerCall.executeOnce(domain, ack, auth, executor)).toEqual({
            state: "already_claimed", dispatchPermitted: false,
          })
          expect(actual).toEqual([{ action: "write", label: "immutability", password: "secret-immutability" }])
          expect(verified).toBeGreaterThanOrEqual(2)
          expect(yield* OxpLedgerDispatch.inspect(domain.database.db, domain.expected, ack.invocationID))
            .toEqual({ state: "claimed", dispatchPermitted: false })
          const counts = yield* domain.database.db.get<{ history: number; claims: number }>(
            "SELECT (SELECT COUNT(*) FROM event) AS history,(SELECT COUNT(*) FROM oxp_ledger_dispatch_claim) AS claims",
          )
          expect(counts).toEqual({ history: 1, claims: 1 })
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      } finally {
        native.exec("ROLLBACK")
        native.close()
      }
      const source = new Sqlite(f.main, { readonly: true })
      expect(source.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM native_session_probe").get()?.count).toBe(0)
      source.close()
    }), 40_000)

  test("lost admission ACK can only be reconciled read-only, never turned into a second dispatch receipt", async () =>
    runActive(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const prepared = OxpLedgerCall.prepare(newInput("lost-ack"))
        // The COMMIT succeeded but the caller never received/retained the
        // acknowledged return object (simulated transport/producer ACK loss).
        const dropped = yield* Effect.exit(
          OxpLedgerCall.admit(domain, prepared).pipe(
            Effect.flatMap(() => Effect.fail(new Error("simulated lost producer acknowledgment"))),
          ),
        )
        expect(dropped._tag).toBe("Failure")
        const inspection = yield* OxpLedgerCall.reconcile(domain, prepared)
        expect(inspection).toMatchObject({ status: "admitted", dispatchPermitted: false })
        const duplicate = yield* Effect.exit(OxpLedgerCall.admit(domain, prepared))
        expect(duplicate._tag).toBe("Failure")
        let executed = 0
        expect(() => OxpLedgerCall.executeOnce(
          domain,
          { activityID: inspection.status === "admitted" ? inspection.activityID : "" as never,
            invocationID: prepared.invocationID, phase: "atomic-admission-acknowledged", dispatchPermitted: false },
          () => Effect.succeed(true),
          () => Effect.sync(() => executed++),
        )).toThrow("missing acknowledgment")
        expect(executed).toBe(0)
        const counts = yield* domain.database.db.get<{ invocations: number; histories: number; claims: number }>(
          "SELECT (SELECT COUNT(*) FROM oxp_invocation) AS invocations,(SELECT COUNT(*) FROM event) AS histories,(SELECT COUNT(*) FROM oxp_ledger_dispatch_claim) AS claims",
        )
        expect(counts).toEqual({ invocations: 1, histories: 1, claims: 1 })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("preclaim denial leaves dispatch unclaimed; postclaim revocation permanently consumes its claim", async () =>
    runActive(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, OxpLedgerCall.prepare(newInput("revoke")))
        let checks = 0
        let executed = 0
        expect(yield* OxpLedgerCall.executeOnce(
          domain, ack,
          () => Effect.sync(() => { checks++; return false }),
          () => Effect.sync(() => executed++),
        )).toMatchObject({ state: "denied", dispatchPermitted: false })
        expect(yield* OxpLedgerDispatch.inspect(domain.database.db, domain.expected, ack.invocationID))
          .toEqual({ state: "admitted", dispatchPermitted: false })
        expect(yield* OxpLedgerCall.executeOnce(
          domain, ack,
          () => Effect.sync(() => { checks++; return checks % 2 === 0 }),
          () => Effect.sync(() => executed++),
        )).toMatchObject({ state: "revoked_after_claim", dispatchPermitted: false })
        expect(yield* OxpLedgerDispatch.inspect(domain.database.db, domain.expected, ack.invocationID))
          .toEqual({ state: "claimed", dispatchPermitted: false })
        expect(yield* OxpLedgerCall.executeOnce(
          domain, ack, () => Effect.succeed(true), () => Effect.sync(() => executed++),
        )).toMatchObject({ state: "already_claimed", dispatchPermitted: false })
        expect(executed).toBe(0)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("uncertain executor failure after claim is never retried, even with the original receipt", async () =>
    runActive(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, OxpLedgerCall.prepare(newInput("failure")))
        let attempted = 0
        const failure = yield* Effect.exit(OxpLedgerCall.executeOnce(
          domain, ack, () => Effect.succeed(true),
          () => Effect.sync(() => {
            attempted++
            throw new Error("external side effect outcome unknown")
          }),
        ))
        expect(failure._tag).toBe("Failure")
        expect(yield* OxpLedgerCall.executeOnce(
          domain, ack, () => Effect.succeed(true), () => Effect.sync(() => { attempted++ }),
        )).toMatchObject({ state: "already_claimed", dispatchPermitted: false })
        expect(attempted).toBe(1)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("unattributed original history uses its scoped owner without a forged Session correlation", async () =>
    runActive(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const prepared = OxpLedgerCall.prepare(newInput("without-conversation", "unattributed"))
        const ack = yield* OxpLedgerCall.admit(domain, prepared)
        expect(String(ack.activityID)).toBe("oxpa_unattributed_p6-actual-host")
        expect(yield* OxpLedgerCall.reconcile(domain, prepared)).toMatchObject({
          status: "admitted", dispatchPermitted: false,
        })
        expect((yield* domain.inspection.invocationDetail(ack.invocationID))?.request)
          .toEqual({ args: { label: "without-conversation", password: "[REDACTED]" } })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("forged preparation, forged ACK and a mismatched domain never authorize execution", async () =>
    runActive(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const prepared = OxpLedgerCall.prepare(newInput("forgery"))
        expect(() => OxpLedgerCall.reconcile(domain, { ...prepared })).toThrow("forged")
        const ack = yield* OxpLedgerCall.admit(domain, prepared)
        let executed = 0
        const fake = { ...ack }
        expect(() => OxpLedgerCall.executeOnce(
          domain, fake, () => Effect.succeed(true), () => Effect.sync(() => executed++),
        )).toThrow("missing acknowledgment")
        expect(() => OxpLedgerCall.executeOnce(
          { ...domain }, ack, () => Effect.succeed(true), () => Effect.sync(() => executed++),
        )).toThrow("another OXP ledger domain")
        expect(executed).toBe(0)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("twelve concurrent attempts with one acknowledged receipt execute the immutable command only once", async () =>
    runActive(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, OxpLedgerCall.prepare(newInput("race")))
        let executions = 0
        const results = yield* Effect.forEach(
          Array.from({ length: 12 }, () => 0),
          () => OxpLedgerCall.executeOnce(
            domain, ack,
            () => Effect.succeed(true),
            () => Effect.sync(() => { executions++; return "performed" }),
          ),
          { concurrency: 12 },
        )
        expect(results.filter((item) => item.state === "executed")).toHaveLength(1)
        expect(results.filter((item) => item.state === "already_claimed")).toHaveLength(11)
        expect(executions).toBe(1)
        expect(yield* OxpLedgerDispatch.inspect(domain.database.db, domain.expected, ack.invocationID))
          .toEqual({ state: "claimed", dispatchPermitted: false })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("after a domain restart an old receipt or read-only reconciliation never permits a second attempt", async () =>
    runActive(async (f) => {
      const prepared = OxpLedgerCall.prepare(newInput("restart"))
      const old = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        return yield* OxpLedgerCall.admit(domain, prepared)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        expect(yield* OxpLedgerCall.reconcile(domain, prepared)).toMatchObject({
          status: "admitted", dispatchPermitted: false,
        })
        let executed = 0
        expect(() => OxpLedgerCall.executeOnce(
          domain, old, () => Effect.succeed(true), () => Effect.sync(() => executed++),
        )).toThrow("another OXP ledger domain")
        const duplicate = yield* Effect.exit(OxpLedgerCall.admit(domain, prepared))
        expect(duplicate._tag).toBe("Failure")
        expect(executed).toBe(0)
        expect(yield* OxpLedgerDispatch.inspect(domain.database.db, domain.expected, prepared.invocationID))
          .toEqual({ state: "admitted", dispatchPermitted: false })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("noncanonical history accessors, cyclic executable args and forged attribution fail before admission", async () =>
    runActive(async (f) => {
      const invalid = newInput("unsafe-json")
      expect(() => OxpLedgerCall.prepare({
        ...invalid,
        historyRequest: { get secret() { throw new Error("untrusted getter"); } },
      })).toThrow("canonical JSON")
      const cyclic: Record<string, unknown> = {}
      cyclic.self = cyclic
      expect(() => OxpLedgerCall.prepare({ ...invalid, executableArgs: cyclic })).toThrow()
      expect(() => OxpLedgerCall.prepare({
        ...invalid,
        turnKind: "unattributed",
      } as OxpLedgerCall.Input)).toThrow("invalid caller-reserved")
      expect(() => OxpLedgerCall.prepare({
        ...invalid,
        beginning: { ...invalid.beginning, startedAt: 0 },
      } as OxpLedgerCall.Input)).toThrow("invalid caller-reserved")
      const ledger = new Sqlite(f.ledger, { readonly: true })
      try {
        expect(ledger.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM oxp_invocation").get()?.count)
          .toBe(0)
      } finally { ledger.close() }
    }))
})
