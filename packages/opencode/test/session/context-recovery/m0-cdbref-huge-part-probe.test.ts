/**
 * M0 probe (ExecPlan hazard: bounded read honesty):
 * 1) $cdbRef projection-ref resolution semantics under OPCL on/off: passthrough,
 *    fail-closed dangling refs for part.data, fail-soft for session.summary_diffs,
 *    byte-exact rehydration for valid refs.
 * 2) Huge-part (12 MiB) read-cost probe: bounded SQL substr/json_extract vs ORM
 *    full-row hydration vs $cdbRef rehydration, measuring JS heap + RSS deltas.
 *    A bounded 8 KiB SQL result does NOT by itself prove bounded memory: JSON
 *    extraction and compressed-value rehydration may allocate the full original.
 *    Numbers are logged as M0 evidence; hard assertions encode only the safe
 *    design boundary (bounded path must not materialize the payload in JS).
 */
import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventValueTable } from "@opencode-ai/core/event/sql"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"

const run = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped))

afterEach(() => {
  delete process.env.OPENCODE_OPCL
})

const sessionID = SessionSchema.ID.make("ses_m0_cdbref")
const messageID = "msg_m0_cdbref"
const aggregateID = String(sessionID)

const heapSnapshot = () => {
  Bun.gc(true)
  const usage = process.memoryUsage()
  return { heap: usage.heapUsed, rss: usage.rss }
}

describe("M0 $cdbRef / OPCL probe", () => {
  test("OPCL off passes references through untouched; on resolves valid refs, fails closed on dangling part.data, fails soft on summary_diffs", async () => {
    await run(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        yield* db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "m0-cdbref",
            directory: "/project",
            title: "m0 cdbref",
            version: "test",
          })
          .run()
          .pipe(Effect.orDie)

        const payload = { type: "text", text: "M0-RESOLVED-PAYLOAD", time: { start: 1 } }
        const payloadBytes = new TextEncoder().encode(JSON.stringify(payload))
        yield* db
          .insert(EventValueTable)
          .values({
            aggregate_id: aggregateID,
            value_id: "val_m0_valid",
            sha256: createHash("sha256").update(payloadBytes).digest("hex"),
            raw_len: payloadBytes.length,
            bytes: payloadBytes,
            refs: 1,
            time_promoted: Date.now(),
          })
          .run()
          .pipe(Effect.orDie)

        const ref = { $cdbRef: "val_m0_valid" }

        // OPCL off: pure passthrough, no event_value lookup semantics apply
        process.env.OPENCODE_OPCL = ""
        const off = yield* EventV2.resolveProjectionRef(db as never, aggregateID, "part.data", ref)
        expect(off).toBe(ref)

        // ---- OPCL enabled for the remaining semantics ----
        process.env.OPENCODE_OPCL = "1"

        // on, non-reference value: passthrough
        const inline = { type: "text", text: "inline" }
        const inlined = yield* EventV2.resolveProjectionRef(db as never, aggregateID, "part.data", inline)
        expect(inlined).toBe(inline)

        // on, valid ref: canonical payload rehydrated
        const resolved = yield* EventV2.resolveProjectionRef(db as never, aggregateID, "part.data", ref)
        expect(resolved).toEqual(payload)
      }).pipe(Effect.withSpan("m0-cdbref-main")),
    )

    // on, dangling ref, part.data: FAIL CLOSED (unresolvable refs may not
    // degrade into invented text; the read dies with CdbRehydrateError)
    process.env.OPENCODE_OPCL = "1"
    let caught: unknown
    try {
      await run(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          yield* EventV2.resolveProjectionRef(db as never, aggregateID, "part.data", { $cdbRef: "val_m0_missing" })
        }),
      )
    } catch (error) {
      caught = error
    }
    expect(String((caught as { _tag?: string })?._tag ?? caught)).toContain("CdbRehydrate")

    // on, dangling ref, session.summary_diffs: FAIL SOFT (undefined)
    const soft = await run(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        return yield* EventV2.resolveProjectionRef(db as never, aggregateID, "session.summary_diffs", {
          $cdbRef: "val_m0_missing",
        })
      }),
    )
    expect(soft).toBeUndefined()
  })

  test("OPCL flag is live-gated: the same reference resolves only while enabled", async () => {
    await run(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const payload = { type: "text", text: "gated" }
        const bytes = new TextEncoder().encode(JSON.stringify(payload))
        yield* db
          .insert(EventValueTable)
          .values({
            aggregate_id: aggregateID,
            value_id: "val_m0_gated",
            sha256: createHash("sha256").update(bytes).digest("hex"),
            raw_len: bytes.length,
            bytes,
            refs: 1,
            time_promoted: Date.now(),
          })
          .run()
          .pipe(Effect.orDie)
        const ref = { $cdbRef: "val_m0_gated" }
        process.env.OPENCODE_OPCL = ""
        const off = yield* EventV2.resolveProjectionRef(db as never, aggregateID, "part.data", ref)
        expect(off).toBe(ref)
        process.env.OPENCODE_OPCL = "1"
        const on = yield* EventV2.resolveProjectionRef(db as never, aggregateID, "part.data", ref)
        expect(on).toEqual(payload)
      }).pipe(Effect.withSpan("m0-cdbref-gated")),
    )
  })
})

const PAYLOAD_MB = 12
const OUTPUT = "p".repeat(PAYLOAD_MB * 1024 * 1024)

describe("M0 huge-part read probe", () => {
  test("bounded SQL reads return bounded bytes without JS-side payload materialization; full-row and $cdbRef rehydration do materialize it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        yield* db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "m0-huge",
            directory: "/project",
            title: "m0 huge part",
            version: "test",
          })
          .run()
          .pipe(Effect.orDie)
        yield* db
          .insert(MessageTable)
          .values({
            id: messageID as never,
            session_id: sessionID as never,
            time_created: 1,
            data: { role: "assistant", time: { created: 1 } } as never,
          })
          .run()
          .pipe(Effect.orDie)
        const partID = "prt_m0_huge"
        const partData = {
          type: "tool",
          callID: "call_huge",
          tool: "bash",
          state: {
            status: "completed",
            input: { command: "huge" },
            output: OUTPUT,
            title: "huge",
            metadata: {},
            time: { start: 1, end: 2 },
          },
        }
        yield* db
          .insert(PartTable)
          .values({
            id: partID as never,
            message_id: messageID as never,
            session_id: sessionID as never,
            time_created: 1,
            data: partData as never,
            search_text: "tool:bash",
          })
          .run()
          .pipe(Effect.orDie)

        const payloadBytes = new TextEncoder().encode(JSON.stringify(partData))
        yield* db
          .insert(EventValueTable)
          .values({
            aggregate_id: aggregateID,
            value_id: "val_m0_huge",
            sha256: createHash("sha256").update(payloadBytes).digest("hex"),
            raw_len: payloadBytes.length,
            bytes: payloadBytes,
            refs: 1,
            time_promoted: Date.now(),
          })
          .run()
          .pipe(Effect.orDie)

        // warmup read so insert-side garbage is collected before measuring
        yield* db.all(sql`SELECT substr(data, 1, 1) AS chunk FROM part WHERE id = ${partID}`)

        // (a) bounded json_extract substr: only the chunk crosses into JS
        const beforeA = heapSnapshot()
        const chunkRows = yield* db.all<{ chunk: string | null }>(
          sql`SELECT substr(json_extract(data, '$.state.output'), 1, 8192) AS chunk FROM part WHERE id = ${partID}`,
        )
        const afterA = heapSnapshot()
        const chunk = chunkRows[0]?.chunk ?? ""
        expect(chunk.length).toBeLessThanOrEqual(8192)
        expect(chunk).toBe("p".repeat(8192))

        // (b) bounded raw-column substr: no JSON parse at all
        const beforeB = heapSnapshot()
        const rawRows = yield* db.all<{ chunk: string | null }>(
          sql`SELECT substr(data, 1, 8192) AS chunk FROM part WHERE id = ${partID}`,
        )
        const afterB = heapSnapshot()
        expect((rawRows[0]?.chunk ?? "").length).toBeLessThanOrEqual(8192)

        // (c) full-row ORM hydration: the whole 12 MiB JSON lands in JS
        const beforeC = heapSnapshot()
        const fullRow = yield* db
          .select()
          .from(PartTable)
          .where(eq(PartTable.id, partID as never))
          .get()
          .pipe(Effect.orDie)
        const afterC = heapSnapshot()
        const fullOutput = (fullRow!.data as unknown as { state: { output: string } }).state.output
        expect(fullOutput).toBe(OUTPUT)

        // (d) $cdbRef rehydration of the same 12 MiB value: full original allocated
        process.env.OPENCODE_OPCL = "1"
        const beforeD = heapSnapshot()
        const resolved = yield* EventV2.resolveProjectionRef(
          db as never,
          aggregateID,
          "part.data",
          { $cdbRef: "val_m0_huge" },
        )
        const afterD = heapSnapshot()
        expect((resolved as unknown as { state: { output: string } }).state.output).toBe(OUTPUT)

        return {
          payloadBytes: OUTPUT.length,
          chunkJsonExtract: { heapDelta: afterA.heap - beforeA.heap, rssDelta: afterA.rss - beforeA.rss, bytes: chunk.length },
          chunkRawSubstr: { heapDelta: afterB.heap - beforeB.heap, rssDelta: afterB.rss - beforeB.rss },
          fullRow: { heapDelta: afterC.heap - beforeC.heap, rssDelta: afterC.rss - beforeC.rss },
          cdbRefResolve: { heapDelta: afterD.heap - beforeD.heap, rssDelta: afterD.rss - beforeD.rss },
        }
      }).pipe(Effect.withSpan("m0-huge-part")),
    )

    console.log("M0 huge-part read measurements:", JSON.stringify(result, null, 2))

    // Hard safety boundary (M2 design constraint): bounded SQL reads must not
    // materialize the 12 MiB payload on the JS heap. Allow generous noise but
    // stay well under payload size.
    expect(result.chunkJsonExtract.heapDelta).toBeLessThan(6 * 1024 * 1024)
    expect(result.chunkRawSubstr.heapDelta).toBeLessThan(6 * 1024 * 1024)
    // Materialization contrast: full-row hydration moves most of the payload.
    expect(result.fullRow.heapDelta).toBeGreaterThan(result.chunkRawSubstr.heapDelta)
    // $cdbRef rehydration is NOT memory-bounded: it allocates the full original.
    // M2 must page at the value level or mark oversized ref-backed reads as
    // unavailable instead of claiming an 8 KiB memory bound.
    expect(result.cdbRefResolve.heapDelta).toBeGreaterThan(result.chunkRawSubstr.heapDelta)
  }, 60_000)
})
