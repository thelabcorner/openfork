import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sql } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerSettlementReconcile } from "@opencode-ai/core/oxp-activity/ledger-settlement-reconcile"
import { OxpHistoryPayloadTable } from "@opencode-ai/core/oxp-activity/sql"

/**
 * This test never touches the installed host or production SQLite. The
 * anti-replay tombstone is PRIVATE LEDGER ONLY and retains the minimum opaque
 * invocation ID, not the deleted user's request, output, parent, timestamps,
 * executable args, claim token or root information.
 */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "openfork-p6-retired-invocation-"))
  const nativeFilename = join(dir, "native-session.sqlite")
  const native = new Sqlite(nativeFilename, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE native_session_probe(id TEXT PRIMARY KEY)")
  native.close()
  const canonicalMainFilename = await realpath(nativeFilename)
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const expected = { canonicalMainFilename, generation: 88, manifestDigest: "4b".repeat(32) }
  const db = new Sqlite(ledger, { create: true })
  db.exec("PRAGMA journal_mode=WAL")
  for (const step of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(step.sql)
  for (const step of OxpLedgerDispatch.REVIEWED_DDL) db.exec(step.sql)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  db.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES (1,1,88,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  db.close()
  return { dir, nativeFilename, ledger, expected,
    cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }) }
}
async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try { await run(f) } finally { await f.cleanup() }
}
function prepare(label: string, invocationID = OxpActivitySchema.nextInvocationID(), correlation = "same-parent") {
  return OxpLedgerCall.prepare({
    turnKind: "attributed",
    beginning: {
      invocationID, startedAt: Date.now() - 10,
      correlation: { scheme: "mcp-session-id", digest: "retirement-" + correlation, scope: "unknown" },
      hostRunID: "p6-retirement-owner",
      plane: "augmentation", tool: "write", action: "write",
      rootID: "not-retained-authorized-root",
      detail: { args: { label, rawSecret: "[REDACTED]" } },
    },
    historyRequest: { label, redacted: "[REDACTED]", secret: "[REDACTED]" },
    executableArgs: { label, credential: "never-retain-original-secret-" + label },
  })
}
const counts = (db: Sqlite) => {
  const result: Record<string, number> = {}
  for (const table of [
    "oxp_parent_activity", "oxp_invocation", "oxp_invocation_detail",
    "oxp_history_payload", "oxp_ledger_dispatch_claim",
    "oxp_ledger_retired_invocation", "event", "event_sequence", "event_value",
  ]) {
    result[table] = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM "${table}"`).get()!.n
  }
  return result
}
describe("P6 permanent private-ledger retired invocation anti-replay fence (NOT installed)", () => {
  test("native WAL locked: claimed+settled privacy deletion leaves ONLY opaque retired ID; old ID never re-admits after restart", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.nativeFilename, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      const prepared = prepare("sensitive-executed")
      let savedID: OxpActivitySchema.InvocationID | undefined
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const ack = yield* OxpLedgerCall.admit(domain, prepared)
          savedID = ack.invocationID
          let dispatched = 0
          expect(yield* OxpLedgerCall.executeOnce(
            domain, ack, () => Effect.succeed(true),
            () => Effect.sync(() => { dispatched++; return { success: true } }),
          )).toMatchObject({ state: "executed" })
          expect(dispatched).toBe(1)
          expect(yield* OxpLedgerCall.settle(domain, ack, {
            status: "committed", completedAt: Date.now(),
            mutationAttempted: true, mutationCommitted: true,
            outcome: { result: "redacted-outcome", secret: "[REDACTED]" },
          })).toBe(true)
          expect(yield* domain.activity.deleteHistory(ack.activityID)).toBe(true)
          expect(yield* domain.inspection.invocationDetail(ack.invocationID)).toBeUndefined()
          expect(yield* domain.inspection.get(ack.activityID)).toBeUndefined()
          expect((yield* domain.database.db.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM event WHERE aggregate_id='" + ack.activityID + "'",
          ))?.n).toBe(0)
          expect((yield* domain.database.db.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM oxp_ledger_dispatch_claim",
          ))?.n).toBe(0)
          expect((yield* domain.database.db.get<{ invocation_id: string }>(
            "SELECT invocation_id FROM oxp_ledger_retired_invocation",
          ))?.invocation_id).toBe(savedID)
          expect(Exit.isFailure(yield* Effect.exit(OxpLedgerCall.admit(domain, prepared)))).toBe(true)
          expect(yield* domain.activity.deleteHistory(ack.activityID)).toBe(false)
          expect(dispatched).toBe(1)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("22 seconds"))))
        expect(native.inTransaction).toBe(true)
      } finally {
        native.exec("ROLLBACK")
        native.close()
      }
      const raw = new Sqlite(f.ledger, { readonly: true })
      try {
        expect(counts(raw)).toMatchObject({
          oxp_parent_activity: 0, oxp_invocation: 0,
          oxp_invocation_detail: 0, oxp_history_payload: 0,
          oxp_ledger_dispatch_claim: 0, event: 0, event_sequence: 0,
          event_value: 0, oxp_ledger_retired_invocation: 1,
        })
        expect(raw.query<{ name: string }, []>(
          "PRAGMA table_info(oxp_ledger_retired_invocation)",
        ).all().map((x) => x.name)).toEqual(["invocation_id"])
        const retired = JSON.stringify(
          raw.query<unknown, []>("SELECT * FROM oxp_ledger_retired_invocation").all(),
        )
        expect(retired).not.toContain("never-retain")
        expect(retired).not.toContain("redacted")
        expect(retired).not.toContain("p6-retirement-owner")
        expect(retired).not.toContain("authorized-root")
      } finally { raw.close() }
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const replays = yield* Effect.forEach(
          Array.from({ length: 12 }, () => 0),
          () => Effect.exit(OxpLedgerCall.admit(domain, prepared)),
          { concurrency: 12 },
        )
        expect(replays).toHaveLength(12)
        expect(replays.every(Exit.isFailure)).toBe(true)
        // A new immutable preparation cannot reinterpret the retired ID
        // under a different original request/arguments or timestamp.
        expect(Exit.isFailure(yield* Effect.exit(
          OxpLedgerCall.admit(domain, prepare("different-caller-claims-old-id", savedID!)),
        ))).toBe(true)
        expect(yield* OxpLedgerSettlementReconcile.reconcile(domain.database.readDb, domain.expected, {
          invocationID: savedID!, activityID: OxpActivitySchema.nextActivityID(), hostRunID: "p6-retirement-owner",
        })).toEqual({ state: "absent", dispatchPermitted: false, retryPermitted: false })
        const fresh = yield* OxpLedgerCall.admit(domain, prepare("new-distinct-id"))
        expect(fresh.invocationID).not.toBe(savedID)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
      const source = new Sqlite(f.nativeFilename, { readonly: true })
      try { expect(source.query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM native_session_probe",
      ).get()?.n).toBe(0) } finally { source.close() }
    }), 40_000)

  test("direct invocation deletion and FK CASCADE both retire IDs, including unclaimed and failed/denied calls", async () =>
    withFixture(async (f) => {
      let ids: string[] = []
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const one = yield* OxpLedgerCall.admit(domain, prepare("a"))
        const two = yield* OxpLedgerCall.admit(domain, prepare("b"))
        const three = yield* OxpLedgerCall.admit(domain, prepare("c"))
        ids = [one.invocationID, two.invocationID, three.invocationID]
        expect(one.activityID).toBe(two.activityID)
        expect(two.activityID).toBe(three.activityID)
        expect(yield* OxpLedgerCall.settle(domain, two, {
          status: "denied", completedAt: Date.now(), errorCode: "NO_CAPABILITY",
        })).toBe(true)
        const oneDirect = yield* domain.database.db.run(
          sql`DELETE FROM oxp_invocation WHERE id = ${one.invocationID}`,
        )
        expect(oneDirect).toBeDefined()
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM oxp_ledger_retired_invocation",
        ))?.n).toBe(1)
        expect(yield* domain.activity.deleteHistory(one.activityID)).toBe(true)
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM oxp_ledger_retired_invocation",
        ))?.n).toBe(3)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
      const raw = new Sqlite(f.ledger, { readonly: true })
      try {
        expect(raw.query<{ invocation_id: string }, []>(
          "SELECT invocation_id FROM oxp_ledger_retired_invocation",
        ).all().map((x) => x.invocation_id).sort()).toEqual(ids.sort())
        expect(counts(raw)).toMatchObject({
          oxp_parent_activity: 0, oxp_invocation: 0,
          oxp_ledger_dispatch_claim: 0, oxp_ledger_retired_invocation: 3,
        })
      } finally { raw.close() }
    }), 35_000)

  test("unattributed admission uses the same durable retirement fence; no shortcut through synthetic parent identity", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const id = OxpActivitySchema.nextInvocationID()
        const first = OxpLedgerCall.prepare({
          turnKind: "unattributed",
          beginning: {
            invocationID: id,
            startedAt: Date.now(),
            hostRunID: "p6-unattributed-owner",
            plane: "augmentation",
            tool: "read", action: "read", rootID: "unnamed",
            detail: { args: { secret: "[REDACTED]" } },
          },
          historyRequest: { action: "read", secret: "[REDACTED]" },
          executableArgs: { action: "read", secret: "unattributed-private-input" },
        })
        const ack = yield* OxpLedgerCall.admit(domain, first)
        expect(ack.activityID.startsWith("oxpa_unattributed_")).toBe(true)
        expect(yield* domain.activity.deleteHistory(ack.activityID)).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerCall.admit(domain, first)))).toBe(true)
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM oxp_ledger_retired_invocation",
        ))?.n).toBe(1)
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM event",
        ))?.n).toBe(0)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("18 seconds"))))
    }))

  test("legacy import may contain long branded OXP IDs; privacy deletion cannot depend on an arbitrary new 128-byte cap", async () =>
    withFixture(async (f) => {
      const raw = new Sqlite(f.ledger, { create: false })
      const legacyID = "oxpi_" + "l".repeat(220)
      const parentID = OxpActivitySchema.nextActivityID()
      try {
        raw.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=OFF")
        raw.query("INSERT INTO oxp_parent_activity(id,first_seen_at,last_seen_at) VALUES (?,1000,1000)").run(parentID)
        raw.query(
          "INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,time_started) VALUES (?,?,'legacy-host','augmentation','read',1000)",
        ).run(legacyID, parentID)
        raw.query("DELETE FROM oxp_parent_activity WHERE id=?").run(parentID)
        expect(raw.query<{ invocation_id: string }, []>(
          "SELECT invocation_id FROM oxp_ledger_retired_invocation",
        ).get()?.invocation_id).toBe(legacyID)
        expect(() => raw.query(
          "INSERT INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,time_started) VALUES (?,?,'forged','augmentation','read',1000)",
        ).run(legacyID, parentID)).toThrow("retired")
      } finally { raw.close() }
    }))

  test("UPDATE/DELETE of retired fence, reused ID, OR REPLACE and ID mutation all fail closed at SQL boundary", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, prepare("immutable"))
        // SQLite's INSERT OR REPLACE can delete an old PK in a conflict
        // resolver without calling DELETE triggers if recursive_triggers=OFF.
        // The BEFORE INSERT fence must block the candidate BEFORE REPLACE.
        expect(Exit.isFailure(yield* Effect.exit(domain.database.db.run(sql`
          INSERT OR REPLACE INTO oxp_invocation (id,activity_id,host_run_id,plane,tool,time_started)
          VALUES (${ack.invocationID},${ack.activityID},'forged','augmentation','write',1000)
        `)))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(domain.database.db.run(sql`
          UPDATE oxp_invocation SET id = ${OxpActivitySchema.nextInvocationID()} WHERE id = ${ack.invocationID}
        `)))).toBe(true)
        expect(yield* domain.activity.deleteHistory(ack.activityID)).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(domain.database.db.run(sql`
          DELETE FROM oxp_ledger_retired_invocation WHERE invocation_id = ${ack.invocationID}
        `)))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(domain.database.db.run(sql`
          UPDATE oxp_ledger_retired_invocation SET invocation_id = ${OxpActivitySchema.nextInvocationID()}
          WHERE invocation_id = ${ack.invocationID}
        `)))).toBe(true)
        for (const command of ["INSERT", "INSERT OR IGNORE", "INSERT OR REPLACE"]) {
          const attempt = yield* Effect.exit(domain.database.db.run(sql.raw(
            command + " INTO oxp_invocation(id,activity_id,host_run_id,plane,tool,time_started) " +
            "VALUES ('" + ack.invocationID + "','forged-parent','forged','augmentation','write',1000)",
          )))
          expect(Exit.isFailure(attempt)).toBe(true)
        }
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM oxp_ledger_retired_invocation",
        ))?.n).toBe(1)
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM oxp_invocation",
        ))?.n).toBe(0)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
    }))

  test("a failed outer EventV2 deletion transaction rolls back the tombstone, FK cascade and original history together", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, prepare("rollback"))
        const attempt = yield* Effect.exit(domain.events.removeWithDomain(ack.activityID, (tx) =>
          Effect.gen(function* () {
            yield* tx.run(sql`DELETE FROM oxp_parent_activity WHERE id = ${ack.activityID}`).pipe(Effect.orDie)
            const inserted = yield* tx.get<{ n: number }>(
              "SELECT COUNT(*) AS n FROM oxp_ledger_retired_invocation",
            ).pipe(Effect.orDie)
            expect(inserted?.n).toBe(1)
            return yield* Effect.die(new Error("inject transaction failure after trigger"))
          }),
        ))
        expect(Exit.isFailure(attempt)).toBe(true)
        expect((yield* domain.inspection.get(ack.activityID))?.call_count).toBe(1)
        expect((yield* domain.inspection.invocations({ activityID: ack.activityID })).items).toHaveLength(1)
        expect((yield* domain.database.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM event"))?.n).toBe(1)
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM oxp_ledger_retired_invocation",
        ))?.n).toBe(0)
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM oxp_ledger_dispatch_claim",
        ))?.n).toBe(1)
        expect(yield* domain.activity.deleteHistory(ack.activityID)).toBe(true)
        expect((yield* domain.database.db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM oxp_ledger_retired_invocation",
        ))?.n).toBe(1)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
    }))

  test("a tampered retired-ID trigger or table fails the whole existing ACTIVE ledger owner schema gate", async () =>
    withFixture(async (f) => {
      const raw = new Sqlite(f.ledger, { create: false })
      try {
        raw.exec("DROP TRIGGER oxp_ledger_reject_retired_or_duplicate_invocation")
      } finally { raw.close() }
      expect(Exit.isFailure(await Effect.runPromise(Effect.exit(
        Effect.scoped(Effect.gen(function* () {
          yield* OxpLedgerDomain.Service
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))),
      )))).toBe(true)
      // Do not auto-repair, rebuild, or choose the native Session store.
      const native = new Sqlite(f.nativeFilename, { readonly: true })
      try {
        expect(native.query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='oxp_ledger_retired_invocation'",
        ).get()).toBeNull()
      } finally { native.close() }
    }))
})
