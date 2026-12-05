import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"
import { EventV2 } from "@opencode-ai/core/event"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpHistoryRecorder } from "@opencode-ai/core/oxp-activity/history-recorder"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-oxp-p6-atomic-settle-"))
  const main = join(dir, "native.sqlite")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_session_probe(id TEXT PRIMARY KEY)")
  native.close()
  const canonicalMainFilename = await realpath(main)
  const expected = { canonicalMainFilename, generation: 59, manifestDigest: "da".repeat(32) }
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const db = new Sqlite(ledger, { create: true })
  db.exec("PRAGMA journal_mode=WAL")
  for (const item of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(item.sql)
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) db.exec(item.sql)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  db.query(
    "INSERT INTO oxp_ledger_generation (id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,59,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  db.close()
  return { main, ledger, expected, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }) }
}
async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try { await run(f) } finally { await f.cleanup() }
}
function admission(name: string) {
  return OxpLedgerCall.prepare({
    turnKind: "attributed",
    beginning: {
      invocationID: OxpActivitySchema.nextInvocationID(),
      startedAt: Date.now() - 15,
      correlation: { scheme: "mcp-session-id", digest: "settle-test-" + name, scope: "unknown" },
      hostRunID: "p6-atomic-settlement",
      plane: "augmentation",
      tool: "write",
      action: "write",
      rootID: "authorized-root",
      detail: { args: { original: name, secret: "[REDACTED]" } },
    },
    historyRequest: { original: name, secret: "[REDACTED]" },
    executableArgs: { original: name, secret: "actual-private-argument" },
  })
}

const inspect = (db: Sqlite, invocationID: string) => {
  const invocation = db.query<{
    status: string; time_completed: number | null; activity_id: string
  }, [string]>("SELECT status,time_completed,activity_id FROM oxp_invocation WHERE id=?").get(invocationID)
  const pointer = db.query<{ admitted_seq: number; settled_seq: number | null }, [string]>(
    "SELECT admitted_seq, settled_seq FROM oxp_history_payload WHERE invocation_id=?",
  ).get(invocationID)
  const events = db.query<{ type: string }, []>("SELECT type FROM event ORDER BY seq").all()
  return { invocation, pointer, eventTypes: events.map((entry) => entry.type) }
}

describe("P6 atomic original EventV2 settlement (source-only, no production host)", () => {
  test("native writer held: terminal invocation and original settled EventV2 phase/pointer commit together", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const ack = yield* OxpLedgerCall.admit(domain, admission("success"))
          const activity = domain.activity
          expect(activity.settleWithHistory).toBeDefined()
          const completedAt = Date.now()
          let observed = 0
          const unsubscribe = yield* domain.events.listenType(Contract.HistoryEvent.InvocationSettled, () =>
            Effect.sync(() => { observed++ }),
          )
          const result = yield* activity.settleWithHistory!(
            { invocationID: ack.invocationID, status: "committed", completedAt, mutationAttempted: true, mutationCommitted: true,
              summary: { message: "committed" }, detail: { result: "redacted" } },
            (handle) => OxpHistoryRecorder.settleDeferred(domain.events, {
              ...handle, status: "committed", mutationAttempted: true, mutationCommitted: true,
              outcome: { data: "original-result-redacted" }, redacted: true,
            }),
          )
          expect(result).toBe(true)
          expect(observed).toBe(1)
          expect((yield* domain.inspection.invocationDetail(ack.invocationID))?.outcome)
            .toEqual({ result: "redacted" })
          const state = yield* domain.database.db.get<{ status: string; time_completed: number }>(
            "SELECT status,time_completed FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
          )
          expect(state).toEqual({ status: "committed", time_completed: completedAt })
          const seq = yield* domain.database.db.get<{ admitted_seq: number; settled_seq: number }>(
            "SELECT admitted_seq,settled_seq FROM oxp_history_payload WHERE invocation_id='" + ack.invocationID + "'",
          )
          // EventV2 aggregate sequences are zero-based.
          expect(seq?.admitted_seq).toBe(0)
          expect(seq?.settled_seq).toBe(1)
          expect((yield* domain.database.db.get<{ n: number }>("SELECT count(*) AS n FROM event"))?.n).toBe(2)
          expect(yield* activity.settleWithHistory!(
            { invocationID: ack.invocationID, status: "committed", completedAt },
            () => Effect.die(new Error("duplicate must not publish")),
          )).toBe(false)
          expect(observed).toBe(1)
          yield* unsubscribe
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
      } finally {
        native.exec("ROLLBACK")
        native.close()
      }
      const source = new Sqlite(f.main, { readonly: true })
      try {
        expect(source.query<{ n: number }, []>("SELECT count(*) AS n FROM native_session_probe").get()?.n).toBe(0)
      } finally { source.close() }
    }), 30_000)

  test("publisher failure AFTER writing EventV2 nested savepoint rolls back terminal status, pointer and notification", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("rollback"))
        const completedAt = Date.now()
        let observer = 0
        const unsubscribe = yield* domain.events.listenType(Contract.HistoryEvent.InvocationSettled, () =>
          Effect.sync(() => { observer++ }),
        )
        const failed = yield* Effect.exit(domain.activity.settleWithHistory!(
          { invocationID: ack.invocationID, status: "failed", completedAt, errorCode: "FAIL", mutationAttempted: true },
          (handle) => Effect.gen(function* () {
            yield* OxpHistoryRecorder.settleDeferred(domain.events, {
              ...handle, status: "failed", errorCode: "FAIL", mutationAttempted: true,
              outcome: { message: "would-have-committed" },
            })
            return yield* Effect.fail(new Error("explicit pre-commit settlement fault"))
          }),
        ))
        expect(failed._tag).toBe("Failure")
        expect(observer).toBe(0)
        expect((yield* domain.database.db.get<{ status: string; time_completed: number | null }>(
          "SELECT status,time_completed FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))).toEqual({ status: "running", time_completed: null })
        expect((yield* domain.database.db.get<{ settled_seq: number | null }>(
          "SELECT settled_seq FROM oxp_history_payload WHERE invocation_id='" + ack.invocationID + "'",
        ))?.settled_seq).toBeNull()
        expect((yield* domain.database.db.get<{ failure_count: number }>(
          "SELECT failure_count FROM oxp_parent_activity WHERE id='" + ack.activityID + "'",
        ))?.failure_count).toBe(0)
        expect((yield* domain.database.db.get<{ n: number }>("SELECT count(*) AS n FROM event"))?.n).toBe(1)
        yield* unsubscribe
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
    }))

  test("a dropped terminal COMMIT acknowledgment cannot create a second settled phase", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("lost-settlement-ack"))
        yield* OxpLedgerCall.executeOnce(domain, ack, () => Effect.succeed(true), () => Effect.succeed("performed"))
        const facts: OxpLedgerCall.SettlementInput = {
          status: "committed", completedAt: Date.now(),
          mutationAttempted: true, mutationCommitted: true, outcome: { marker: "persisted-before-ACK-loss" },
        }
        const discarded = yield* Effect.exit(OxpLedgerCall.settle(domain, ack, facts).pipe(
          Effect.flatMap(() => Effect.fail(new Error("simulated response ACK loss after COMMIT"))),
        ))
        expect(discarded._tag).toBe("Failure")
        expect(yield* OxpLedgerCall.settle(domain, ack, facts)).toBe(false)
        expect((yield* domain.database.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM event"))?.n).toBe(2)
        expect((yield* domain.database.db.get<{ status: string; time_completed: number }>(
          "SELECT status,time_completed FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))).toEqual({ status: "committed", time_completed: facts.completedAt })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
    }))

  test("original jumbo sanitized EventV2 outcome survives staging beyond the 1 MiB outbox limit", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("jumbo-outcome"))
        yield* OxpLedgerCall.executeOnce(domain, ack, () => Effect.succeed(true), () => Effect.succeed("performed"))
        const big = "Z".repeat(1_240_000)
        expect(yield* OxpLedgerCall.settle(domain, ack, {
          status: "success", completedAt: Date.now(),
          outcome: { content: big, redactedCredential: "[REDACTED]" },
          redacted: true,
        })).toBe(true)
        const raw = yield* domain.database.db.all<{
          id: string; aggregate_id: string; seq: number; type: string; data: string
        }>("SELECT * FROM event WHERE aggregate_id='" + ack.activityID + "' ORDER BY seq")
        expect(raw).toHaveLength(2)
        const parsed = raw.map((event) => ({ ...event, data: JSON.parse(event.data) }))
        const rehydrated = yield* EventV2.rehydrateEvents(domain.database.db, ack.activityID, parsed as never)
        expect(rehydrated[1]?.data).toMatchObject({
          activityID: ack.activityID,
          invocationID: ack.invocationID,
          status: "success",
          outcome: { content: big, redactedCredential: "[REDACTED]" },
        })
        expect((yield* domain.database.db.get<{ seq: number }>(
          "SELECT settled_seq AS seq FROM oxp_history_payload WHERE invocation_id='" + ack.invocationID + "'",
        ))?.seq).toBe(1)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
    }), 40_000)

  test("malformed settlement publisher receipt rejects before committing terminal status", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("missing-delivery"))
        const failed = yield* Effect.exit(domain.activity.settleWithHistory!(
          { invocationID: ack.invocationID, status: "denied", completedAt: Date.now() },
          () => Effect.succeed({ deliverAfterCommit: null as unknown as Effect.Effect<void> }),
        ))
        expect(failed._tag).toBe("Failure")
        expect((yield* domain.database.db.get<{ status: string }>(
          "SELECT status FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))?.status).toBe("running")
        expect((yield* domain.database.db.get<{ n: number }>("SELECT count(*) AS n FROM event"))?.n).toBe(1)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
    }))

  test("a valid-but-empty deferred delivery cannot commit terminal status without actual EventV2 and its pointer", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("fake-delivery"))
        const attempt = yield* Effect.exit(domain.activity.settleWithHistory!(
          { invocationID: ack.invocationID, status: "denied", completedAt: Date.now() },
          () => Effect.succeed({ deliverAfterCommit: Effect.void }),
        ))
        expect(attempt._tag).toBe("Failure")
        expect((yield* domain.database.db.get<{ status: string; time_completed: number | null }>(
          "SELECT status,time_completed FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))).toEqual({ status: "running", time_completed: null })
        expect((yield* domain.database.db.get<{ settled_seq: number | null }>(
          "SELECT settled_seq FROM oxp_history_payload WHERE invocation_id='" + ack.invocationID + "'",
        ))?.settled_seq).toBeNull()
        expect((yield* domain.database.db.get<{ n: number }>("SELECT count(*) AS n FROM event"))?.n).toBe(1)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
    }))

  test("ledger-call settlement requires the irreversible dispatch claim and freezes sanitized original outcome", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("safe-outcome"))
        const completedAt = Date.now()
        const outcome = { content: "safely redacted", secret: "[REDACTED]" }
        const input: OxpLedgerCall.SettlementInput = {
          status: "committed", completedAt, mutationAttempted: true, mutationCommitted: true,
          outcome, redacted: true, detail: { reported: "safe" },
        }
        const forbidden = yield* Effect.exit(OxpLedgerCall.settle(domain, ack, input))
        expect(forbidden._tag).toBe("Failure")
        expect((yield* domain.database.db.get<{ status: string }>(
          "SELECT status FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))?.status).toBe("running")
        const execution = yield* OxpLedgerCall.executeOnce(
          domain, ack, () => Effect.succeed(true), () => Effect.succeed({ ok: true }),
        )
        expect(execution.state).toBe("executed")
        const operation = OxpLedgerCall.settle(domain, ack, input)
        outcome.content = "mutated after settlement was prepared"
        expect(yield* operation).toBe(true)
        expect((yield* domain.database.db.get<{ status: string; time_completed: number }>(
          "SELECT status,time_completed FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))).toEqual({ status: "committed", time_completed: completedAt })
        const events = yield* domain.database.db.all<{
          id: string; aggregate_id: string; seq: number; type: string; data: unknown
        }>("SELECT * FROM event WHERE aggregate_id='" + ack.activityID + "' ORDER BY seq")
        const historical = yield* EventV2.rehydrateEvents(domain.database.db, ack.activityID, events as never)
        expect(events[1]?.type).toBe(
          `${Contract.HistoryEvent.InvocationSettled.type}.${Contract.HistoryEvent.InvocationSettled.durable!.version}`,
        )
        // This test intentionally queries raw SQLite; the Drizzle adapter
        // normally decodes the EventTable JSON column before rehydration.
        const original = typeof historical[1]?.data === "string"
          ? JSON.parse(historical[1]!.data as string)
          : historical[1]?.data
        expect(original).toMatchObject({
          activityID: ack.activityID, invocationID: ack.invocationID,
          status: "committed", completedAt,
          outcome: { content: "safely redacted", secret: "[REDACTED]" },
        })
        expect(yield* OxpLedgerCall.settle(domain, ack, input)).toBe(false)
        expect((yield* domain.database.db.get<{ n: number }>("SELECT count(*) AS n FROM event"))?.n).toBe(2)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
    }))

  test("denied pre-dispatch invocation can settle as denied without claiming a tool execution", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("denied-before-claim"))
        expect(yield* OxpLedgerCall.settle(domain, ack, {
          status: "denied", completedAt: Date.now(), errorCode: "CAPABILITY_DENIED",
          outcome: { reason: "capability refused", secret: "[REDACTED]" }, redacted: true,
        })).toBe(true)
        expect(yield* OxpLedgerDispatch.inspect(domain.database.db, domain.expected, ack.invocationID))
          .toEqual({ state: "admitted", dispatchPermitted: false })
        expect((yield* domain.database.db.get<{ status: string }>(
          "SELECT status FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))?.status).toBe("denied")
        expect((yield* domain.database.db.get<{ n: number }>("SELECT count(*) AS n FROM event"))?.n).toBe(2)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
    }))

  test("fabricated acknowledgment, poisoned outcomes and contradictory mutation flags fail before terminal writes", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("unsafe-outcome"))
        expect(() => OxpLedgerCall.settle(domain, { ...ack }, {
          status: "denied", completedAt: Date.now(),
        })).toThrow("missing acknowledgment")
        const cyclic: Record<string, unknown> = {}
        cyclic.self = cyclic
        expect(() => OxpLedgerCall.settle(domain, ack, {
          status: "denied", completedAt: Date.now(), outcome: cyclic,
        })).toThrow("invalid or ambiguous")
        expect(() => OxpLedgerCall.settle(domain, ack, {
          status: "denied", completedAt: Date.now(),
          outcome: { get secret() { throw new Error("unsafe accessor") } },
        })).toThrow("invalid or ambiguous")
        expect(() => OxpLedgerCall.settle(domain, ack, {
          status: "denied", completedAt: Date.now(),
          mutationCommitted: true, mutationAttempted: false,
        })).toThrow("invalid immutable")
        expect(() => OxpLedgerCall.settle(domain, ack, {
          status: "unknown" as OxpLedgerCall.SettlementInput["status"], completedAt: Date.now(),
        })).toThrow("invalid immutable")
        expect((yield* domain.database.db.get<{ status: string }>(
          "SELECT status FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))?.status).toBe("running")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
    }))

  test("valid EventV2 publisher cannot commit a DIFFERENT original status than the terminal invocation", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("mismatched-status"))
        const failed = yield* Effect.exit(domain.activity.settleWithHistory!(
          { invocationID: ack.invocationID, status: "failed", completedAt: Date.now(),
            errorCode: "HOST_FAILED" },
          (handle) => OxpHistoryRecorder.settleDeferred(domain.events, {
            ...handle, status: "denied", errorCode: "HOST_FAILED",
            outcome: { original: "not the terminal status" },
          }),
        ))
        expect(failed._tag).toBe("Failure")
        expect((yield* domain.database.db.get<{ status: string; time_completed: number | null }>(
          "SELECT status,time_completed FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))).toEqual({ status: "running", time_completed: null })
        expect((yield* domain.database.db.get<{ settled_seq: number | null }>(
          "SELECT settled_seq FROM oxp_history_payload WHERE invocation_id='" + ack.invocationID + "'",
        ))?.settled_seq).toBeNull()
        expect((yield* domain.database.db.get<{ n: number }>("SELECT count(*) AS n FROM event"))?.n).toBe(1)
        expect((yield* domain.database.db.get<{ failure_count: number }>(
          "SELECT failure_count FROM oxp_parent_activity WHERE id='" + ack.activityID + "'",
        ))?.failure_count).toBe(0)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
    }))

  test("wrong activity owner in settled EventV2 refuses and rolls back the already attempted status update", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const a = yield* OxpLedgerCall.admit(domain, admission("own-a"))
        const b = yield* OxpLedgerCall.admit(domain, admission("own-b"))
        const finished = yield* Effect.exit(domain.activity.settleWithHistory!(
          { invocationID: a.invocationID, status: "failed", completedAt: Date.now() },
          (handle) => OxpHistoryRecorder.settleDeferred(domain.events, { ...handle, activityID: b.activityID, status: "failed" }),
        ))
        expect(finished._tag).toBe("Failure")
        expect((yield* domain.database.db.get<{ status: string }>(
          "SELECT status FROM oxp_invocation WHERE id='" + a.invocationID + "'",
        ))?.status).toBe("running")
        expect((yield* domain.database.db.get<{ n: number }>("SELECT count(*) AS n FROM event"))?.n).toBe(2)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
    }))

  test("invalid or early completedAt fails closed, missing/raced invocation never emits original settled history", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, admission("early"))
        let calls = 0
        const publisher: OxpActivity.AtomicSettlementPublisher = () => {
          calls++
          return Effect.fail(new Error("should not run"))
        }
        const invalid = yield* Effect.exit(domain.activity.settleWithHistory!(
          { invocationID: ack.invocationID, status: "committed", completedAt: 1 }, publisher,
        ))
        expect(invalid._tag).toBe("Failure")
        const missing = yield* domain.activity.settleWithHistory!(
          { invocationID: OxpActivitySchema.nextInvocationID(), status: "success", completedAt: Date.now() }, publisher,
        )
        expect(missing).toBe(false)
        expect(calls).toBe(0)
        expect((yield* domain.database.db.get<{ status: string }>(
          "SELECT status FROM oxp_invocation WHERE id='" + ack.invocationID + "'",
        ))?.status).toBe("running")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("15 seconds"))))
    }))

  test("legacy native host's distinct Activity and EventV2 handles reject atomic settlement BEFORE write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oxp-legacy-native-settlement-refusal-"))
    try {
      const layer = AppNodeBuilder.build(
        LayerNode.group([Database.node, EventV2.node, OxpActivity.node]),
        [[Database.node, Database.layerFromPath(join(dir, "native.db"))]],
      )
      await Effect.runPromise(Effect.gen(function* () {
        const activity = yield* OxpActivity.Service
        const native = yield* Database.Service
        const begun = yield* activity.begin({
          correlation: { scheme: "mcp-session-id", digest: "native-settle", scope: "unknown" },
          hostRunID: "legacy-native",
          plane: "augmentation",
          tool: "read",
        })
        let published = 0
        const failed = yield* Effect.exit(activity.settleWithHistory!(
          { invocationID: begun.invocationID, status: "failed", completedAt: Date.now() },
          () => Effect.sync(() => { published++; return { deliverAfterCommit: Effect.void } }),
        ))
        expect(failed._tag).toBe("Failure")
        expect(published).toBe(0)
        expect((yield* native.db.get<{ status: string }>(
          "SELECT status FROM oxp_invocation WHERE id='" + begun.invocationID + "'",
        ))?.status).toBe("running")
      }).pipe(Effect.provide(layer), Effect.timeout("20 seconds")))
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 })
    }
  }, 30_000)
})
