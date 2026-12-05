import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import { sql } from "drizzle-orm"
import { OxpActivity as OxpHistoryContract } from "@opencode-ai/schema/oxp-activity"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerOriginalEventHeaders } from "../../src/server/routes/instance/httpapi/handlers/ledger-original-event-headers"
import { OxpLedgerHttpInspection } from "../../src/server/routes/instance/httpapi/handlers/ledger-http-inspection"

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), "openfork-p6-original-event-headers-"))
  const main = join(folder, "native.db")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE session (id TEXT PRIMARY KEY)")
  native.close()
  const canonicalMainFilename = await realpath(main)
  const expected = { canonicalMainFilename, manifestDigest: "c8".repeat(32), generation: 28 }
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const db = new Sqlite(ledger, { create: true })
  db.exec("PRAGMA journal_mode=WAL")
  for (const item of OxpLedgerSchema.reviewedSnapshot().statements) db.exec(item.sql)
  for (const item of OxpLedgerDispatch.REVIEWED_DDL) db.exec(item.sql)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  db.query("INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,28,?,?,'active',1000,2000)")
    .run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  db.close()
  return {
    folder, main, ledger, expected,
    cleanup: () => rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 90 }),
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function withFixture(fn: (f: Fixture) => Promise<void>) {
  const f = await fixture()
  try { await fn(f) } finally { await f.cleanup() }
}
function input(digest: string, label: string) {
  return OxpLedgerCall.prepare({
    turnKind: "attributed",
    beginning: {
      invocationID: OxpActivitySchema.nextInvocationID(),
      startedAt: Date.now(),
      correlation: { scheme: "mcp-session-id", digest, scope: "unknown" },
      hostRunID: "p6-private-original-event-consumer",
      plane: "augmentation",
      tool: "read",
      rootID: "approved-test-root",
    },
    historyRequest: { label, privateArgument: "ORIGINAL-PAYLOAD-BODY-MUST-NOT-ESCAPE" },
    executableArgs: { label, secretArg: "RAW-EXECUTION-ARGUMENT-MUST-NOT-ESCAPE" },
  })
}

describe("P6 SOURCE-ONLY private original EventV2 event-header consumer, not mounted to HTTP/ACP/Desktop", () => {
  test("locked native WAL: bounded private EventV2 admitted/progress/settled headers paginate without decoding original request/outcome", async () =>
    withFixture(async (f) => {
      const native = new Sqlite(f.main, { create: false })
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const domain = yield* OxpLedgerDomain.Service
          const first = yield* OxpLedgerCall.admit(domain, input("conversation-one", "first"))
          const other = yield* OxpLedgerCall.admit(domain, input("conversation-two", "foreign"))
          yield* domain.events.publish(OxpHistoryContract.HistoryEvent.InvocationProgress, {
            activityID: first.activityID, invocationID: first.invocationID,
            outputChars: 8, progressAt: Date.now(),
          })
          const once = yield* OxpLedgerCall.executeOnce(domain, first,
            () => Effect.succeed(true), () => Effect.succeed("done"))
          expect(once.state).toBe("executed")
          expect(yield* OxpLedgerCall.settle(domain, first, {
            status: "success", completedAt: Date.now(),
            outcome: { result: "PRIVATE-OUTCOME-MUST-NOT-ESCAPE" },
          })).toBe(true)
          let checks = 0
          const authorized = () => Effect.sync(() => { checks++ })
          const a = yield* OxpLedgerOriginalEventHeaders.page(domain, first.activityID, { limit: 1 }, authorized)
          expect(a.events.map(x => x.kind)).toEqual(["admitted"])
          expect(a.more).toBe(true)
          expect(a.nextAfter).toBe(a.events[0]!.seq)
          const b = yield* OxpLedgerOriginalEventHeaders.page(domain, first.activityID,
            { after: a.nextAfter, limit: 1 }, authorized)
          expect(b.events.map(x => x.kind)).toEqual(["progress"])
          const c = yield* OxpLedgerOriginalEventHeaders.page(domain, first.activityID,
            { after: b.nextAfter, limit: 1 }, authorized)
          expect(c.events.map(x => x.kind)).toEqual(["settled"])
          expect(c.more).toBe(false)
          expect(checks).toBe(6)
          expect(a.proof).toBe("private-event-v2-headers-only")
          expect([a,b,c].flatMap(x=>x.events).map(x=>x.seq)).toEqual(
            [a.events[0]!.seq, b.events[0]!.seq, c.events[0]!.seq].sort((x,y)=>x-y),
          )
          const combined = JSON.stringify([a,b,c])
          for (const secret of [
            "ORIGINAL-PAYLOAD-BODY-MUST-NOT-ESCAPE",
            "PRIVATE-OUTCOME-MUST-NOT-ESCAPE",
            "RAW-EXECUTION-ARGUMENT-MUST-NOT-ESCAPE",
            "conversation-one", "conversation-two",
          ]) expect(combined).not.toContain(secret)
          const unauthorizedOther = yield* OxpLedgerOriginalEventHeaders.page(domain, other.activityID,
            {}, authorized)
          expect(unauthorizedOther.events.map(x=>x.kind)).toEqual(["admitted"])
          const original = yield* OxpLedgerHttpInspection.detail(domain, first.invocationID)
          expect(original?.request).toMatchObject({ label: "first" })
          expect(original?.outcome).toMatchObject({ result: "PRIVATE-OUTCOME-MUST-NOT-ESCAPE" })
          expect(native.inTransaction).toBe(true)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
      } finally { native.exec("ROLLBACK"); native.close() }
    }), 45_000)

  test("revoked visibility, malformed cursor, retired generation, expired owner and unexpected event type all fail closed", async () =>
    withFixture(async (f) => {
      let expired: OxpLedgerDomain.Interface | undefined
      let activityID: OxpActivitySchema.ActivityID | undefined
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        expired = domain
        const ack = yield* OxpLedgerCall.admit(domain, input("revocation-test", "private"))
        activityID = ack.activityID
        let attempts = 0
        const revokeAfterRead = () => Effect.suspend(() => {
          attempts++
          return attempts === 2
            ? Effect.fail(new Error("caller activity visibility was revoked"))
            : Effect.void
        })
        const revoked = yield* Effect.exit(OxpLedgerOriginalEventHeaders.page(
          domain, ack.activityID, { limit: 10 }, revokeAfterRead))
        expect(revoked._tag).toBe("Failure")
        expect(attempts).toBe(2)
        for (const cursor of [{ after: -2 }, { after: 1.3 }, { limit: 0 }, { limit: 101 }]) {
          expect((yield* Effect.exit(OxpLedgerOriginalEventHeaders.page(
            domain, ack.activityID, cursor, () => Effect.void)))._tag).toBe("Failure")
        }
        yield* domain.database.db.run(sql`UPDATE event SET type = 'unexpected.foreign-event' WHERE aggregate_id = ${ack.activityID}`)
        const foreign = yield* Effect.exit(OxpLedgerOriginalEventHeaders.page(
          domain, ack.activityID, {}, () => Effect.void))
        expect(foreign._tag).toBe("Failure")
        // Retiring a generation is fixture-only, never a production cutover.
        yield* domain.database.db.run(sql`UPDATE oxp_ledger_generation SET state = 'retired', retired_at = 3000 WHERE id=1`)
        const retired = yield* Effect.exit(OxpLedgerOriginalEventHeaders.page(
          domain, ack.activityID, {}, () => Effect.void))
        expect(retired._tag).toBe("Failure")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)), Effect.timeout("30 seconds"))))
      expect(expired).toBeDefined()
      expect(activityID).toBeDefined()
      expect((await Effect.runPromiseExit(OxpLedgerOriginalEventHeaders.page(
        expired!, activityID!, {}, () => Effect.void)))._tag).toBe("Failure")
    }), 45_000)
})
