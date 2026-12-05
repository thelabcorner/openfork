import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerHistoryRead } from "../../src/server/routes/instance/httpapi/handlers/ledger-history-read"

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), "openfork-p6-http-private-history-"))
  const main = join(folder, "native-session.db")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE session (id TEXT PRIMARY KEY); CREATE TABLE native_probe (id INTEGER PRIMARY KEY)")
  // Deliberately add a decoy OXP-shaped table to the native file. Any accidental
  // fallback to native Database.Service would have distinct or corrupt rows.
  native.exec("CREATE TABLE oxp_invocation (id TEXT PRIMARY KEY, activity_id TEXT NOT NULL)")
  native.close()
  const canonicalMainFilename = await realpath(main)
  const expected = { canonicalMainFilename, manifestDigest: "a7".repeat(32), generation: 47 }
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const target = new Sqlite(ledger, { create: true })
  target.exec("PRAGMA journal_mode=WAL")
  for (const item of OxpLedgerSchema.reviewedSnapshot().statements) target.exec(item.sql)
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) target.exec(item.sql)
  target.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  target.exec(OxpLedgerGeneration.MIGRATION_DDL)
  target.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,47,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  target.close()
  return {
    folder, main, ledger, expected,
    cleanup: () => rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }),
  }
}
async function withFixture(task: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture()
  try { await task(f) } finally { await f.cleanup() }
}
function prepared(label: string, historyRequest?: Record<string, unknown>) {
  return OxpLedgerCall.prepare({
    turnKind: "attributed",
    beginning: {
      invocationID: OxpActivitySchema.nextInvocationID(),
      startedAt: Date.now() - 100,
      correlation: { scheme: "mcp-session-id", digest: "private-http-" + label, scope: "unknown" },
      hostRunID: "p6-http-candidate-only",
      plane: "augmentation",
      tool: "read",
      action: "read",
      rootID: "candidate-test-root",
      detail: { args: { label, credential: "[REDACTED]" } },
    },
    historyRequest: historyRequest ?? { label, credential: "[REDACTED]" },
    executableArgs: { label, credential: "original-executable-only-not-in-history" },
  })
}

describe("P6 original HTTP OXP history decoder pinned to ONE isolated private domain (not installed)", () => {
  test("native writer stays locked: admitted & settled original history, activity list/detail and archive all read from private WAL", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          expect(domain.database.filename).toBe(f.ledger)
          const ack = yield* OxpLedgerCall.admit(domain, prepared("single"))
          const initial = yield* OxpLedgerHistoryRead.read(domain, ack.invocationID)
          expect(initial).toMatchObject({ request: { label: "single", credential: "[REDACTED]" } })
          expect(initial?.outcome).toBeUndefined()
          expect((yield* domain.inspection.get(ack.activityID))?.call_count).toBe(1)
          expect((yield* domain.inspection.invocations({ activityID: ack.activityID })).items)
            .toHaveLength(1)
          expect((yield* domain.inspection.invocationDetail(ack.invocationID))?.request)
            .toEqual({ args: { label: "single", credential: "[REDACTED]" } })
          const executed = yield* OxpLedgerCall.executeOnce(
            domain, ack, () => Effect.succeed(true), () => Effect.succeed("executed"),
          )
          expect(executed.state).toBe("executed")
          expect(yield* OxpLedgerCall.settle(domain, ack, {
            status: "committed", completedAt: Date.now(),
            mutationAttempted: true, mutationCommitted: true,
            detail: { output: "bounded" }, outcome: { result: "full-original", secret: "[REDACTED]" },
            redacted: true,
          })).toBe(true)
          expect(yield* OxpLedgerHistoryRead.read(domain, ack.invocationID)).toEqual({
            request: { label: "single", credential: "[REDACTED]" },
            outcome: { result: "full-original", secret: "[REDACTED]" },
          })
          expect(yield* domain.activity.archive(ack.activityID, true)).toBe(true)
          expect(yield* domain.inspection.list()).toHaveLength(0)
          expect((yield* domain.inspection.list({ includeArchived: true }))).toHaveLength(1)
          // Archiving is UI metadata only: canonical EventV2 history remains.
          expect((yield* OxpLedgerHistoryRead.read(domain, ack.invocationID))?.outcome)
            .toEqual({ result: "full-original", secret: "[REDACTED]" })
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
        expect(native.inTransaction).toBe(true)
      } finally {
        native.exec("ROLLBACK")
        native.close()
      }
      const original = new Sqlite(f.main, { readonly: true })
      try {
        expect(original.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oxp_invocation").get()?.n).toBe(0)
        expect(original.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM native_probe").get()?.n).toBe(0)
      } finally { original.close() }
    }), 40_000)

  test("read-only exact HTTP history decoder rehydrates staged 1.24 MB original request AND outcome across restart", async () =>
    withFixture(async (f) => {
      const big = "S".repeat(1_240_000)
      let id: OxpActivitySchema.InvocationID | undefined
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, prepared("staged", { marker: "request", text: big }))
        id = ack.invocationID
        yield* OxpLedgerCall.executeOnce(domain, ack, () => Effect.succeed(true), () => Effect.succeed("executed"))
        expect(yield* OxpLedgerCall.settle(domain, ack, {
          status: "success", completedAt: Date.now(),
          outcome: { marker: "outcome", text: big, redacted: "[REDACTED]" },
          redacted: true,
        })).toBe(true)
        expect(yield* OxpLedgerHistoryRead.read(domain, ack.invocationID)).toEqual({
          request: { marker: "request", text: big },
          outcome: { marker: "outcome", text: big, redacted: "[REDACTED]" },
        })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const after = yield* OxpLedgerHistoryRead.read(domain, id!)
        expect(after?.request).toEqual({ marker: "request", text: big })
        expect(after?.outcome).toEqual({ marker: "outcome", text: big, redacted: "[REDACTED]" })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
    }), 50_000)

  test("missing ID, forged native Database alias and wrong ACTIVE generation never trigger fallback or silently return another history", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, prepared("real"))
        expect(yield* OxpLedgerHistoryRead.read(domain, OxpActivitySchema.nextInvocationID())).toBeUndefined()
        // An object that copies the complete public service shape (including
        // its legitimate filename) must not spoof an open ledger-owner lease.
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHistoryRead.read({
          ...domain,
        }, ack.invocationID)))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHistoryRead.read({
          ...domain,
          database: { ...domain.database, filename: f.main },
        }, ack.invocationID)))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHistoryRead.read({
          ...domain,
          expected: { ...domain.expected, generation: domain.expected.generation + 1 },
        }, ack.invocationID)))).toBe(true)
        expect((yield* OxpLedgerHistoryRead.read(domain, ack.invocationID))?.request)
          .toEqual({ label: "real", credential: "[REDACTED]" })
        // A mutable database header must not override the externally pinned
        // ACTIVE generation, even when the in-memory domain remains authentic.
        yield* domain.database.db.run(
          "UPDATE oxp_ledger_generation SET generation = 48 WHERE id = 1",
        )
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHistoryRead.read(domain, ack.invocationID)))).toBe(true)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
    }))

  test("a captured private reader domain stops being valid after its process owner scope closes", async () =>
    withFixture(async (f) => {
      const saved = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, prepared("stale-owner"))
        expect((yield* OxpLedgerHistoryRead.read(domain, ack.invocationID))?.request)
          .toMatchObject({ label: "stale-owner" })
        return { domain, invocationID: ack.invocationID }
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      const expired = await Effect.runPromise(Effect.exit(
        OxpLedgerHistoryRead.read(saved.domain, saved.invocationID),
      ))
      expect(Exit.isFailure(expired)).toBe(true)
      // Reacquiring an independently validated owner of this SAME existing
      // generation succeeds, but cannot resurrect the expired service object.
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const newOwner = yield* OxpLedgerDomain.Service
        expect((yield* OxpLedgerHistoryRead.read(newOwner, saved.invocationID))?.request)
          .toMatchObject({ label: "stale-owner" })
        expect(Exit.isFailure(yield* Effect.exit(
          OxpLedgerHistoryRead.read(saved.domain, saved.invocationID),
        ))).toBe(true)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }))

  test("tampering the original EventV2 phase pointer fails closed rather than supplying partial or legacy native contents", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, prepared("corrupt"))
        expect((yield* OxpLedgerHistoryRead.read(domain, ack.invocationID))?.request).toMatchObject({
          label: "corrupt",
        })
        yield* domain.database.db.run(
          "UPDATE oxp_history_payload SET admitted_seq = 4096 WHERE invocation_id = '" + ack.invocationID + "'",
        )
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHistoryRead.read(domain, ack.invocationID)))).toBe(true)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
    }))
})
