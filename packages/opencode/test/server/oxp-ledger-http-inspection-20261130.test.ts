import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Effect, Exit } from "effect"
import { sql } from "drizzle-orm"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerHttpInspection } from "../../src/server/routes/instance/httpapi/handlers/ledger-http-inspection"
import { OxpLedgerHttpMutation } from "../../src/server/routes/instance/httpapi/handlers/ledger-http-mutation"
import { OxpLedgerHttpAuthorized } from "../../src/server/routes/instance/httpapi/handlers/ledger-http-authorized"

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), "openfork-p6-http-private-inspection-"))
  const main = join(folder, "native-session.db")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE session (id TEXT PRIMARY KEY)")
  native.exec("CREATE TABLE oxp_invocation (id TEXT PRIMARY KEY, activity_id TEXT NOT NULL)")
  native.query("INSERT INTO oxp_invocation(id,activity_id) VALUES('native-fake','native-fake-activity')").run()
  native.close()
  const canonicalMainFilename = await realpath(main)
  const expected = { canonicalMainFilename, manifestDigest: "f9".repeat(32), generation: 49 }
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const target = new Sqlite(ledger, { create: true })
  target.exec("PRAGMA journal_mode=WAL")
  for (const item of OxpLedgerSchema.reviewedSnapshot().statements) target.exec(item.sql)
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) target.exec(item.sql)
  target.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  target.exec(OxpLedgerGeneration.MIGRATION_DDL)
  target.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,49,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  target.close()
  return {
    folder, main, ledger, expected,
    cleanup: () => rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }),
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function withFixture(work: (f: Fixture) => Promise<void>) {
  const f = await fixture()
  try { await work(f) } finally { await f.cleanup() }
}
function original(label: string, digest: string, startedAt: number) {
  return OxpLedgerCall.prepare({
    turnKind: "attributed",
    beginning: {
      invocationID: OxpActivitySchema.nextInvocationID(),
      startedAt,
      correlation: { scheme: "mcp-session-id", digest, scope: "unknown" },
      hostRunID: "p6-http-inspection-host",
      plane: "augmentation",
      tool: "read",
      action: "read",
      rootID: "source-test-root",
      rootAlias: "private-root",
      initialLinks: [
        { kind: "root", ref: "source-test-root", relation: "accessed", label: "Source Root" },
      ],
      detail: { args: { label, credential: "[REDACTED]" } },
    },
    historyRequest: { label, credential: "[REDACTED]" },
    executableArgs: { label, credential: "secret-raw-execution-args" },
  })
}

describe("P6 source-only private OXP HTTP inspection, NOT a live route", () => {
  test("native WAL write-locked: exact global activity/list/page/resource/detail projections use ONLY private rows", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const start = Date.now() - 1000
          const a = yield* OxpLedgerCall.admit(domain, original("one", "group-a", start))
          const b = yield* OxpLedgerCall.admit(domain, original("two", "group-a", start + 1))
          const c = yield* OxpLedgerCall.admit(domain, original("three", "group-a", start + 2))
          const d = yield* OxpLedgerCall.admit(domain, original("other", "group-b", start + 3))
          expect(a.activityID).toBe(b.activityID)
          expect(b.activityID).toBe(c.activityID)
          expect(d.activityID).not.toBe(a.activityID)
          const action = yield* OxpLedgerCall.executeOnce(
            domain, b, () => Effect.succeed(true), () => Effect.succeed("read"),
          )
          expect(action.state).toBe("executed")
          expect(yield* OxpLedgerCall.settle(domain, b, {
            status: "success",
            completedAt: Date.now(),
            outcome: { result: "private-outcome", credential: "[REDACTED]" },
            redacted: true,
          })).toBe(true)
          const parents = yield* OxpLedgerHttpInspection.list(domain)
          expect(parents).toHaveLength(2)
          expect(parents.map((row) => row.id)).toContain(a.activityID)
          expect(parents.map((row) => row.id)).toContain(d.activityID)
          const firstParent = yield* OxpLedgerHttpInspection.list(domain, { limit: 1 })
          expect(firstParent).toHaveLength(1)
          const secondParent = yield* OxpLedgerHttpInspection.list(domain, {
            limit: 1,
            before: { lastSeenAt: firstParent[0]!.lastSeenAt, id: firstParent[0]!.id },
          })
          expect(secondParent).toHaveLength(1)
          expect(secondParent[0]!.id).not.toBe(firstParent[0]!.id)
          const parent = yield* OxpLedgerHttpInspection.get(domain, a.activityID)
          expect(parent).toMatchObject({
            id: a.activityID, callCount: 3, augmentationCalls: 3,
            lastRootAlias: "private-root",
          })
          expect(parent).not.toHaveProperty("first_seen_at")
          expect(yield* OxpLedgerHttpInspection.get(domain, OxpActivitySchema.nextActivityID()))
            .toBeNull()
          const first = yield* OxpLedgerHttpInspection.invocations(domain, {
            activityID: a.activityID, limit: 2,
          })
          expect(first.items).toHaveLength(2)
          expect(first.more).toBe(true)
          expect(first.before).toBeDefined()
          expect(first.items.map((row) => row.id)).toEqual([c.invocationID, b.invocationID])
          expect(first.items.every((row) =>
            row.links.some((link) => link.ref === "source-test-root" && link.kind === "root"),
          )).toBe(true)
          const second = yield* OxpLedgerHttpInspection.invocations(domain, {
            activityID: a.activityID, limit: 2, before: first.before,
          })
          expect(second.items.map((row) => row.id)).toEqual([a.invocationID])
          expect(second.more).toBe(false)
          const resource = yield* OxpLedgerHttpInspection.resource(domain, {
            kind: "root", ref: "source-test-root", limit: 10,
          })
          expect(resource).toHaveLength(4)
          expect(resource.every((row) => row.ref === "source-test-root")).toBe(true)
          const detail = yield* OxpLedgerHttpInspection.detail(domain, b.invocationID)
          expect(detail).toEqual({
            invocationID: b.invocationID,
            request: { label: "two", credential: "[REDACTED]" },
            outcome: { result: "private-outcome", credential: "[REDACTED]" },
          })
          expect(JSON.stringify(detail)).not.toContain("secret-raw-execution-args")
          expect(yield* OxpLedgerHttpInspection.detail(domain, OxpActivitySchema.nextInvocationID())).toBeNull()
          // Native table is deliberately populated with a decoy ID and remains
          // locked; no API projection can consult it or fall back to its data.
          expect((yield* OxpLedgerHttpInspection.invocations(domain, {
            activityID: "native-fake-activity" as OxpActivitySchema.ActivityID, limit: 10,
          })).items).toHaveLength(0)
          expect(yield* domain.activity.archive(a.activityID, true)).toBe(true)
          expect((yield* OxpLedgerHttpInspection.list(domain)).map((row) => row.id)).toEqual([d.activityID])
          const archived = yield* OxpLedgerHttpInspection.list(domain, { includeArchived: true })
          expect(archived.map((row) => row.id)).toContain(a.activityID)
          expect(archived.find((row) => row.id === a.activityID)?.archivedAt).toEqual(expect.any(Number))
          expect((yield* OxpLedgerHttpInspection.detail(domain, b.invocationID))?.outcome)
            .toEqual({ result: "private-outcome", credential: "[REDACTED]" })
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
        expect(native.inTransaction).toBe(true)
      } finally { native.exec("ROLLBACK"); native.close() }
      const originalNative = new Sqlite(f.main, { readonly: true, create: false })
      try {
        expect(originalNative.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oxp_invocation").get()?.n).toBe(1)
      } finally { originalNative.close() }
    }), 45_000)

  test("1.24 MB original EventV2 history survives owner restart and projects through the SAME HTTP detail decoder", async () =>
    withFixture(async (f) => {
      const big = "H".repeat(1_240_000)
      let saved: OxpActivitySchema.InvocationID | undefined
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const a = OxpLedgerCall.prepare({
          turnKind: "unattributed",
          beginning: {
            invocationID: OxpActivitySchema.nextInvocationID(),
            startedAt: Date.now(),
            hostRunID: "p6-http-large-history",
            plane: "augmentation",
            tool: "read",
            detail: { args: { original: "[REDACTED]" } },
          },
          historyRequest: { marker: "large-original-request", bytes: big },
          executableArgs: { original: "never-expose-executable-args" },
        })
        const ack = yield* OxpLedgerCall.admit(domain, a)
        saved = ack.invocationID
        const claimed = yield* OxpLedgerCall.executeOnce(
          domain, ack, () => Effect.succeed(true), () => Effect.succeed("handled"),
        )
        expect(claimed.state).toBe("executed")
        expect(yield* OxpLedgerCall.settle(domain, ack, {
          status: "success", completedAt: Date.now(),
          outcome: { marker: "large-original-outcome", bytes: big, credential: "[REDACTED]" },
          redacted: true,
        })).toBe(true)
        const read = yield* OxpLedgerHttpInspection.detail(domain, ack.invocationID)
        expect(read?.request).toEqual({ marker: "large-original-request", bytes: big })
        expect(read?.outcome).toEqual({
          marker: "large-original-outcome", bytes: big, credential: "[REDACTED]",
        })
        expect(JSON.stringify(read)).not.toContain("never-expose-executable-args")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const read = yield* OxpLedgerHttpInspection.detail(domain, saved!)
        expect(read?.request).toEqual({ marker: "large-original-request", bytes: big })
        expect(read?.outcome).toEqual({
          marker: "large-original-outcome", bytes: big, credential: "[REDACTED]",
        })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
    }), 65_000)

  test("copied or expired owner, native filename forgery and wrong pinned generation never access private HTTP inspection", async () =>
    withFixture(async (f) => {
      const saved = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("private", "forgery-test", Date.now()))
        for (const fake of [
          { ...domain },
          { ...domain, database: { ...domain.database, filename: f.main } },
          { ...domain, expected: { ...domain.expected, generation: 50 } },
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHttpInspection.list(fake)))).toBe(true)
          expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHttpInspection.detail(fake, ack.invocationID)))).toBe(true)
        }
        expect((yield* OxpLedgerHttpInspection.get(domain, ack.activityID))?.callCount).toBe(1)
        return { domain, ack }
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      const rejected = await Effect.runPromise(Effect.all({
        list: Effect.exit(OxpLedgerHttpInspection.list(saved.domain)),
        get: Effect.exit(OxpLedgerHttpInspection.get(saved.domain, saved.ack.activityID)),
        invocations: Effect.exit(OxpLedgerHttpInspection.invocations(
          saved.domain, { activityID: saved.ack.activityID },
        )),
        resource: Effect.exit(OxpLedgerHttpInspection.resource(
          saved.domain, { kind: "root", ref: "source-test-root" },
        )),
        detail: Effect.exit(OxpLedgerHttpInspection.detail(saved.domain, saved.ack.invocationID)),
      }))
      expect(Object.values(rejected).every((outcome) => outcome._tag === "Failure")).toBe(true)
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const reopened = yield* OxpLedgerDomain.Service
        expect((yield* OxpLedgerHttpInspection.get(reopened, saved.ack.activityID))?.callCount).toBe(1)
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHttpInspection.list(saved.domain)))).toBe(true)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 40_000)

  test("generation drift is rejected in the SAME private WAL snapshot across all HTTP query shapes", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("generation", "marker-test", Date.now()))
        expect((yield* OxpLedgerHttpInspection.list(domain))).toHaveLength(1)
        yield* domain.database.db.run("UPDATE oxp_ledger_generation SET generation=50 WHERE id=1")
        const denied = yield* Effect.all({
          list: Effect.exit(OxpLedgerHttpInspection.list(domain)),
          get: Effect.exit(OxpLedgerHttpInspection.get(domain, ack.activityID)),
          invocations: Effect.exit(OxpLedgerHttpInspection.invocations(domain, { activityID: ack.activityID })),
          resource: Effect.exit(OxpLedgerHttpInspection.resource(
            domain, { kind: "root", ref: "source-test-root" },
          )),
          detail: Effect.exit(OxpLedgerHttpInspection.detail(domain, ack.invocationID)),
        })
        expect(Object.values(denied).every((outcome) => outcome._tag === "Failure")).toBe(true)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
    }))

  test("corrupted original EventV2 phase pointer cannot fall back to SQLite detail or native transcripts", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("corrupt", "corrupt-test", Date.now()))
        expect((yield* OxpLedgerHttpInspection.detail(domain, ack.invocationID))?.request)
          .toEqual({ label: "corrupt", credential: "[REDACTED]" })
        yield* domain.database.db.run(
          "UPDATE oxp_history_payload SET admitted_seq=4096 WHERE invocation_id='" + ack.invocationID + "'",
        )
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHttpInspection.detail(domain, ack.invocationID)))).toBe(true)
        // A list query can remain available for UI while exact original
        // history is rejected; it must not opportunistically consult native.
        expect((yield* OxpLedgerHttpInspection.list(domain))).toHaveLength(1)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("20 seconds"))))
    }))
})


describe("P6 source-only private HTTP original-history delete on SAME generation-fenced writer", () => {
  test("native WAL locked: delete erases private original EventV2 and replay authority, preserving native rows and unrelated OXP history", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const erasedPlan = original("erase", "erase-parent", Date.now())
          const erased = yield* OxpLedgerCall.admit(domain, erasedPlan)
          const survivor = yield* OxpLedgerCall.admit(domain, original("keep", "different-parent", Date.now() + 1))
          const once = yield* OxpLedgerCall.executeOnce(
            domain, erased, () => Effect.succeed(true), () => Effect.succeed("handled"),
          )
          expect(once.state).toBe("executed")
          expect(yield* OxpLedgerCall.settle(domain, erased, {
            status: "success", completedAt: Date.now(),
            outcome: { evidence: "private-original-event-v2", secret: "[REDACTED]" },
            redacted: true,
          })).toBe(true)
          expect((yield* OxpLedgerHttpInspection.detail(domain, erased.invocationID))?.outcome)
            .toMatchObject({ evidence: "private-original-event-v2" })

          expect(yield* OxpLedgerHttpMutation.deleteOriginalHistory(domain, erased.activityID)).toBe(true)
          expect(yield* OxpLedgerHttpInspection.get(domain, erased.activityID)).toBeNull()
          expect(yield* OxpLedgerHttpInspection.detail(domain, erased.invocationID)).toBeNull()
          expect((yield* OxpLedgerHttpInspection.list(domain)).map((row) => row.id))
            .toEqual([survivor.activityID])
          const retired = yield* domain.database.readDb.get<{ n: number }>(
            sql`SELECT count(*) AS n FROM oxp_ledger_retired_invocation WHERE invocation_id = ${erased.invocationID}`,
          )
          expect(retired?.n).toBe(1)
          const originalEvents = yield* domain.database.readDb.get<{ n: number }>(
            sql`SELECT count(*) AS n FROM event WHERE aggregate_id = ${erased.activityID}`,
          )
          expect(originalEvents?.n).toBe(0)
          const originalValues = yield* domain.database.readDb.get<{ n: number }>(
            sql`SELECT count(*) AS n FROM event_value WHERE aggregate_id = ${erased.activityID}`,
          )
          expect(originalValues?.n).toBe(0)
          // The original invocation ID was erased but its minimal private
          // tombstone must still refuse re-admission/redispatch after deletion.
          expect(Exit.isFailure(yield* Effect.exit(OxpLedgerCall.admit(domain, erasedPlan)))).toBe(true)
          expect((yield* OxpLedgerHttpInspection.list(domain)).map((row) => row.id))
            .toEqual([survivor.activityID])
          expect(native.inTransaction).toBe(true)
        }).pipe(
          Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"),
        )))
      } finally { native.exec("ROLLBACK"); native.close() }
      const after = new Sqlite(f.main, { readonly: true, create: false })
      try {
        expect(after.query<{ n: number }, []>("SELECT count(*) AS n FROM oxp_invocation").get()?.n).toBe(1)
        expect(after.query<{ id: string }, []>("SELECT id FROM oxp_invocation").get()?.id).toBe("native-fake")
      } finally { after.close() }
    }), 45_000)

  test("stale generation refuses DELETE in its EventV2 writer and retains original parent, pointer and payload", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const a = yield* OxpLedgerCall.admit(domain, original("retain", "generation-delete", Date.now()))
        const before = yield* domain.database.readDb.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM oxp_history_payload WHERE invocation_id = ${a.invocationID}`,
        )
        expect(before?.n).toBe(1)
        yield* domain.database.db.run("UPDATE oxp_ledger_generation SET generation=50 WHERE id=1")
        expect(Exit.isFailure(yield* Effect.exit(
          OxpLedgerHttpMutation.deleteOriginalHistory(domain, a.activityID),
        ))).toBe(true)
        const retained = yield* domain.database.readDb.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM oxp_parent_activity WHERE id = ${a.activityID}`,
        )
        expect(retained?.n).toBe(1)
        const pointer = yield* domain.database.readDb.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM oxp_history_payload WHERE invocation_id = ${a.invocationID}`,
        )
        expect(pointer?.n).toBe(1)
        const retired = yield* domain.database.readDb.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM oxp_ledger_retired_invocation WHERE invocation_id = ${a.invocationID}`,
        )
        expect(retired?.n).toBe(0)
        // Only fixture code restores the externally invalid generation.
        // This is not a runtime rollback or permission to activate a ledger.
        yield* domain.database.db.run("UPDATE oxp_ledger_generation SET generation=49 WHERE id=1")
        expect((yield* OxpLedgerHttpInspection.get(domain, a.activityID))?.callCount).toBe(1)
        expect(yield* OxpLedgerHttpMutation.deleteOriginalHistory(domain, a.activityID)).toBe(true)
      }).pipe(
        Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"),
      )))
    }), 45_000)

  test("expired/copied private domain cannot delete, and nonexistent aggregate remains absent", async () =>
    withFixture(async (f) => {
      const saved = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const a = yield* OxpLedgerCall.admit(domain, original("owner", "expired-delete", Date.now()))
        expect(Exit.isFailure(yield* Effect.exit(
          OxpLedgerHttpMutation.deleteOriginalHistory({ ...domain }, a.activityID),
        ))).toBe(true)
        expect(yield* OxpLedgerHttpMutation.deleteOriginalHistory(
          domain, OxpActivitySchema.nextActivityID(),
        )).toBe(false)
        expect((yield* OxpLedgerHttpInspection.get(domain, a.activityID))?.callCount).toBe(1)
        return { domain, activityID: a.activityID }
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      const expired = await Effect.runPromise(Effect.exit(
        OxpLedgerHttpMutation.deleteOriginalHistory(saved.domain, saved.activityID),
      ))
      expect(Exit.isFailure(expired)).toBe(true)
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const current = yield* OxpLedgerDomain.Service
        expect((yield* OxpLedgerHttpInspection.get(current, saved.activityID))?.callCount).toBe(1)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 40_000)
})


describe("P6 SOURCE-ONLY private HTTP activity PATCH uses ONE generation-fenced writer", () => {
  function originalWithTitle(label: string, digest: string) {
    return OxpLedgerCall.prepare({
      turnKind: "attributed",
      beginning: {
        invocationID: OxpActivitySchema.nextInvocationID(),
        startedAt: Date.now(),
        correlation: { scheme: "mcp-session-id", digest, scope: "unknown" },
        hostRunID: "p6-http-atomic-patch-source",
        plane: "augmentation",
        tool: "read",
        action: "read",
        summary: { path: "docs/atomic-ledger-repair.md" },
        detail: { args: { title: label, credential: "[REDACTED]" } },
      },
      historyRequest: { title: label, credential: "[REDACTED]" },
      executableArgs: { title: label, credential: "UNSAFE_PRIVATE_EXECUTION_ARG" },
    })
  }

  test("combined regenerate + manual title + archive writes private parent atomically under native WAL lock", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const created = yield* OxpLedgerCall.admit(domain, originalWithTitle("Generated from bounded OXP evidence", "atomic-patch"))
          const other = yield* OxpLedgerCall.admit(domain, original("other activity", "other-atomic-patch", Date.now() + 1))
          const updated: string[] = []
          const unsubscribe = yield* domain.events.listenType(OxpActivityContract.Event.Updated, () =>
            Effect.sync(() => { updated.push("updated") }))
          const first = yield* OxpLedgerHttpMutation.patchOriginalActivity(domain, created.activityID, {
            regenerateTitle: true, title: "  User selected title  ", archived: true,
          })
          expect(first).toBe(true)
          const after = yield* OxpLedgerHttpInspection.get(domain, created.activityID)
          expect(after?.title).toBe("User selected title")
          expect(after?.archivedAt).toEqual(expect.any(Number))
          // Exact native PATCH fanout order: regenerate, rename, archive.
          // All three notifications happen ONLY after one durable COMMIT.
          expect(updated).toHaveLength(3)
          expect((yield* OxpLedgerHttpInspection.get(domain, other.activityID))?.archivedAt).toBeUndefined()
          // Restoration and explicit title clearing keep the original HTTP
          // patch semantics. The private HTTP reader returns the new state.
          expect(yield* OxpLedgerHttpMutation.patchOriginalActivity(domain, created.activityID, {
            archived: false, clearTitle: true,
          })).toBe(true)
          const restored = yield* OxpLedgerHttpInspection.get(domain, created.activityID)
          expect(restored?.title).toBeUndefined()
          expect(restored?.archivedAt).toBeUndefined()
          expect(updated).toHaveLength(5)
          expect(yield* OxpLedgerHttpMutation.patchOriginalActivity(domain, created.activityID, {
            regenerateTitle: true,
          })).toBe(true)
          expect((yield* OxpLedgerHttpInspection.get(domain, created.activityID))?.title)
            .toBe("Generated from bounded OXP evidence")
          expect(yield* OxpLedgerHttpMutation.patchOriginalActivity(domain, created.activityID, {})).toBe(false)
          expect(updated).toHaveLength(6)
          yield* unsubscribe
          // No original EventV2 or sensitive execution body was lost or moved
          // to the native WAL when patching the private parent.
          const detail = yield* OxpLedgerHttpInspection.detail(domain, created.invocationID)
          expect(detail?.request).toMatchObject({ title: "Generated from bounded OXP evidence" })
          expect(JSON.stringify(detail)).not.toContain("UNSAFE_PRIVATE_EXECUTION_ARG")
          expect(native.inTransaction).toBe(true)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
      } finally { native.exec("ROLLBACK"); native.close() }
      const afterNative = new Sqlite(f.main, { readonly: true, create: false })
      try {
        expect(afterNative.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oxp_invocation").get()?.n).toBe(1)
      } finally { afterNative.close() }
    }), 45_000)

  test("retired generation refuses multi-field PATCH and never commits its title or archive portion", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const a = yield* OxpLedgerCall.admit(domain, originalWithTitle("Retain original label", "retired-patch"))
        const before = yield* OxpLedgerHttpInspection.get(domain, a.activityID)
        expect(before?.title).toBeUndefined()
        yield* domain.database.db.run("UPDATE oxp_ledger_generation SET generation=50 WHERE id=1")
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHttpMutation.patchOriginalActivity(
          domain, a.activityID, { title: "unauthorized", archived: true },
        )))).toBe(true)
        // Even an empty or idempotent update may not silently accept a
        // retired generation and return an apparently successful response.
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHttpMutation.patchOriginalActivity(
          domain, a.activityID, {},
        )))).toBe(true)
        const retained = yield* domain.database.readDb.get<{
          title: string | null; archived: number | null
        }>(sql`SELECT title, time_archived AS archived
              FROM oxp_parent_activity WHERE id = ${a.activityID}`)
        expect(retained).toMatchObject({ title: null, archived: null })
        expect((yield* domain.database.readDb.get<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM oxp_invocation WHERE id = ${a.invocationID}`,
        ))?.n).toBe(1)
        // Disposable fixture ONLY; an installed host cannot self-authorize
        // generation rollback by changing the marker it was supposed to pin.
        yield* domain.database.db.run("UPDATE oxp_ledger_generation SET generation=49 WHERE id=1")
        expect(yield* OxpLedgerHttpMutation.patchOriginalActivity(domain, a.activityID, {
          title: "permitted after fixture reset", archived: true,
        })).toBe(true)
        expect((yield* OxpLedgerHttpInspection.get(domain, a.activityID))?.title)
          .toBe("permitted after fixture reset")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
    }), 40_000)

  test("Core PATCH owner guard is executed by the actual writer and rolls back a rejected compound update", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const a = yield* OxpLedgerCall.admit(domain, originalWithTitle("Core writer guard", "guard-patch"))
        const guarded = domain.activity.patchGuarded
        expect(guarded).toBeDefined()
        let called = 0
        const denied = yield* Effect.exit(guarded!(a.activityID, {
          regenerateTitle: true, title: "must not be stored", archived: true,
        }, (writer) => Effect.gen(function* () {
          called++
          // The provided writer is the *real* transactional SQL owner and can
          // see the same live generation row as activity mutations.
          const marker = yield* writer.get<{ generation: number }>(
            "SELECT generation FROM oxp_ledger_generation WHERE id = 1",
          )
          expect(marker?.generation).toBe(49)
          return yield* Effect.fail(new Error("simulated owner lease revoked under writer"))
        })))
        expect(Exit.isFailure(denied)).toBe(true)
        expect(called).toBe(1)
        const parent = yield* domain.database.readDb.get<{
          title: string | null; archived: number | null
        }>(sql`SELECT title, time_archived AS archived
              FROM oxp_parent_activity WHERE id = ${a.activityID}`)
        expect(parent).toMatchObject({ title: null, archived: null })
        expect((yield* OxpLedgerHttpInspection.get(domain, a.activityID))?.callCount).toBe(1)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
    }), 40_000)

  test("copied/expired owners, invalid extra PATCH keys and oversize titles refuse without mutations", async () =>
    withFixture(async (f) => {
      const captured = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const a = yield* OxpLedgerCall.admit(domain, originalWithTitle("Safe label", "invalid-patch"))
        for (const patch of [
          { title: "attempt", unsupportedField: "foreign" },
          { title: "X".repeat(257) },
          // The HTTP schema counts characters; Core's 256-BYTE ceiling still
          // rejects a multi-byte title before any accompanying archive write.
          { title: "ü".repeat(256), archived: true },
          { archived: "true" },
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(
            OxpLedgerHttpMutation.patchOriginalActivity(domain, a.activityID, patch as never),
          ))).toBe(true)
        }
        expect(Exit.isFailure(yield* Effect.exit(OxpLedgerHttpMutation.patchOriginalActivity(
          { ...domain }, a.activityID, { title: "copy must fail" },
        )))).toBe(true)
        expect(yield* OxpLedgerHttpMutation.patchOriginalActivity(
          domain, OxpActivitySchema.nextActivityID(), { title: "not present" },
        )).toBe(false)
        expect((yield* OxpLedgerHttpInspection.get(domain, a.activityID))?.title).toBeUndefined()
        return { domain, activityID: a.activityID }
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      const expired = await Effect.runPromise(Effect.exit(OxpLedgerHttpMutation.patchOriginalActivity(
        captured.domain, captured.activityID, { title: "expired must fail" },
      )))
      expect(Exit.isFailure(expired)).toBe(true)
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const current = yield* OxpLedgerDomain.Service
        expect((yield* OxpLedgerHttpInspection.get(current, captured.activityID))?.title).toBeUndefined()
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 40_000)
})


describe("P6 private HTTP atomic PATCH SQL rollback proof (SOURCE-ONLY)", () => {
  test("a real SQLite UPDATE abort cannot retain half of a regenerate+rename+archive PATCH", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const a = yield* OxpLedgerCall.admit(domain, original("existing", "patch-sql-rollback", Date.now()))
        const observed: string[] = []
        const unsubscribe = yield* domain.events.listenType(OxpActivityContract.Event.Updated, () =>
          Effect.sync(() => { observed.push("updated") }))
        // This ordinary SQL trigger applies to ALL connections to the
        // private ledger (unlike a TEMP trigger tied to one connection).
        yield* domain.database.db.run(`
          CREATE TRIGGER p6_patch_test_abort
          BEFORE UPDATE ON oxp_parent_activity
          WHEN NEW.time_archived IS NOT NULL
          BEGIN SELECT RAISE(ABORT, 'p6_atomic_patch_forced_rollback'); END
        `)
        const outcome = yield* Effect.exit(OxpLedgerHttpMutation.patchOriginalActivity(
          domain, a.activityID,
          { regenerateTitle: true, title: "must not commit", archived: true },
        ))
        expect(Exit.isFailure(outcome)).toBe(true)
        expect(observed).toHaveLength(0)
        const row = yield* domain.database.readDb.get<{
          title: string | null; user_set: number; archived: number | null
        }>(sql`SELECT title, title_user_set AS user_set, time_archived AS archived
              FROM oxp_parent_activity WHERE id = ${a.activityID}`)
        expect(row).toMatchObject({ title: null, user_set: 0, archived: null })
        expect((yield* OxpLedgerHttpInspection.get(domain, a.activityID))?.callCount).toBe(1)
        expect((yield* OxpLedgerHttpInspection.detail(domain, a.invocationID))?.request)
          .toMatchObject({ label: "existing" })
        yield* domain.database.db.run("DROP TRIGGER p6_patch_test_abort")
        expect(yield* OxpLedgerHttpMutation.patchOriginalActivity(domain, a.activityID, {
          title: "now committed", archived: true,
        })).toBe(true)
        const committed = yield* OxpLedgerHttpInspection.get(domain, a.activityID)
        expect(committed?.title).toBe("now committed")
        expect(committed?.archivedAt).toEqual(expect.any(Number))
        expect(observed).toHaveLength(2)
        yield* unsubscribe
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("25 seconds"))))
    }), 40_000)
})


describe("P6 private HTTP PATCH survives scoped ledger-owner release and reopen (SOURCE-ONLY)", () => {
  test("saved original EventV2 and title/archive survive a new physical owner while the native WAL remains locked", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        const saved = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const ack = yield* OxpLedgerCall.admit(domain, original("durable-patch", "patch-restart", Date.now()))
          expect(yield* OxpLedgerHttpMutation.patchOriginalActivity(domain, ack.activityID, {
            title: "Durable private PATCH title", archived: true,
          })).toBe(true)
          return { domain, ack }
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
        const expired = await Effect.runPromise(Effect.exit(OxpLedgerHttpMutation.patchOriginalActivity(
          saved.domain, saved.ack.activityID, { archived: false },
        )))
        expect(Exit.isFailure(expired)).toBe(true)
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const reopened = yield* OxpLedgerDomain.Service
          const view = yield* OxpLedgerHttpInspection.get(reopened, saved.ack.activityID)
          expect(view?.title).toBe("Durable private PATCH title")
          expect(view?.archivedAt).toEqual(expect.any(Number))
          expect((yield* OxpLedgerHttpInspection.detail(reopened, saved.ack.invocationID))?.request)
            .toMatchObject({ label: "durable-patch" })
          expect(yield* OxpLedgerHttpMutation.patchOriginalActivity(reopened, saved.ack.activityID, {
            archived: false,
          })).toBe(true)
          expect((yield* OxpLedgerHttpInspection.get(reopened, saved.ack.activityID))?.archivedAt)
            .toBeUndefined()
          expect(native.inTransaction).toBe(true)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      } finally { native.exec("ROLLBACK"); native.close() }
      const originalNative = new Sqlite(f.main, { readonly: true, create: false })
      try {
        expect(originalNative.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oxp_invocation").get()?.n)
          .toBe(1)
      } finally { originalNative.close() }
    }), 45_000)
})


describe("P6.1 source-only authenticated unified private original OXP HTTP consumer (NOT installed)", () => {
  test("locked native WAL: one authenticated consumer routes list/get/invocations/resource/detail/headers/PATCH/DELETE ONLY to the same private generation", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const a = yield* OxpLedgerCall.admit(domain, original("visible-private", "authorized-parent-a", Date.now()))
          const b = yield* OxpLedgerCall.admit(domain, original("FOREIGN-PRIVATE-MUST-NOT-ESCAPE", "authorized-parent-b", Date.now()+1))
          expect(a.activityID).not.toBe(b.activityID)
          const committed = yield* OxpLedgerCall.executeOnce(domain, a,
            () => Effect.succeed(true), () => Effect.succeed("done"))
          expect(committed.state).toBe("executed")
          expect(yield* OxpLedgerCall.settle(domain, a, {
            status: "success", completedAt: Date.now(),
            outcome: { outcome: "private original acknowledged" },
          })).toBe(true)
          let before = 0
          let after = 0
          let globalGrant = true
          const visible = new Set([a.activityID])
          const principal: OxpLedgerHttpAuthorized.PrincipalAuthorization = {
            preflight: (op, activityID) => Effect.sync(() => {
              before++
              if ((op === "list" || op === "resource") && !globalGrant) {
                throw new Error("No global OXP history grant")
              }
              if (activityID && !visible.has(activityID)) {
                throw new Error("OXP activity not visible to authenticated actor")
              }
            }),
            snapshotRevalidate: (op, activityID) => {
              if ((op === "list" || op === "resource") && !globalGrant) {
                throw new Error("Global OXP snapshot visibility revoked")
              }
              if (activityID && !visible.has(activityID)) {
                throw new Error("Foreign original OXP SQL aggregate is not visible")
              }
            },
            revalidate: (op, activityID) => Effect.sync(() => {
              after++
              if ((op === "list" || op === "resource") && !globalGrant) {
                throw new Error("Global OXP history revoked")
              }
              if (activityID && !visible.has(activityID)) {
                throw new Error("OXP activity visibility revoked")
              }
            }),
          }
          const http = OxpLedgerHttpAuthorized.bind(domain, principal)
          expect((yield* http.list()).map(x => x.id).sort()).toEqual([a.activityID, b.activityID].sort())
          expect((yield* http.get(a.activityID))?.id).toBe(a.activityID)
          expect((yield* http.invocations({ activityID: a.activityID })).items.map(x=>x.id))
            .toEqual([a.invocationID])
          expect((yield* http.resource({ kind: "root", ref: "source-test-root" })).length).toBe(2)
          const detail = yield* http.detail(a.invocationID)
          expect(detail?.request).toMatchObject({ label: "visible-private" })
          expect(detail?.outcome).toMatchObject({ outcome: "private original acknowledged" })
          expect(JSON.stringify(detail)).not.toContain("secret-raw-execution-args")
          const events = yield* http.headers(a.activityID, { limit: 5 })
          expect(events.events.map(x=>x.kind)).toEqual(["admitted", "settled"])
          expect(events.proof).toBe("private-event-v2-headers-only")
          const rejectedGet = yield* Effect.exit(http.get(b.activityID))
          expect(Exit.isFailure(rejectedGet)).toBe(true)
          const rejectedDetails = yield* Effect.exit(http.detail(b.invocationID))
          expect(Exit.isFailure(rejectedDetails)).toBe(true)
          const rejectedHeaders = yield* Effect.exit(http.headers(b.activityID))
          expect(Exit.isFailure(rejectedHeaders)).toBe(true)
          const rejectedInvocations = yield* Effect.exit(http.invocations({ activityID: b.activityID }))
          expect(Exit.isFailure(rejectedInvocations)).toBe(true)
          globalGrant = false
          expect((yield* Effect.exit(http.list()))._tag).toBe("Failure")
          expect((yield* Effect.exit(http.resource({ kind: "root", ref: "source-test-root" })))._tag).toBe("Failure")
          globalGrant = true
          expect(yield* http.patch(a.activityID, { title: "authored via private original PATCH", archived: true }))
            .toBe(true)
          expect((yield* http.get(a.activityID))?.title).toBe("authored via private original PATCH")
          expect((yield* http.get(a.activityID))?.archivedAt).toEqual(expect.any(Number))
          const deleted = yield* http.delete(a.activityID)
          expect(deleted).toBe(true)
          expect(yield* http.get(a.activityID)).toBeNull()
          visible.add(b.activityID)
          expect((yield* http.get(b.activityID))?.id).toBe(b.activityID)
          expect((yield* http.detail(b.invocationID))?.request)
            .toMatchObject({ label: "FOREIGN-PRIVATE-MUST-NOT-ESCAPE" })
          expect(before).toBeGreaterThanOrEqual(10)
          expect(after).toBeGreaterThanOrEqual(8)
          expect(native.inTransaction).toBe(true)
          const originalNative = new Sqlite(f.main, { readonly: true, create: false })
          try {
            expect(originalNative.query<{ n:number }, []>("SELECT COUNT(*) AS n FROM oxp_invocation").get()?.n).toBe(1)
          } finally { originalNative.close() }
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
      } finally { native.exec("ROLLBACK"); native.close() }
    }), 50_000)

  test("detail authorizes the actual private SQL invocation owner BEFORE loading original EventV2 payload; actor revocation during egress suppresses all reads", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const a = yield* OxpLedgerCall.admit(domain, original("visible", "detail-owner-a", Date.now()))
        const b = yield* OxpLedgerCall.admit(domain, original("denied", "detail-owner-b", Date.now()+1))
        const observed: string[] = []
        let revokeGet = false
        let revokeDetail = false
        let detailed = 0
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: (op, parent) => Effect.sync(() => {
            observed.push("pre:" + op + ":" + (parent ?? "lookup"))
          }),
          snapshotRevalidate: (op, parent) => {
            observed.push("snapshot:" + op + ":" + (parent ?? "lookup"))
            if (op === "detail" && parent === b.activityID) {
              throw new Error("Denied foreign original payload before hydration")
            }
          },
          revalidate: (op, parent) => Effect.sync(() => {
            observed.push("check:" + op + ":" + (parent ?? "lookup"))
            if (op === "get" && revokeGet) throw new Error("Revoked HTTP response after private read")
            if (op === "detail" && parent === a.activityID && revokeDetail && ++detailed >= 1) {
              throw new Error("Revoked HTTP detail response at egress")
            }
          }),
        })
        const denied = yield* Effect.exit(http.detail(b.invocationID))
        expect(Exit.isFailure(denied)).toBe(true)
        expect(observed.filter(x=>x==="snapshot:detail:" + b.activityID)).toHaveLength(1)
        expect(observed).not.toContain("check:detail:" + a.activityID)
        expect((yield* http.detail(a.invocationID))?.request).toMatchObject({ label: "visible" })
        revokeGet = true
        expect((yield* Effect.exit(http.get(a.activityID)))._tag).toBe("Failure")
        revokeDetail = true
        detailed = 0
        expect((yield* Effect.exit(http.detail(a.invocationID)))._tag).toBe("Failure")
        expect(detailed).toBe(1)
        const invalid = yield* Effect.exit(http.detail(OxpActivitySchema.nextInvocationID()))
        expect(Exit.isFailure(invalid)).toBe(false)
        if (Exit.isSuccess(invalid)) expect(invalid.value).toBeNull()
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 40_000)

  test("principal revoked at exact private BEGIN IMMEDIATE PATCH/DELETE writer prevents both mutations and suppresses event projection", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("protected", "write-gate", Date.now()))
        let checks = 0
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void,
          snapshotRevalidate: (op) => {
            if (op === "patch" || op === "delete") {
              checks++
              throw new Error("Authenticated original HTTP write grant revoked before writer")
            }
          },
          revalidate: () => Effect.void,
        })
        let published = 0
        const unsubscribe = yield* domain.events.listenType(OxpActivityContract.Event.Updated, () =>
          Effect.sync(() => { published++ }))
        const patch = yield* Effect.exit(http.patch(ack.activityID, { title: "FORBIDDEN-PATCH" }))
        const deletion = yield* Effect.exit(http.delete(ack.activityID))
        expect(Exit.isFailure(patch)).toBe(true)
        expect(Exit.isFailure(deletion)).toBe(true)
        expect(checks).toBe(2)
        const parent = yield* OxpLedgerHttpInspection.get(domain, ack.activityID)
        expect(parent?.title).toBeUndefined()
        expect((yield* OxpLedgerHttpInspection.detail(domain,ack.invocationID))?.request)
          .toMatchObject({label:"protected"})
        expect(published).toBe(0)
        yield* unsubscribe
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 40_000)

  test("revocation AFTER committed private PATCH/DELETE returns explicit committed-withheld response, never a replayable safe refusal", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("once", "egress-write", Date.now()))
        const other = yield* OxpLedgerCall.admit(domain, original("untouched", "egress-other", Date.now()+1))
        let patchRevalidations = 0
        let deleteRevalidations = 0
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void,
          snapshotRevalidate: () => {},
          revalidate: (op) => Effect.sync(() => {
            if (op === "patch" && ++patchRevalidations === 1) {
              throw new Error("PATCH caller revoked after durable COMMIT")
            }
            if (op === "delete" && ++deleteRevalidations === 1) {
              throw new Error("DELETE caller revoked after durable COMMIT")
            }
          }),
        })
        const changed = yield* Effect.exit(http.patch(ack.activityID, { title:"persisted-no-response" }))
        expect(Exit.isFailure(changed)).toBe(true)
        if (Exit.isFailure(changed)) {
          const error = Cause.squash(changed.cause)
          expect(error).toBeInstanceOf(OxpLedgerHttpAuthorized.MutationResponseRevoked)
          if (error instanceof OxpLedgerHttpAuthorized.MutationResponseRevoked) {
            expect(error.code).toBe("OXP_HTTP_MUTATION_COMMITTED_RESPONSE_REVOKED")
            expect(error.committed).toBe(true)
            expect(error.retryPermitted).toBe(false)
          }
        }
        expect((yield* OxpLedgerHttpInspection.get(domain, ack.activityID))?.title)
          .toBe("persisted-no-response")
        const deleted = yield* Effect.exit(http.delete(ack.activityID))
        expect(Exit.isFailure(deleted)).toBe(true)
        expect(yield* OxpLedgerHttpInspection.get(domain, ack.activityID)).toBeNull()
        expect((yield* OxpLedgerHttpInspection.detail(domain,other.invocationID))?.request)
          .toMatchObject({label:"untouched"})
        expect(patchRevalidations).toBe(1)
        expect(deleteRevalidations).toBe(1)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 40_000)

  test("invalid principal and copied/expired owner never construct or reuse an authenticated original consumer", async () =>
    withFixture(async (f) => {
      let closed: ReturnType<typeof OxpLedgerHttpAuthorized.bind> | undefined
      let lastID: OxpActivitySchema.ActivityID | undefined
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("closed", "unauth", Date.now()))
        lastID = ack.activityID
        expect(() => OxpLedgerHttpAuthorized.bind(domain, {} as any)).toThrow()
        expect(() => OxpLedgerHttpAuthorized.bind({ ...domain } as OxpLedgerDomain.Interface, {
          preflight: () => Effect.void,
          snapshotRevalidate: () => {},
          revalidate: () => Effect.void,
        })).toThrow()
        closed = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void,
          snapshotRevalidate: () => {},
          revalidate: () => Effect.void,
        })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      expect(closed).toBeDefined()
      expect(lastID).toBeDefined()
      expect((await Effect.runPromiseExit(closed!.get(lastID!)))._tag).toBe("Failure")
      expect((await Effect.runPromiseExit(closed!.patch(lastID!, { title: "MUST NOT WRITE" })))._tag)
        .toBe("Failure")
    }), 40_000)
})


describe("P6.1 authenticated private OXP HTTP generation coherence", () => {
  test("external authorization cannot make an inactive generation look like a valid original activity read/write; never falls back to native", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("protected-by-generation", "private-p61-gen", Date.now()))
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void,
          snapshotRevalidate: () => {},
          revalidate: () => Effect.void,
        })
        expect((yield* http.get(ack.activityID))?.id).toBe(ack.activityID)
        // Test fixture only: a real migration owner must control this marker.
        // The actor remains authorized, but the original ledger has retired.
        yield* domain.database.db.run(
          sql`UPDATE oxp_ledger_generation SET state = 'retired', retired_at = 3000 WHERE id = 1`,
        )
        expect((yield* Effect.exit(http.get(ack.activityID)))._tag).toBe("Failure")
        expect((yield* Effect.exit(http.detail(ack.invocationID)))._tag).toBe("Failure")
        expect((yield* Effect.exit(http.headers(ack.activityID)))._tag).toBe("Failure")
        expect((yield* Effect.exit(http.patch(ack.activityID, { title: "FORBIDDEN-OLD-GENERATION" })))._tag)
          .toBe("Failure")
        expect((yield* Effect.exit(http.delete(ack.activityID)))._tag).toBe("Failure")
        const existing = yield* domain.database.db.get<{ title: string | null; n: number }>(
          sql`SELECT title, (SELECT count(*) FROM oxp_invocation WHERE activity_id = ${ack.activityID}) AS n
              FROM oxp_parent_activity WHERE id = ${ack.activityID}`,
        )
        expect(existing).toMatchObject({ title: null, n: 1 })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 40_000)
})


describe("P6.1 no asynchronous authorization inside private SQLite WAL snapshots/writers", () => {
  test("an accidentally async/Effect-returning in-transaction grant verifier refuses detail, headers, PATCH and DELETE before original payload or mutation", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("guarded", "p61-sync-only", Date.now()))
        let preflights = 0
        let egress = 0
        const asyncVerifier = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.sync(() => { preflights++ }),
          // Simulate a future caller mistakenly passing a deferred Effect.
          // Under no circumstances may the private BEGIN IMMEDIATE writer
          // await this object (or interpret it as an allowed boolean).
          snapshotRevalidate: (() => Effect.void) as any,
          revalidate: () => Effect.sync(() => { egress++ }),
        })
        expect((yield* Effect.exit(asyncVerifier.detail(ack.invocationID)))._tag).toBe("Failure")
        expect((yield* Effect.exit(asyncVerifier.headers(ack.activityID)))._tag).toBe("Failure")
        expect((yield* Effect.exit(asyncVerifier.patch(ack.activityID, {
          title: "WRONG-AUTH-RESULT-CANNOT-WRITE",
        })))._tag).toBe("Failure")
        expect((yield* Effect.exit(asyncVerifier.delete(ack.activityID)))._tag).toBe("Failure")
        expect(preflights).toBeGreaterThanOrEqual(4)
        expect(egress).toBe(0)
        expect((yield* OxpLedgerHttpInspection.get(domain, ack.activityID))?.title).toBeUndefined()
        expect((yield* OxpLedgerHttpInspection.detail(domain, ack.invocationID))?.request)
          .toMatchObject({ label: "guarded" })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 45_000)
})


describe("P6.1 private original HTTP authorization egress owner-lifetime race", () => {
  test("private owner closes while caller egress verification awaits: never release original HTTP read payload after Flock closes", async () =>
    withFixture(async (f) => {
      function deferred<T>() {
        let resolve!: (value: T) => void
        const promise = new Promise<T>((done) => { resolve = done })
        return { promise, resolve }
      }
      const ready = deferred<{
        readonly http: ReturnType<typeof OxpLedgerHttpAuthorized.bind>
        readonly activityID: OxpActivitySchema.ActivityID
      }>()
      const closeOwner = deferred<void>()
      const egressEntered = deferred<void>()
      const continueEgress = deferred<void>()
      const ownerRun = Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("NEVER-EGRESS-AFTER-OWNER-CLOSE", "p61-owner-egress", Date.now()))
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void,
          snapshotRevalidate: () => {},
          revalidate: () => Effect.promise(async () => {
            egressEntered.resolve()
            await continueEgress.promise
          }),
        })
        ready.resolve({ http, activityID: ack.activityID })
        yield* Effect.promise(() => closeOwner.promise)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      try {
        const { http, activityID } = await ready.promise
        const read = Effect.runPromiseExit(http.get(activityID))
        // The SQL snapshot has already produced the private projection. The
        // host's external auth Effect is suspended before user-visible egress.
        await egressEntered.promise
        closeOwner.resolve()
        await ownerRun // closes physical private Flock and invalidates domain
        continueEgress.resolve()
        const result = await read
        expect(result._tag).toBe("Failure")
      } finally {
        closeOwner.resolve()
        continueEgress.resolve()
        await ownerRun.catch(() => {})
      }
    }), 45_000)
})


describe("P6.3 source-only original OXP private attribution consumer (NOT installed)", () => {
  test("native Session WAL write-locked: Core's real empirical projection and workload read only the original private EventV2 generation, not the decoy native row", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create:false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const now = Date.now() - 10_000
          const a = yield* OxpLedgerCall.admit(domain, original("private-attribution-a","p63-owner-a",now))
          const b = yield* OxpLedgerCall.admit(domain, original("private-attribution-b","p63-owner-b",now+1000))
          expect(a.activityID).not.toBe(b.activityID)
          expect((yield* OxpLedgerCall.executeOnce(domain,a,
            () => Effect.succeed(true), () => Effect.succeed("actual private producer"),
          )).state).toBe("executed")
          expect(yield* OxpLedgerCall.settle(domain,a,{
            status:"success", completedAt:now+500,
            contextResult: {chars:180,source:"observed_boundary",schema:"oxp-boundary-primary-text/v1"},
            outcome:{ok:true},
          })).toBe(true)
          const accessed: string[] = []
          const http = OxpLedgerHttpAuthorized.bind(domain, {
            preflight: (op, parent) => Effect.sync(() => { accessed.push("pre:"+op+":"+(parent??"global")) }),
            snapshotRevalidate: (op, parent) => {
              accessed.push("snapshot:"+op+":"+(parent??"global"))
            },
            revalidate: (op, parent) => Effect.sync(() => {
              accessed.push("post:"+op+":"+(parent??"global"))
            }),
          })
          const full = yield* http.attribution()
          expect(full.totals.calls).toBe(2)
          expect(full.totals.activities).toBe(2)
          const repeated = yield* http.attribution()
          // Core's own bounded watermark/rollup cache is reused for the SAME
          // private domain rather than re-reading all historical invocations
          // on every sidebar poll. Native scope cannot share this identity.
          expect(repeated.totals).toBe(full.totals)
          expect(full.totals.byTool.some(row=>row.tool==="read" && row.calls===2)).toBe(true)
          expect(full.model.kind).toBe("empirical-tool-usage")
          expect(full.model.components.observedToolPayload).toBe(true)
          expect(full.coverage.result.observed_boundary).toBe(1)
          expect(full.scope).toEqual({})
          const onlyA = yield* http.attribution({activityID:a.activityID})
          expect(onlyA.totals.calls).toBe(1)
          expect(onlyA.totals.activities).toBe(1)
          expect(onlyA.coverage.result.observed_boundary).toBe(1)
          expect(onlyA.scope.activityID).toBe(a.activityID)
          const onlyB = yield* http.attribution({activityID:b.activityID})
          expect(onlyB.totals.calls).toBe(1)
          expect(onlyB.coverage.result.observed_boundary).toBe(0)
          const workload = yield* http.attribution({
            since:now-100, until:now+2000, includeWorkload:true,
          })
          expect(workload.totals.calls).toBe(2)
          expect(workload.workload?.totals.calls).toBe(2)
          expect(workload.workload?.totals.successes).toBe(1)
          expect(workload.workload?.totals.running).toBe(1)
          expect(workload.workload?.scope).toMatchObject({since:now-100,until:now+2000})
          expect(workload.model.calibration).toEqual(full.model.calibration)
          // Use the EXACT installed GET /global/oxp/attribution query
          // representation: the HTTP wire passes literal string "true", not
          // Core's boolean. The private adapter must preserve workload.
          const existingHttpQuery = yield* http.attributionQuery({
            since: now-100, until: now+2000, includeWorkload: "true",
          })
          expect(existingHttpQuery.totals.calls).toBe(2)
          expect(existingHttpQuery.workload?.totals.calls).toBe(2)
          expect(existingHttpQuery.workload?.totals.successes).toBe(1)
          expect(existingHttpQuery.model.calibration).toEqual(full.model.calibration)
          expect(accessed).toContain("pre:attribution:global")
          expect(accessed).toContain("snapshot:attribution:"+a.activityID)
          expect(accessed).toContain("post:attribution:"+a.activityID)
          expect(native.inTransaction).toBe(true)
          expect(native.query<{n:number},[]>("SELECT count(*) as n FROM oxp_invocation").get()?.n).toBe(1)
          expect((yield* domain.database.readDb.get<{n:number}>(
            sql`SELECT count(*) as n FROM oxp_invocation`))?.n).toBe(2)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      } finally { native.exec("ROLLBACK"); native.close() }
    }), 90_000)

  test("global attribution and foreign per-activity projections are independently denied, including last-moment synchronous revocation and async egress", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const now = Date.now()-5000
        const a = yield* OxpLedgerCall.admit(domain, original("allowed","p63-visible",now))
        const b = yield* OxpLedgerCall.admit(domain, original("foreign","p63-hidden",now+1))
        const visible = new Set([a.activityID])
        let globalGrant = false
        let revokeBeforeReader = false
        let revokeAtEgress = false
        let entered = 0
        let returned = 0
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: (op,parent) => Effect.sync(() => {
            entered++
            if (op !== "attribution") return
            if (parent ? !visible.has(parent) : !globalGrant) {
              throw new Error("original attribution not authorized at preflight")
            }
          }),
          snapshotRevalidate: (op) => {
            if (op==="attribution" && revokeBeforeReader) {
              throw new Error("OXP attribution grant revoked at private reader")
            }
          },
          revalidate: (op) => Effect.sync(() => {
            returned++
            if (op==="attribution" && revokeAtEgress) {
              throw new Error("OXP attribution grant revoked before HTTP egress")
            }
          }),
        })
        const allowed = yield* http.attribution({activityID:a.activityID})
        expect(allowed.totals.calls).toBe(1)
        expect((yield* Effect.exit(http.attribution()))._tag).toBe("Failure")
        expect((yield* Effect.exit(http.attribution({activityID:b.activityID})))._tag).toBe("Failure")
        revokeBeforeReader = true
        expect((yield* Effect.exit(http.attribution({activityID:a.activityID})))._tag).toBe("Failure")
        revokeBeforeReader = false
        revokeAtEgress = true
        expect((yield* Effect.exit(http.attribution({activityID:a.activityID})))._tag).toBe("Failure")
        revokeAtEgress = false
        globalGrant = true
        expect((yield* http.attribution()).totals.calls).toBe(2)
        expect(entered).toBeGreaterThanOrEqual(6)
        expect(returned).toBeGreaterThanOrEqual(3)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 50_000)

  test("fresh canonical projector immediately reflects private original DELETE, rejects retired generation, and refuses expired physical ownership with no native fallback", async () => {
    let expired: ReturnType<typeof OxpLedgerHttpAuthorized.bind> | undefined
    await withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const now = Date.now()-2000
        const a = yield* OxpLedgerCall.admit(domain, original("to-delete","p63-deleted",now))
        const b = yield* OxpLedgerCall.admit(domain, original("to-retain","p63-retained",now+1))
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void,
          snapshotRevalidate: () => {},
          revalidate: () => Effect.void,
        })
        expired=http
        expect((yield* http.attribution()).totals.calls).toBe(2)
        expect(yield* http.delete(a.activityID)).toBe(true)
        expect((yield* http.attribution()).totals.calls).toBe(1)
        expect((yield* http.attribution({activityID:a.activityID})).totals.calls).toBe(0)
        expect((yield* http.attribution({activityID:b.activityID})).totals.calls).toBe(1)
        yield* domain.database.db.run(sql`UPDATE oxp_ledger_generation SET state='retired',retired_at=3000 WHERE id=1`)
        expect((yield* Effect.exit(http.attribution()))._tag).toBe("Failure")
        expect((yield* Effect.exit(http.attribution({activityID:b.activityID})))._tag).toBe("Failure")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      expect(expired).toBeDefined()
      expect((await Effect.runPromiseExit(expired!.attribution()))._tag).toBe("Failure")
    })
  }, 90_000)

  test("untrusted async snapshot verifier fails closed; rejected workload time windows never return original source metrics", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        yield* OxpLedgerCall.admit(domain, original("opaque","p63-untrusted",Date.now()))
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void,
          snapshotRevalidate: (() => Promise.resolve()) as any,
          revalidate: () => Effect.void,
        })
        expect((yield* Effect.exit(http.attribution()))._tag).toBe("Failure")
        const allowed = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void, snapshotRevalidate: () => {}, revalidate: () => Effect.void,
        })
        expect((yield* Effect.exit(allowed.attribution({ includeWorkload:true })))._tag).toBe("Failure")
        expect((yield* Effect.exit(allowed.attribution({
          includeWorkload:true, since:0, until:90*24*60*60*1000+1,
        })))._tag).toBe("Failure")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 50_000)
})


describe("P6.3 original private attribution response-generation egress race", () => {
  test("retiring SQL generation during the asynchronous authenticated egress check cannot release a stale computed private attribution snapshot", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        yield* OxpLedgerCall.admit(domain, original("never-return-retired","p63-retirement-egress",Date.now()))
        let reachedEgress = 0
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void,
          snapshotRevalidate: () => {},
          revalidate: (op) => op !== "attribution" ? Effect.void
            : Effect.gen(function* () {
                reachedEgress++
                // Deliberate adversarial in-fixture operator transition.
                // The owner is still physically live, but the generation
                // was retired AFTER Core's original OXP SQL calculation and
                // BEFORE an authorized HTTP actor would receive the reply.
                yield* domain.database.db.run(sql`
                  UPDATE oxp_ledger_generation
                  SET state='retired',retired_at=3500 WHERE id=1
                `)
              }),
        })
        const result = yield* Effect.exit(http.attribution())
        expect(reachedEgress).toBe(1)
        expect(Exit.isFailure(result)).toBe(true)
        const persisted = yield* domain.database.db.get<{ state: string }>(
          sql`SELECT state FROM oxp_ledger_generation WHERE id=1`,
        )
        expect(persisted?.state).toBe("retired")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 60_000)
})


describe("P6.3 private original HTTP writer response-generation retirement race", () => {
  test("original PATCH already committed, generation retires during auth egress: explicit COMMITTED but non-replayable response, no false safe failure", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const ack = yield* OxpLedgerCall.admit(domain, original("write-retired-after-commit","p63-write-egress",Date.now()))
        let retiredAtEgress = 0
        const http = OxpLedgerHttpAuthorized.bind(domain, {
          preflight: () => Effect.void,
          snapshotRevalidate: () => {},
          revalidate: (op) => op !== "patch" ? Effect.void : Effect.gen(function* () {
            retiredAtEgress++
            yield* domain.database.db.run(sql`UPDATE oxp_ledger_generation
              SET state='retired',retired_at=3550 WHERE id=1`)
          }),
        })
        const response = yield* Effect.exit(http.patch(ack.activityID, {
          title:"P63-DURABLE-NO-RETRY",
        }))
        expect(retiredAtEgress).toBe(1)
        expect(Exit.isFailure(response)).toBe(true)
        if (Exit.isFailure(response)) {
          expect(Cause.squash(response.cause)).toMatchObject({
            code:"OXP_HTTP_MUTATION_COMMITTED_RESPONSE_REVOKED",
            committed:true,
            retryPermitted:false,
          })
        }
        const source = yield* domain.database.db.get<{
          title:string|null;state:string
        }>(sql`SELECT title,(SELECT state FROM oxp_ledger_generation WHERE id=1) AS state
               FROM oxp_parent_activity WHERE id=${ack.activityID}`)
        expect(source).toMatchObject({
          title:"P63-DURABLE-NO-RETRY",state:"retired",
        })
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }), 60_000)
})
