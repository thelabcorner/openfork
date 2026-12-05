import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit } from "effect"
import { sql } from "drizzle-orm"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerChangeSequence } from "@opencode-ai/core/oxp-activity/ledger-change-sequence"
import { OxpLedgerChangeSequenceDDL } from "@opencode-ai/core/oxp-activity/ledger-change-sequence-ddl"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerOriginalEventFeed } from "../../src/server/routes/instance/httpapi/handlers/ledger-original-event-feed"
import { OxpLedgerHttpAuthorized } from "../../src/server/routes/instance/httpapi/handlers/ledger-http-authorized"

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), "openfork-p64-private-original-invalidation-"))
  const main = join(folder, "native-session.db")
  const native = new Sqlite(main, { create: true })
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE session (id TEXT PRIMARY KEY)")
  native.exec("CREATE TABLE oxp_invocation(id TEXT PRIMARY KEY, activity_id TEXT NOT NULL)")
  native.query("INSERT INTO oxp_invocation(id,activity_id) VALUES('native-deception','native-conversation')").run()
  native.close()
  const canonicalMainFilename = await realpath(main)
  const expected = { canonicalMainFilename, manifestDigest: "a7".repeat(32), generation: 64 }
  const ledger = OxpLedger.filename(canonicalMainFilename)
  const target = new Sqlite(ledger, { create: true })
  target.exec("PRAGMA journal_mode=WAL")
  for (const statement of OxpLedgerSchema.reviewedSnapshot().statements) target.exec(statement.sql)
  for (const statement of OxpLedgerDispatch.REVIEWED_DDL) target.exec(statement.sql)
  target.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  target.exec(OxpLedgerGeneration.MIGRATION_DDL)
  target.query(
    "INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,64,?,?,'active',1000,2000)",
  ).run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename), expected.manifestDigest)
  target.close()
  return { folder, main, ledger, expected, cleanup: () => rm(folder, { recursive:true, force:true, maxRetries:8, retryDelay:75 }) }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function withFixture(work:(f:Fixture)=>Promise<void>) {
  const f=await fixture()
  try { await work(f) } finally { await f.cleanup() }
}
function original(digest:string, secret:string) {
  return OxpLedgerCall.prepare({
    turnKind:"attributed",
    beginning:{
      invocationID:OxpActivitySchema.nextInvocationID(),
      startedAt:Date.now(),
      correlation:{scheme:"mcp-session-id",digest,scope:"unknown"},
      hostRunID:"p64-original-private-event-feed",
      plane:"augmentation",
      tool:"read", action:"read",
      rootID:"approved-private-test",
    },
    historyRequest:{label:secret,credential:"ORIGINAL-EVENTV2-CREDENTIAL-NEVER-LEAVE-PRIVATE"},
    executableArgs:{path:secret,secret:"PRIVATE-EXECUTABLE-ARGS-MUST-NOT-LEAVE"},
  })
}
const allow = ():OxpLedgerHttpAuthorized.PrincipalAuthorization => ({
  preflight: () => Effect.void,
  snapshotRevalidate: () => {},
  revalidate: () => Effect.void,
})

describe("P6.4 SOURCE-ONLY original private EventV2 global-notification replay, not mounted",()=>{
  test("locked native Session WAL: original admitted/progress/settled and activity invalidations reach bounded private live ring with IDs ONLY",async ()=>
    withFixture(async f=>{
      const native = new Sqlite(f.main,{create:false})
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
          const domain=yield* OxpLedgerDomain.Service
          const feed=yield* OxpLedgerOriginalEventFeed.open(domain)
          const auth=allow()
          const initial=yield* feed.replay(auth)
          expect(initial).toMatchObject({kind:"snapshot_required",reason:"fresh_connection"})
          const a=yield* OxpLedgerCall.admit(domain,original("permitted-private-parent","SECRET_ORIGINAL_INVOCATION_ARGS"))
          const b=yield* OxpLedgerCall.admit(domain,original("other-private-parent","SECRET_FOREIGN_INVOCATION_ARGS"))
          yield* domain.events.publish(Contract.HistoryEvent.InvocationProgress,{
            activityID:a.activityID,invocationID:a.invocationID,outputChars:7,progressAt:Date.now(),
          })
          expect((yield* OxpLedgerCall.executeOnce(domain,a,
            ()=>Effect.succeed(true),()=>Effect.succeed("acknowledged"),
          )).state).toBe("executed")
          expect(yield* OxpLedgerCall.settle(domain,a,{
            status:"success",completedAt:Date.now(),
            outcome:{payload:"PRIVATE_RESULT_BODY_MUST_NOT_LEAVE"},
          })).toBe(true)
          yield* domain.events.publish(Contract.Event.Updated,{activityID:a.activityID})
          const page=yield* feed.replay(auth,initial.cursor)
          // P6.5: original PRIVATE admission + invocation row writes change
          // canonical structural revision. A transient listener cannot prove
          // every projection mutation was delivered. Require the source's
          // authenticated snapshot rather than a false "all events seen".
          expect(page).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
          const hydrated=yield* feed.replay(auth,page.cursor)
          expect(hydrated).toMatchObject({kind:"ok",frames:[]})
          // Live scalar notifications with no new SQL modification can still
          // travel efficiently after hydration; they never carry raw data.
          yield* domain.events.publish(Contract.Event.Updated,{activityID:a.activityID})
          const live=yield* feed.replay(auth,hydrated.cursor)
          expect(live.kind).toBe("ok")
          if(live.kind!=="ok") return
          expect(live.frames.map(x=>x.notice.kind)).toEqual(["activity_updated"])
          expect(live.frames.every(x=>x.notice.activityID===a.activityID)).toBe(true)
          const ordered=live.frames.map(x=>Number(x.cursor.split(":").at(-1)))
          expect(ordered).toEqual([...ordered].sort((x,y)=>x-y))
          expect(new Set(live.frames.map(x=>x.cursor)).size).toBe(live.frames.length)
          const rendered=JSON.stringify([page,live])
          for(const secret of [
            "SECRET_ORIGINAL_INVOCATION_ARGS","SECRET_FOREIGN_INVOCATION_ARGS",
            "ORIGINAL-EVENTV2-CREDENTIAL-NEVER-LEAVE-PRIVATE",
            "PRIVATE-EXECUTABLE-ARGS-MUST-NOT-LEAVE",
            "PRIVATE_RESULT_BODY_MUST_NOT_LEAVE",
            "permitted-private-parent","other-private-parent",
          ])expect(rendered).not.toContain(secret)
          expect(native.inTransaction).toBe(true)
          expect(native.query<{n:number},[]>("SELECT count(*) AS n FROM oxp_invocation").get()?.n).toBe(1)
          expect((yield* domain.database.readDb.get<{n:number}>(
            sql`SELECT count(*) AS n FROM oxp_invocation`,
          ))?.n).toBe(2)
          const noFurther=yield* feed.replay(auth,live.cursor)
          expect(noFurther).toMatchObject({kind:"ok",frames:[]})
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)),Effect.timeout("40 seconds"))))
      }finally { native.exec("ROLLBACK");native.close() }
    }),60000)

  test("unknown, malformed, previous-epoch and overflowed SSE cursors force snapshot reconciliation; no false complete replay",async ()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        const feed=yield* OxpLedgerOriginalEventFeed.open(domain)
        const auth=allow()
        const first=yield* feed.replay(auth)
        const invalid=yield* feed.replay(auth,"other-epoch:1")
        expect(invalid).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        const malformed=yield* feed.replay(auth,first.cursor+"garbage")
        expect(malformed.kind).toBe("snapshot_required")
        const future=yield* feed.replay(auth,first.cursor.split(":")[0]+":9000000")
        expect(future.kind).toBe("snapshot_required")
        const created=yield* OxpLedgerCall.admit(domain,original("ring-capacity-parent","secret"))
        for(let n=0;n<OxpLedgerOriginalEventFeed.REPLAY_CAPACITY+24;n++) {
          yield* domain.events.publish(Contract.Event.Updated,{activityID:created.activityID})
        }
        const overflow=yield* feed.replay(auth,first.cursor)
        expect(overflow).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        const fresh=yield* feed.replay(auth)
        const next=yield* feed.replay(auth,fresh.cursor)
        expect(next).toMatchObject({kind:"ok",frames:[]})
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)),Effect.timeout("50 seconds"))))
    }),65000)

  test("global actor grant is required; in-snapshot Promise is refused; permission revoked during egress cannot reveal a private original notice",async ()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        const feed=yield* OxpLedgerOriginalEventFeed.open(domain)
        let globalGrant=false
        let revokeAtSnapshot=false
        let revokeAtFinal=false
        let localChecks=0
        let revokeAtEgress=false
        let ingress=0,egress=0
        const actor:OxpLedgerHttpAuthorized.PrincipalAuthorization={
          preflight:(op,activityID)=>Effect.sync(()=>{
            ingress++
            if(op!=="eventStream"||activityID||!globalGrant)throw new Error("OXP global history grant required")
          }),
          snapshotRevalidate:()=>{
            localChecks++
            if(revokeAtSnapshot || (revokeAtFinal && localChecks===2))
              throw new Error("Private original SSE grant revoked before actual egress")
          },
          revalidate:()=>Effect.sync(()=>{
            egress++
            if(revokeAtEgress)throw new Error("Private original SSE grant revoked at egress")
          }),
        }
        expect((yield* Effect.exit(feed.replay(actor)))._tag).toBe("Failure")
        globalGrant=true
        const baseline=yield* feed.replay(actor)
        yield* OxpLedgerCall.admit(domain,original("private-auth-parent","SECURE_PAYLOAD"))
        revokeAtSnapshot=true
        expect((yield* Effect.exit(feed.replay(actor,baseline.cursor)))._tag).toBe("Failure")
        revokeAtSnapshot=false
        revokeAtEgress=true
        expect((yield* Effect.exit(feed.replay(actor,baseline.cursor)))._tag).toBe("Failure")
        revokeAtEgress=false
        // An actor can lose the fast local grant during the final private
        // SQL consistency probe AFTER asynchronous egress revalidation.
        revokeAtFinal=true
        localChecks=0
        expect((yield* Effect.exit(feed.replay(actor,baseline.cursor)))._tag).toBe("Failure")
        expect(localChecks).toBe(2)
        revokeAtFinal=false
        const changed=yield* feed.replay(actor,baseline.cursor)
        expect(changed.kind).toBe("snapshot_required")
        const ok=yield* feed.replay(actor,changed.cursor)
        expect(ok).toMatchObject({kind:"ok",frames:[]})
        expect(ingress).toBeGreaterThanOrEqual(5)
        expect(egress).toBeGreaterThanOrEqual(3)
        const asyncActor:OxpLedgerHttpAuthorized.PrincipalAuthorization={
          preflight:()=>Effect.void,
          snapshotRevalidate:(()=>Effect.void) as any,
          revalidate:()=>Effect.void,
        }
        expect((yield* Effect.exit(feed.replay(asyncActor,baseline.cursor)))._tag).toBe("Failure")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }),45000)

  test("SQL generation retirement and scope exit deny replay even with a valid cursor and a previously authorized actor",async()=>{
    let oldFeed:Effect.Success<ReturnType<typeof OxpLedgerOriginalEventFeed.open>>|undefined
    let oldCursor:string|undefined
    await withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        const feed=yield* OxpLedgerOriginalEventFeed.open(domain)
        oldFeed=feed
        oldCursor=(yield* feed.replay(allow())).cursor
        yield* OxpLedgerCall.admit(domain,original("retiring-ledger","SECRET_UNSEEN"))
        yield* domain.database.db.run(sql`UPDATE oxp_ledger_generation
          SET state='retired',retired_at=3333 WHERE id=1`)
        expect((yield* Effect.exit(feed.replay(allow(),oldCursor)))._tag).toBe("Failure")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      expect(oldFeed?.closed).toBe(true)
      expect((await Effect.runPromiseExit(oldFeed!.replay(allow(),oldCursor)))._tag).toBe("Failure")
    })
  },45000)
})


describe("P6.4 original EventV2 durable-commit-versus-pubsub gap recognition", () => {
  test("a private original EventV2 row COMMITTED without any post-commit listener wakes the feed: force fresh activity hydration instead of an incorrect empty replay", async () =>
    withFixture(async (f) => {
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const domain = yield* OxpLedgerDomain.Service
        const feed = yield* OxpLedgerOriginalEventFeed.open(domain)
        const principal = allow()
        const first = yield* feed.replay(principal)
        const admitted = yield* OxpLedgerCall.admit(domain, original("durable-but-missed","NO_SECRET_IN_REPLAY"))
        const delivered = yield* feed.replay(principal, first.cursor)
        expect(delivered).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        const stable=yield* feed.replay(principal,delivered.cursor)
        expect(stable).toMatchObject({kind:"ok",frames:[]})
        // Deliberately inject a committed original EventV2 row into the
        // *private* writer (never native Session), bypassing the normal
        // EventV2 post-COMMIT notification. This is an adversarial fixture:
        // it mimics lost PubSub delivery after an already-ACKed durable row.
        yield* domain.database.db.run(sql`
          INSERT INTO event (id,aggregate_id,seq,type,data)
          SELECT 'p64-committed-but-unnotified',aggregate_id,seq+1,type,data
            FROM event WHERE aggregate_id=${admitted.activityID}
            ORDER BY seq DESC LIMIT 1
        `)
        yield* domain.database.db.run(sql`
          UPDATE event_sequence SET seq=seq+1 WHERE aggregate_id=${admitted.activityID}
        `)
        const missing = yield* feed.replay(principal, stable.cursor)
        expect(missing).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        expect(missing.cursor).not.toBe(stable.cursor)
        // Reconnecting from the new epoch AFTER an authoritative private
        // activity snapshot does not emit an invented missing event.
        const repaired = yield* feed.replay(principal, missing.cursor)
        expect(repaired).toMatchObject({kind:"ok",frames:[]})
        yield* domain.events.publish(Contract.Event.Updated,{activityID:admitted.activityID})
        const resuming = yield* feed.replay(principal,repaired.cursor)
        expect(resuming.kind).toBe("ok")
        if(resuming.kind==="ok")expect(resuming.frames.map(f=>f.notice.kind)).toEqual(["activity_updated"])
        expect(JSON.stringify([missing,repaired,resuming])).not.toContain("NO_SECRET_IN_REPLAY")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }),45_000)

  test("history deletion that bypasses the regular removed-notification path also rotates the private replay epoch; no stale original event phases replay as complete",async()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        const feed=yield* OxpLedgerOriginalEventFeed.open(domain)
        const auth=allow()
        const first=yield* feed.replay(auth)
        const ack=yield* OxpLedgerCall.admit(domain,original("deleted-no-postcommit","BODY_MUST_NOT_ESCAPE"))
        const observed=yield* feed.replay(auth,first.cursor)
        expect(observed).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        const hydrated=yield* feed.replay(auth,observed.cursor)
        expect(hydrated).toMatchObject({kind:"ok",frames:[]})
        // An external transaction (e.g. signed P5 migration/cleanup) must
        // NOT leave a stale original live notification cursor replayable.
        yield* domain.database.db.run(sql`DELETE FROM event WHERE aggregate_id=${ack.activityID}`)
        const gap=yield* feed.replay(auth,hydrated.cursor)
        expect(gap).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        expect(gap.cursor).not.toBe(hydrated.cursor)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }),45_000)
})


describe("P6.5 transactionally monotonic private original history source watermarks (source-only)", () => {
  test("future canonical original OXP tables without a reviewed monotonic SQL trigger are explicitly rejected before migration", () => {
    const known=OxpLedgerSchema.reviewedSnapshot().tables
    expect(()=>OxpLedgerChangeSequenceDDL.assertCoverage(known)).not.toThrow()
    expect(()=>OxpLedgerChangeSequenceDDL.assertCoverage([...known,"oxp_future_credential_source"]))
      .toThrow("lacks SQL triggers")
  })

  test("native Session WAL held: one real original private EventV2 admission and Activity projection commit advance independent durable change versions; rollback does not",async()=>
    withFixture(async f=>{
      const native = new Sqlite(f.main,{create:false})
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try {
        await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
          const domain = yield* OxpLedgerDomain.Service
          const empty = yield* OxpLedgerChangeSequence.read(domain)
          expect(empty).toEqual({eventRevision:0,projectionRevision:0})
          const schema = yield* OxpLedgerSchema.requireCanonicalSchema(domain.database.readDb)
          expect(schema.objects).toBeGreaterThan(55)
          const feed = yield* OxpLedgerOriginalEventFeed.open(domain)
          const first = yield* feed.replay(allow())
          const ack = yield* OxpLedgerCall.admit(domain,original("p65-real","RAW_PRIVATE_ARGS"))
          const committed = yield* OxpLedgerChangeSequence.read(domain)
          expect(committed.eventRevision).toBe(1)
          expect(committed.projectionRevision).toBeGreaterThan(0)
          expect((yield* feed.replay(allow(),first.cursor))).toMatchObject({
            kind:"snapshot_required",reason:"replay_gap",
          })
          const raw = new Sqlite(f.ledger,{create:false})
          try {
            raw.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
            raw.query("UPDATE oxp_parent_activity SET title='TEMP_ONLY_ROLLED_BACK' WHERE id=?")
              .run(ack.activityID)
            raw.exec("ROLLBACK")
          }finally { raw.close() }
          expect(yield* OxpLedgerChangeSequence.read(domain)).toEqual(committed)
          const persisted=yield* domain.database.readDb.get<{title:string|null}>(
            sql`SELECT title FROM oxp_parent_activity WHERE id=${ack.activityID}`,
          )
          expect(persisted?.title).not.toBe("TEMP_ONLY_ROLLED_BACK")
          expect(native.inTransaction).toBe(true)
          expect(native.query<{n:number},[]>("SELECT count(*) AS n FROM oxp_invocation").get()?.n).toBe(1)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      }finally {native.exec("ROLLBACK");native.close()}
    }),60000)

  test("count-neutral original EventV2 INSERT+DELETE and an isolated PATCH both force new-epoch snapshot repair, even with no PubSub callback",async()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        const feed=yield* OxpLedgerOriginalEventFeed.open(domain)
        const auth=allow()
        const start=yield* feed.replay(auth)
        const ack=yield* OxpLedgerCall.admit(domain,original("p65-count-neutral","PRIVATE_NEVER_LEAK"))
        const admission=yield* feed.replay(auth,start.cursor)
        expect(admission.kind).toBe("snapshot_required")
        const stable=yield* feed.replay(auth,admission.cursor)
        expect(stable).toMatchObject({kind:"ok",frames:[]})
        const old=yield* domain.database.readDb.get<{id:string;seq:number}>(
          sql`SELECT id,seq FROM event WHERE aggregate_id=${ack.activityID} LIMIT 1`,
        )
        expect(old).toBeDefined()
        const countBefore=yield* domain.database.readDb.get<{n:number}>(
          sql`SELECT COUNT(*) AS n FROM event`,
        )
        const versionBefore=yield* OxpLedgerChangeSequence.read(domain)
        // Same transaction: original event count remains UNCHANGED, and
        // original EventV2 post-COMMIT listeners never fire. A COUNT(*)-
        // based P6.4 gap detector would falsely report "ok" here.
        yield* domain.database.db.transaction(tx=>Effect.gen(function*(){
          yield* tx.run(sql`
            INSERT INTO event (id,aggregate_id,seq,type,data)
            SELECT 'p65-replacement-event',aggregate_id,seq+1,type,data
            FROM event WHERE id=${old!.id}`)
          yield* tx.run(sql`DELETE FROM event WHERE id=${old!.id}`)
          yield* tx.run(sql`UPDATE event_sequence SET seq=${old!.seq+1}
            WHERE aggregate_id=${ack.activityID}`)
        }),{behavior:"immediate"})
        const countAfter=yield* domain.database.readDb.get<{n:number}>(
          sql`SELECT COUNT(*) AS n FROM event`,
        )
        const versionAfter=yield* OxpLedgerChangeSequence.read(domain)
        expect(countAfter).toEqual(countBefore)
        expect(versionAfter.eventRevision).toBe(versionBefore.eventRevision+2)
        expect(versionAfter.projectionRevision).toBe(versionBefore.projectionRevision)
        const repaired=yield* feed.replay(auth,stable.cursor)
        expect(repaired).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        expect(repaired.cursor).not.toBe(stable.cursor)
        expect(yield* feed.replay(auth,repaired.cursor)).toMatchObject({kind:"ok",frames:[]})
        // Canonical parent-only mutation (rename/archive) creates NO durable
        // EventV2 phase, so it too must advance the structural SQL watermark.
        const mutationBefore=yield* OxpLedgerChangeSequence.read(domain)
        yield* domain.database.db.run(sql`
          UPDATE oxp_parent_activity SET title='P65_PRIVATE_RENAME'
          WHERE id=${ack.activityID}`)
        const mutationAfter=yield* OxpLedgerChangeSequence.read(domain)
        expect(mutationAfter.eventRevision).toBe(mutationBefore.eventRevision)
        expect(mutationAfter.projectionRevision).toBeGreaterThan(mutationBefore.projectionRevision)
        const patch=yield* feed.replay(auth,repaired.cursor)
        expect(patch).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        expect(JSON.stringify([repaired,patch])).not.toContain("PRIVATE_NEVER_LEAK")
        expect(JSON.stringify([repaired,patch])).not.toContain("P65_PRIVATE_RENAME")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }),60000)

  test("direct attempt to delete/reset/replace private change-sequence authority fails on SQLite trigger; no old cursor is revived",async()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        yield* OxpLedgerCall.admit(domain,original("p65-no-reset","sealed-secret"))
        const before=yield* OxpLedgerChangeSequence.read(domain)
        expect(before.eventRevision).toBe(1)
        expect(before.projectionRevision).toBeGreaterThan(0)
        const raw=new Sqlite(f.ledger,{create:false})
        try {
          expect(()=>raw.exec("DELETE FROM oxp_ledger_change_sequence WHERE id=1"))
            .toThrow()
          expect(()=>raw.exec("UPDATE oxp_ledger_change_sequence SET event_revision=0 WHERE id=1"))
            .toThrow()
          expect(()=>raw.exec("UPDATE oxp_ledger_change_sequence SET projection_revision=0 WHERE id=1"))
            .toThrow()
          expect(()=>raw.exec("INSERT OR REPLACE INTO oxp_ledger_change_sequence(id,event_revision,projection_revision) VALUES(1,0,0)"))
            .toThrow()
        }finally {raw.close()}
        expect(yield* OxpLedgerChangeSequence.read(domain)).toEqual(before)
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }),45000)

  test("another source generation/retired owner never supplies native Session fallbacks for original revision",async()=>
    withFixture(async f=>{
      let expired:OxpLedgerDomain.Interface|undefined
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        expired=domain
        expect((yield* OxpLedgerChangeSequence.read(domain)).eventRevision).toBe(0)
        yield* domain.database.db.run(sql`UPDATE oxp_ledger_generation
          SET state='retired',retired_at=9000 WHERE id=1`)
        expect((yield* Effect.exit(OxpLedgerChangeSequence.read(domain)))._tag).toBe("Failure")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      expect(expired).toBeDefined()
      expect((await Effect.runPromiseExit(OxpLedgerChangeSequence.read(expired!)))._tag).toBe("Failure")
    }),45000)
})
