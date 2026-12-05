import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerSettlementReconcile } from "@opencode-ai/core/oxp-activity/ledger-settlement-reconcile"
import { phaseEventID } from "@opencode-ai/core/oxp-activity/history-event-id"

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-terminal-reconcile-"))
  const main = join(dir, "native.sqlite")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_session_probe(id TEXT PRIMARY KEY)")
  native.close()
  const canonicalMainFilename = await realpath(main)
  const expected = { canonicalMainFilename, manifestDigest: "a9".repeat(32), generation: 80 }
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const db = new Sqlite(ledger, { create: true })
  db.exec("PRAGMA journal_mode=WAL")
  for (const item of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(item.sql)
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) db.exec(item.sql)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  db.query(
    "INSERT INTO oxp_ledger_generation (id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,80,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  db.close()
  return { main, ledger, expected, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }) }
}
async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try { await run(f) } finally { await f.cleanup() }
}
function beginning(label: string) {
  return OxpLedgerCall.prepare({
    turnKind: "attributed",
    beginning: {
      invocationID: OxpActivitySchema.nextInvocationID(),
      startedAt: Date.now() - 25,
      correlation: { scheme: "mcp-session-id", digest: "terminal-reconcile-" + label, scope: "unknown" },
      hostRunID: "p6-terminal-recovery",
      plane: "augmentation",
      tool: "write",
      action: "write",
      rootID: "allowed-fixture-root",
      detail: { args: { label, secret: "[REDACTED]" } },
    },
    historyRequest: { label, secret: "[REDACTED]" },
    executableArgs: { label, secret: "raw-only" },
  })
}
const probe = (ack: OxpLedgerCall.Admitted, expectedOriginal?: OxpLedgerSettlementReconcile.Input["expectedOriginal"]):
OxpLedgerSettlementReconcile.Input => ({
  activityID: ack.activityID,
  invocationID: ack.invocationID,
  hostRunID: "p6-terminal-recovery",
  ...(expectedOriginal === undefined ? {} : { expectedOriginal }),
})
const durable = (f: Awaited<ReturnType<typeof fixture>>) => new Sqlite(f.ledger, { create: false })

describe("P6 read-only terminal ACK reconciliation in one ledger snapshot (never authorizes replay)", () => {
  test("lost terminal ACK: verifies exact original phase/flags/pointer under native WAL lock and after domain restart", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("BEGIN IMMEDIATE")
      let ack: OxpLedgerCall.Admitted | undefined
      const expectedOriginal: NonNullable<OxpLedgerSettlementReconcile.Input["expectedOriginal"]> = {
        completedAt: Date.now() + 100,
        status: "committed",
        mutationAttempted: true, mutationCommitted: true,
        outcome: { content: "original sanitized terminal result", credentials: "[REDACTED]" },
        redacted: true,
      }
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          ack = yield* OxpLedgerCall.admit(domain, beginning("lost-success"))
          const executed = yield* OxpLedgerCall.executeOnce(domain, ack, () => Effect.succeed(true), () => Effect.succeed("done"))
          expect(executed.state).toBe("executed")
          const reported = yield* Effect.exit(OxpLedgerCall.settle(domain, ack, expectedOriginal).pipe(
            Effect.flatMap(() => Effect.fail(new Error("lost host ACK after COMMIT"))),
          ))
          expect(reported._tag).toBe("Failure")
          expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, probe(ack!, expectedOriginal)))
            .toMatchObject({
              state: "settled_matching_original", terminalStatus: "committed",
              completedAt: expectedOriginal.completedAt, admittedSequence: 0,
              settledSequence: 1, claimState: "claimed",
              dispatchPermitted: false, retryPermitted: false, externalResultVerified: false,
            })
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
      } finally {
        native.exec("ROLLBACK")
        native.close()
      }
      const id = ack!
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        // No old Admitted weak-map proof is needed to INSPECT immutable history
        // after restart, and that inspection can never grant a new execution.
        expect(yield* OxpLedgerCall.reconcileSettlement(domain, probe(id)))
          .toMatchObject({
            state: "settled_observed", terminalStatus: "committed",
            dispatchPermitted: false, retryPermitted: false,
            externalResultVerified: false,
          })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 35_000)

  test("running after irreversible external CLAIM and deleted/no-record IDs both NEVER authorize retry", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, beginning("unsettled-external"))
        expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, probe(ack)))
          .toEqual({ state: "running", dispatchPermitted: false, retryPermitted: false })
        yield* OxpLedgerCall.executeOnce(domain, ack, () => Effect.succeed(true), () => Effect.succeed("external occurred"))
        expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, probe(ack)))
          .toEqual({ state: "running", dispatchPermitted: false, retryPermitted: false })
        expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, {
          ...probe(ack), invocationID: OxpActivitySchema.nextInvocationID(),
        })).toEqual({ state: "absent", dispatchPermitted: false, retryPermitted: false })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("denied before first dispatch claim has an internally verified terminal EventV2, but no execution authority", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, beginning("pre-claim-denial"))
        const outcome = { completedAt: Date.now(), status: "denied" as const, errorCode: "NO_CAPABILITY",
          outcome: { error: "permission refused" } }
        expect(yield* OxpLedgerCall.settle(domain, ack, outcome)).toBe(true)
        expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, probe(ack, outcome)))
          .toMatchObject({
            state: "settled_matching_original",
            claimState: "admitted", terminalStatus: "denied",
            retryPermitted: false, dispatchPermitted: false,
          })
        expect(yield* OxpLedgerDispatch.inspect(domain.database.db, domain.expected, ack.invocationID))
          .toEqual({ state: "admitted", dispatchPermitted: false })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("caller-supplied wrong original body, timestamp or host/activity identity rejects instead of blessing a different result", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, beginning("mismatch"))
        const original = { status: "denied" as const, completedAt: Date.now(),
          outcome: { redacted: "original only" } }
        expect(yield* OxpLedgerCall.settle(domain, ack, original)).toBe(true)
        expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, probe(ack, {
          ...original, outcome: { redacted: "forged" },
        }))).toEqual({ state: "conflict", dispatchPermitted: false, retryPermitted: false })
        expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, probe(ack, {
          ...original, completedAt: original.completedAt + 1,
        }))).toEqual({ state: "conflict", dispatchPermitted: false, retryPermitted: false })
        expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, {
          ...probe(ack), hostRunID: "different-host",
        })).toEqual({ state: "conflict", dispatchPermitted: false, retryPermitted: false })
        expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, {
          ...probe(ack), activityID: OxpActivitySchema.nextActivityID(),
        })).toEqual({ state: "conflict", dispatchPermitted: false, retryPermitted: false })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("corrupt missing/mismatched pointer, forged event class and wrong claimed state fail closed without repair", async () =>
    withFixture(async (f) => {
      const ack = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, beginning("corrupt"))
        yield* OxpLedgerCall.executeOnce(domain, ack, () => Effect.succeed(true), () => Effect.succeed("attempted"))
        yield* OxpLedgerCall.settle(domain, ack, { status: "success", completedAt: Date.now(), outcome: { verified: "record" } })
        return ack
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      const db = durable(f)
      try {
        const base = probe(ack)
        db.query("UPDATE oxp_history_payload SET settled_seq=NULL WHERE invocation_id=?").run(ack.invocationID)
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, base))
            .toEqual({ state: "incomplete", dispatchPermitted: false, retryPermitted: false })
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
        db.query("UPDATE oxp_history_payload SET settled_seq=1 WHERE invocation_id=?").run(ack.invocationID)
        db.query("UPDATE event SET type='forged.state' WHERE id=?").run(phaseEventID(ack.invocationID,"settled"))
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, base))
            .toEqual({ state: "conflict", dispatchPermitted: false, retryPermitted: false })
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
        db.query("UPDATE event SET type='oxpHistory.invocation.settled.1' WHERE id=?")
          .run(phaseEventID(ack.invocationID, "settled"))
        // The reviewed ledger trigger already forbids reversing a CLAIM.
        // Keep that defense in place and separately corrupt the terminal
        // status, which must be detected by the read-only event-body proof.
        expect(() => db.query(
          "UPDATE oxp_ledger_dispatch_claim SET state='admitted',claim_token=NULL,claimed_at=NULL WHERE invocation_id=?",
        ).run(ack.invocationID)).toThrow("irreversible")
        db.query("UPDATE oxp_invocation SET status='failed' WHERE id=?").run(ack.invocationID)
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, base))
            .toEqual({ state: "conflict", dispatchPermitted: false, retryPermitted: false })
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      } finally { db.close() }
    }), 35_000)

  test("staged 1.24 MB original EventV2 outcome rehydrates in read-only recovery after process restart", async () =>
    withFixture(async (f) => {
      const large = "S".repeat(1_240_000)
      const original = {
        status: "committed" as const,
        completedAt: Date.now() + 100,
        outcome: { content: large, redacted: "[REDACTED]" },
        mutationAttempted: true,
        mutationCommitted: true,
        redacted: true,
      }
      const ack = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, beginning("large-payload"))
        yield* OxpLedgerCall.executeOnce(domain, ack, () => Effect.succeed(true), () => Effect.succeed("done"))
        expect(yield* OxpLedgerCall.settle(domain, ack, original)).toBe(true)
        return ack
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const verified = yield* OxpLedgerSettlementReconcile.reconcile(
          domain.database.readDb, domain.expected, probe(ack, original),
        )
        expect(verified).toMatchObject({
          state: "settled_matching_original", terminalStatus: "committed",
          dispatchPermitted: false, retryPermitted: false, externalResultVerified: false,
        })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
    }), 45_000)

  test("wrong or retired pinned ledger generation rejects inspection before reading terminal history", async () =>
    withFixture(async (f) => {
      const ack = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        return yield* OxpLedgerCall.admit(domain, beginning("generation"))
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const result = yield* Effect.exit(OxpLedgerSettlementReconcile.reconcile(
          domain.database.readDb, { ...domain.expected, generation: domain.expected.generation + 1 }, probe(ack),
        ))
        expect(result._tag).toBe("Failure")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("untrusted cyclic/accessor expected outcome is rejected before opening a SQLite reader", async () =>
    withFixture(async (f) => {
      const ack = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        return yield* OxpLedgerCall.admit(domain, beginning("toxic"))
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      const cyclic: Record<string, unknown> = {}
      cyclic.self = cyclic
      expect(() => OxpLedgerSettlementReconcile.reconcile({} as never, f.expected, probe(ack, {
        completedAt: Date.now(), status: "denied", outcome: cyclic,
      }))).toThrow("not canonical JSON")
      expect(() => OxpLedgerSettlementReconcile.reconcile({} as never, f.expected, probe(ack, {
        completedAt: Date.now(), status: "denied",
        outcome: { get secret() { throw new Error("unsafe getter") } },
      }))).toThrow("not canonical JSON")
      expect(() => OxpLedgerSettlementReconcile.reconcile({} as never, f.expected, probe(ack, {
        completedAt: Date.now(), status: "denied",
        accidentalDiscardedField: "must-not-pretend-match",
      } as unknown as NonNullable<OxpLedgerSettlementReconcile.Input["expectedOriginal"]>)))
        .toThrow("silently dropped")
    }))
})
