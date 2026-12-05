import { describe, expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerCall } from "@opencode-ai/core/oxp-activity/ledger-call"
import { OxpLedgerDispatch } from "@opencode-ai/core/oxp-activity/ledger-dispatch"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerSchema } from "@opencode-ai/core/oxp-activity/ledger-schema"
import { OxpLedgerChangeSequence } from "@opencode-ai/core/oxp-activity/ledger-change-sequence"
import { OxpLedgerChangeJournal } from "@opencode-ai/core/oxp-activity/ledger-change-journal"
import { OxpLedgerChangeJournalDDL } from "@opencode-ai/core/oxp-activity/ledger-change-journal-ddl"
import { OxpLedgerHttpAuthorized } from "../../src/server/routes/instance/httpapi/handlers/ledger-http-authorized"

async function fixture() {
  const folder=await mkdtemp(join(tmpdir(),"oxp-p66-original-private-journal-"))
  const main=join(folder,"native.db")
  const native=new Sqlite(main,{create:true})
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE session(id TEXT PRIMARY KEY); CREATE TABLE oxp_invocation(id TEXT PRIMARY KEY,activity_id TEXT)")
  native.exec("INSERT INTO oxp_invocation(id,activity_id) VALUES('native-sentinel','native-SENSITIVE-session')")
  native.close()
  const canonicalMainFilename=await realpath(main)
  const ledger=OxpLedger.filename(canonicalMainFilename)
  const expected={canonicalMainFilename,manifestDigest:"6a".repeat(32),generation:66}
  const db=new Sqlite(ledger,{create:true})
  db.exec("PRAGMA journal_mode=WAL")
  for(const item of OxpLedgerSchema.reviewedSnapshot().statements)db.exec(item.sql)
  for(const item of OxpLedgerDispatch.REVIEWED_DDL)db.exec(item.sql)
  db.exec(OxpLedgerGeneration.MIGRATION_DDL)
  db.exec("INSERT INTO event_payload_contract(id,enabled,contract_version) VALUES(1,0,3)")
  db.query("INSERT INTO oxp_ledger_generation(id,format_version,generation,source_path_digest,manifest_digest,state,created_at,activated_at) VALUES(1,1,66,?,?,'active',1000,2000)")
    .run(OxpLedgerGeneration.sourceDigest(canonicalMainFilename),expected.manifestDigest)
  db.close()
  return {folder,main,ledger,expected,cleanup:()=>rm(folder,{recursive:true,force:true,maxRetries:8,retryDelay:90})}
}
type Fixture=Awaited<ReturnType<typeof fixture>>
async function withFixture(run:(f:Fixture)=>Promise<void>){
  const f=await fixture()
  try{await run(f)}finally{await f.cleanup()}
}
function original(secret:string) {
  return OxpLedgerCall.prepare({
    turnKind:"attributed",
    beginning:{
      invocationID:OxpActivitySchema.nextInvocationID(),
      startedAt:Date.now(),
      correlation:{scheme:"mcp-session-id",digest:"SECRET_PARENT_CORRELATION",scope:"unknown"},
      hostRunID:"source-original-p66",
      plane:"augmentation",tool:"read",action:"read",rootID:"PRIVATE_ROOT_NOT_IN_JOURNAL",
    },
    historyRequest:{path:secret,token:"AUTH_TOKEN_NEVER_IN_JOURNAL"},
    executableArgs:{path:secret,content:"EXECUTABLE_PRIVATE_BYTES_NOT_IN_JOURNAL"},
  })
}
const allow=():OxpLedgerHttpAuthorized.PrincipalAuthorization=>({
  preflight:()=>Effect.void,
  snapshotRevalidate:()=>{},
  revalidate:()=>Effect.void,
})

describe("P6.6 original-private durable ID-free SQLite journal (SOURCE-ONLY; not mounted)",()=>{
  test("native Session WAL locked: real original OXP admission and settlement produce ordered, paginated, restart-stable, ID-free durable changes",async()=>
    withFixture(async f=>{
      const native=new Sqlite(f.main,{create:false})
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try{
        let nextCursor=""
        let endCursor=""
        await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
          const domain=yield* OxpLedgerDomain.Service
          const http=OxpLedgerHttpAuthorized.bind(domain,allow())
          const initial=yield* http.journal()
          expect(initial).toMatchObject({kind:"snapshot_required",reason:"fresh_connection",watermark:0})
          const ready=yield* http.journal({cursor:initial.cursor})
          expect(ready).toMatchObject({kind:"ok",entries:[],hasMore:false})
          const admitted=yield* OxpLedgerCall.admit(domain,original("ACTUAL_PRIVATE_TOOL_REQUEST"))
          expect((yield* OxpLedgerCall.executeOnce(domain,admitted,()=>Effect.succeed(true),()=>Effect.succeed("committed"))).state).toBe("executed")
          expect(yield* OxpLedgerCall.settle(domain,admitted,{
            status:"success",completedAt:Date.now(),
            outcome:{private:"ORIGINAL_OUTCOME_BYTES_NEVER_IN_JOURNAL"},
          })).toBe(true)
          const revision=yield* OxpLedgerChangeSequence.read(domain)
          const total=revision.eventRevision+revision.projectionRevision
          expect(total).toBeGreaterThan(3)
          const all:OxpLedgerChangeJournal.Entry[]=[]
          nextCursor=initial.cursor
          let pages=0
          for(;;){
            const page=yield* http.journal({cursor:nextCursor,limit:2})
            expect(page.kind).toBe("ok")
            if(page.kind!=="ok")break
            expect(page.entries.length).toBeLessThanOrEqual(2)
            all.push(...page.entries)
            nextCursor=page.cursor
            pages++
            if(!page.hasMore){endCursor=page.cursor;break}
            if(pages>100)throw new Error("bounded private page loop never terminated")
          }
          expect(pages).toBeGreaterThan(1)
          expect(all).toHaveLength(total)
          expect(all.map(x=>x.seq)).toEqual(Array.from({length:total},(_,i)=>i+1))
          expect(all.map(x=>x.source)).toContain("event")
          expect(all.map(x=>x.source)).toContain("projection")
          expect(all.map(x=>x.objectType)).toContain("oxp_parent_activity")
          expect(all.map(x=>x.objectType)).toContain("oxp_invocation")
          expect(all.map(x=>x.objectType)).toContain("event")
          expect(all.every(x=>x.objectType==="event"||x.objectType.startsWith("oxp_"))).toBe(true)
          const rendered=JSON.stringify({all,first:initial,last:endCursor})
          for(const forbidden of [
            admitted.activityID,admitted.invocationID,"ACTUAL_PRIVATE_TOOL_REQUEST",
            "AUTH_TOKEN_NEVER_IN_JOURNAL","EXECUTABLE_PRIVATE_BYTES_NOT_IN_JOURNAL",
            "ORIGINAL_OUTCOME_BYTES_NEVER_IN_JOURNAL","SECRET_PARENT_CORRELATION",
            "PRIVATE_ROOT_NOT_IN_JOURNAL","native-SENSITIVE-session",
          ])expect(rendered).not.toContain(forbidden)
          expect((yield* http.journal({cursor:endCursor}))).toMatchObject({kind:"ok",entries:[]})
          expect(native.inTransaction).toBe(true)
          expect(native.query<{n:number},[]>("SELECT count(*) AS n FROM oxp_invocation").get()?.n).toBe(1)
          const inspected=yield* domain.database.readDb.get<{n:number}>(
            sql`SELECT count(*) AS n FROM oxp_ledger_change_journal`,
          )
          expect(inspected?.n).toBe(total)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
        // A DIFFERENT genuine private Flock owner in the same generation
        // reuses the durable cursor without relying on the volatile ring.
        await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
          const domain=yield* OxpLedgerDomain.Service
          const resumed=yield* OxpLedgerChangeJournal.page(domain,{cursor:endCursor})
          expect(resumed).toMatchObject({kind:"ok",entries:[],hasMore:false})
          expect(resumed.cursor).toBe(endCursor)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      }finally{native.exec("ROLLBACK");native.close()}
    }),90000)

  test("count-neutral committed EventV2 INSERT+DELETE and parent PATCH remain individually ordered; a rolled back write contributes no phantom records",async()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        const http=OxpLedgerHttpAuthorized.bind(domain,allow())
        const initial=yield* http.journal()
        const ack=yield* OxpLedgerCall.admit(domain,original("PRIVATE_EVENT_BODY_FOR_REDACTION"))
        const stable=yield* http.journal({cursor:initial.cursor})
        expect(stable.kind).toBe("ok")
        if(stable.kind!=="ok")throw new Error("unexpected first private journal gap")
        const old=yield* domain.database.readDb.get<{id:string;seq:number}>(
          sql`SELECT id,seq FROM event WHERE aggregate_id=${ack.activityID} LIMIT 1`,
        )
        expect(old).toBeDefined()
        const count=yield* domain.database.readDb.get<{n:number}>(sql`SELECT count(*) AS n FROM event`)
        yield* domain.database.db.transaction(tx=>Effect.gen(function*(){
          yield* tx.run(sql`INSERT INTO event (id,aggregate_id,seq,type,data)
            SELECT 'p66-count-neutral-new',aggregate_id,seq+1,type,data FROM event WHERE id=${old!.id}`)
          yield* tx.run(sql`DELETE FROM event WHERE id=${old!.id}`)
          yield* tx.run(sql`UPDATE event_sequence SET seq=${old!.seq+1}
            WHERE aggregate_id=${ack.activityID}`)
        }),{behavior:"immediate"})
        expect((yield* domain.database.readDb.get<{n:number}>(sql`SELECT count(*) AS n FROM event`))).toEqual(count)
        const pair=yield* http.journal({cursor:stable.cursor})
        expect(pair.kind).toBe("ok")
        if(pair.kind!=="ok")return
        expect(pair.entries.map(e=>[e.source,e.operation,e.objectType])).toEqual([
          ["event","insert","event"],["event","delete","event"],
        ])
        const parent=yield* http.patch(ack.activityID,{title:"SECRET_PARENT_TITLE_MUST_NOT_ESCAPE"})
        expect(parent).toBe(true)
        const patch=yield* http.journal({cursor:pair.cursor})
        expect(patch.kind).toBe("ok")
        if(patch.kind!=="ok")return
        expect(patch.entries.some(e=>e.operation==="update"&&e.objectType==="oxp_parent_activity")).toBe(true)
        expect(JSON.stringify([pair,patch])).not.toContain("SECRET_PARENT_TITLE_MUST_NOT_ESCAPE")
        const raw=new Sqlite(f.ledger,{create:false})
        try{
          raw.exec("BEGIN IMMEDIATE")
          raw.query("UPDATE oxp_parent_activity SET title='MUST_ROLL_BACK' WHERE id=?").run(ack.activityID)
          raw.exec("ROLLBACK")
        }finally{raw.close()}
        expect(yield* http.journal({cursor:patch.cursor})).toMatchObject({kind:"ok",entries:[]})
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }),60000)

  test("canonical history erasure leaves no original parent ID, event ID, tool request or secret in ANY retained journal row",async()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        const http=OxpLedgerHttpAuthorized.bind(domain,allow())
        const first=yield* http.journal()
        const ack=yield* OxpLedgerCall.admit(domain,original("ERASURE_PAYLOAD_SECRET"))
        expect(yield* http.delete(ack.activityID)).toBe(true)
        const all=yield* http.journal({cursor:first.cursor,limit:128})
        expect(all.kind).toBe("ok")
        if(all.kind!=="ok")return
        expect(all.entries.length).toBeGreaterThan(2)
        expect(all.entries.some(row=>row.operation==="delete")).toBe(true)
        const raw=new Sqlite(f.ledger,{create:false,readonly:true})
        try{
          const columns=raw.query<{name:string},[]>("PRAGMA table_info(oxp_ledger_change_journal)").all()
          expect(columns.map(c=>c.name)).toEqual(["seq","source","operation","object_type"])
          const journal=JSON.stringify(raw.query<Record<string,string|number>,[]>("SELECT * FROM oxp_ledger_change_journal").all())
          for(const sensitive of [
            ack.activityID,ack.invocationID,"ERASURE_PAYLOAD_SECRET",
            "AUTH_TOKEN_NEVER_IN_JOURNAL","SECRET_PARENT_CORRELATION",
            "PRIVATE_ROOT_NOT_IN_JOURNAL","EXECUTABLE_PRIVATE_BYTES_NOT_IN_JOURNAL",
          ])expect(journal).not.toContain(sensitive)
        }finally{raw.close()}
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }),60000)

  test("physically bounded replay with 2,050 private changes: old cursor gaps, tail cursor is complete, wrong generation/forged future cursor forces snapshot",async()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        const http=OxpLedgerHttpAuthorized.bind(domain,allow())
        const initial=yield* http.journal()
        const ack=yield* OxpLedgerCall.admit(domain,original("CAPACITY_SECRET"))
        const newStart=yield* http.journal({cursor:initial.cursor})
        expect(newStart.kind).toBe("ok")
        const raw=new Sqlite(f.ledger,{create:false})
        try{
          raw.exec("BEGIN IMMEDIATE")
          const statement=raw.query("UPDATE oxp_parent_activity SET last_seen_at=? WHERE id=?")
          for(let i=0;i<OxpLedgerChangeJournalDDL.CAPACITY+17;i++)statement.run(2000+i,ack.activityID)
          raw.exec("COMMIT")
          const bounds=raw.query<{lo:number;hi:number;n:number},[]>(
            "SELECT min(seq) AS lo,max(seq) AS hi,count(*) AS n FROM oxp_ledger_change_journal",
          ).get()
          expect(bounds?.n).toBe(OxpLedgerChangeJournalDDL.CAPACITY)
          expect(bounds?.hi).toBe((yield* OxpLedgerChangeSequence.read(domain)).eventRevision+
            (yield* OxpLedgerChangeSequence.read(domain)).projectionRevision)
          expect(bounds!.lo).toBe(bounds!.hi-OxpLedgerChangeJournalDDL.CAPACITY+1)
        }finally{raw.close()}
        const gap=yield* http.journal({cursor:initial.cursor})
        expect(gap).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        const prefix=initial.cursor.slice(0,initial.cursor.lastIndexOf(":")+1)
        const after=(gap.watermark-OxpLedgerChangeJournalDDL.CAPACITY)
        const tail=yield* http.journal({cursor:prefix+after,limit:5})
        expect(tail).toMatchObject({kind:"ok",hasMore:true})
        if(tail.kind==="ok"){
          expect(tail.entries).toHaveLength(5)
          expect(tail.entries[0]?.seq).toBe(after+1)
        }
        const future=yield* http.journal({cursor:prefix+(gap.watermark+1)})
        expect(future.kind).toBe("snapshot_required")
        const wrongOwner=yield* http.journal({cursor:"oxpj1:"+("ab".repeat(32))+":"+gap.watermark})
        expect(wrongOwner.kind).toBe("snapshot_required")
        const malformed=yield* http.journal({cursor:"last-event-id:native-session"})
        expect(malformed.kind).toBe("snapshot_required")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)),Effect.timeout("80 seconds"))))
    }),90000)

  test("missing/mutated durable journal rows fail closed even when original monotonic counter is correct; SQL forbids editing old entries",async()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        const http=OxpLedgerHttpAuthorized.bind(domain,allow())
        const initial=yield* http.journal()
        yield* OxpLedgerCall.admit(domain,original("TAMPER_SECRET"))
        const correct=yield* http.journal({cursor:initial.cursor})
        expect(correct.kind).toBe("ok")
        if(correct.kind!=="ok")return
        const raw=new Sqlite(f.ledger,{create:false})
        try{
          expect(()=>raw.exec("UPDATE oxp_ledger_change_journal SET object_type='session' WHERE seq=1")).toThrow()
          expect(()=>raw.exec("DELETE FROM oxp_ledger_change_journal WHERE seq=1")).toThrow()
          // Adversarial tampering requires actually dropping the reviewed
          // physical protective trigger first. The already-live owner still
          // detects the resulting gap and can never certify false replay.
          raw.exec("DROP TRIGGER oxp_change_journal_no_live_delete")
          raw.exec("DELETE FROM oxp_ledger_change_journal WHERE seq=1")
        }finally{raw.close()}
        const missing=yield* http.journal({cursor:initial.cursor})
        expect(missing).toMatchObject({kind:"snapshot_required",reason:"replay_gap"})
        expect((yield* http.journal({cursor:correct.cursor})).kind).toBe("snapshot_required")
        expect(JSON.stringify(missing)).not.toContain("TAMPER_SECRET")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }),45000)



  test("journal SQL fault rolls back original parent, EventV2 admission, and one-time dispatch reservation atomically; no external call can start",async()=>
    withFixture(async f=>{
      const native=new Sqlite(f.main,{create:false})
      native.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")
      try{
        await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
          const domain=yield* OxpLedgerDomain.Service
          const raw=new Sqlite(f.ledger,{create:false})
          try{
            raw.exec("CREATE TRIGGER p66_disposable_abort BEFORE INSERT ON oxp_ledger_change_journal BEGIN SELECT RAISE(ABORT,'forced-journal-commit-fault'); END")
          }finally{raw.close()}
          let dispatches=0
          const attempted=yield* Effect.exit(OxpLedgerCall.admit(domain,original("NO_SIDE_EFFECT_BEFORE_DURABILITY")))
          expect(attempted._tag).toBe("Failure")
          const inspect=yield* domain.database.readDb.get<{a:number;i:number;e:number;c:number;j:number}>(
            sql`SELECT
              (SELECT count(*) FROM oxp_parent_activity) AS a,
              (SELECT count(*) FROM oxp_invocation) AS i,
              (SELECT count(*) FROM event) AS e,
              (SELECT count(*) FROM oxp_ledger_dispatch_claim) AS c,
              (SELECT count(*) FROM oxp_ledger_change_journal) AS j`,
          )
          expect(inspect).toEqual({a:0,i:0,e:0,c:0,j:0})
          expect(yield* OxpLedgerChangeSequence.read(domain)).toEqual({
            eventRevision:0,projectionRevision:0,
          })
          expect(dispatches).toBe(0)
          const unjam=new Sqlite(f.ledger,{create:false})
          try{unjam.exec("DROP TRIGGER p66_disposable_abort")}finally{unjam.close()}
          const accepted=yield* OxpLedgerCall.admit(domain,original("ADMITTED_ONLY_AFTER_JOURNAL_RECOVERY"))
          const claim=yield* OxpLedgerCall.executeOnce(domain,accepted,
            ()=>Effect.succeed(true),
            ()=>Effect.sync(()=>{dispatches++;return "real-once"}),
          )
          expect(claim.state).toBe("executed")
          expect(dispatches).toBe(1)
          const journal=yield* OxpLedgerChangeJournal.page(domain)
          expect(journal).toMatchObject({kind:"snapshot_required",reason:"fresh_connection"})
          expect(journal.watermark).toBeGreaterThan(1)
          expect(native.inTransaction).toBe(true)
          expect(native.query<{n:number},[]>("SELECT count(*) AS n FROM oxp_invocation").get()?.n).toBe(1)
        }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
      }finally{native.exec("ROLLBACK");native.close()}
    }),60000)

  test("authenticated GLOBAL original-history grant is mandatory, with fail-closed same-snapshot and post-async-egress revocation",async()=>
    withFixture(async f=>{
      await Effect.runPromise(Effect.scoped(Effect.gen(function*(){
        const domain=yield* OxpLedgerDomain.Service
        let global=false,sourceGrant=true,egressGrant=true
        let ingress=0,inSnapshot=0,atEgress=0
        const auth:OxpLedgerHttpAuthorized.PrincipalAuthorization={
          preflight:(op,activityID)=>Effect.sync(()=>{
            ingress++
            if(op!=="eventStream"||activityID||!global)throw new Error("GLOBAL original-history permission required")
          }),
          snapshotRevalidate:()=>{inSnapshot++;if(!sourceGrant)throw new Error("original private source grant revoked")},
          revalidate:()=>Effect.sync(()=>{atEgress++;if(!egressGrant)throw new Error("original private egress revoked")}),
        }
        const http=OxpLedgerHttpAuthorized.bind(domain,auth)
        expect((yield* Effect.exit(http.journal()))._tag).toBe("Failure")
        expect(inSnapshot).toBe(0)
        global=true
        const start=yield* http.journal()
        yield* OxpLedgerCall.admit(domain,original("ANOTHER_PRIVATE_SECRET"))
        sourceGrant=false
        expect((yield* Effect.exit(http.journal({cursor:start.cursor})))._tag).toBe("Failure")
        sourceGrant=true
        egressGrant=false
        expect((yield* Effect.exit(http.journal({cursor:start.cursor})))._tag).toBe("Failure")
        egressGrant=true
        const accepted=yield* http.journal({cursor:start.cursor})
        expect(accepted.kind).toBe("ok")
        expect(ingress).toBeGreaterThan(3)
        expect(inSnapshot).toBeGreaterThanOrEqual(2)
        expect(atEgress).toBeGreaterThan(1)
        const asyncSnapshot:OxpLedgerHttpAuthorized.PrincipalAuthorization={
          preflight:()=>Effect.void,
          snapshotRevalidate:(()=>Effect.void) as any,
          revalidate:()=>Effect.void,
        }
        expect((yield* Effect.exit(OxpLedgerHttpAuthorized.bind(domain,asyncSnapshot).journal()))._tag).toBe("Failure")
      }).pipe(Effect.provide(OxpLedgerDomain.candidateLayer(f.expected)))))
    }),45000)
})
