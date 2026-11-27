/**
 * Independent compiler overlay-selection evidence harness (2026-11-26).
 *
 * H1: compileForSession (compiler.ts:279-404) runs once per provider cycle and,
 * for Sessions with more than MAX_CACHED_ROWS (64) overlay rows, re-SELECTs and
 * Drizzle-JSON-decodes EVERY historical SessionContextState row every cycle,
 * even though compile() only consults rows whose message id appears in
 * input.messages.
 *
 * This file:
 *  1) is a differential oracle: the production compileForSession must equal the
 *     legacy full-overlay pipeline (full SELECT -> state map -> pure compile)
 *     across pinned/excluded/edited/collapsed/signed-reasoning, host STATE,
 *     sparse and dense Sessions, >512 visible messages, writes between cycles,
 *     message-subset cache isolation, and a cache-alias in-memory DB;
 *  2) preserves the legacy fail-closed malformed `override_data` contract and
 *     proves an unrelated malformed row cannot poison another Session;
 *  3) measures the adaptive scoped read against the legacy full read with real
 *     SQLite WAL timings at 0/40/100/5k/20k overlays (150 visible messages).
 *
 * All disposable SQLite files live in the repository-local, Git-ignored
 * node_modules/.cache/openfork-performance scratch directory.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { and, eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { SessionContextStateTable } from "@opencode-ai/core/session/sql"
import { EffectiveContextCompiler } from "@/session/context/compiler"

const scratchRoot = path.join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "..",
  "node_modules",
  ".cache",
  "openfork-performance",
  "obvious-round3-20261126",
  "compiler",
)

let folder = ""
beforeAll(async () => {
  await mkdir(scratchRoot, { recursive: true })
  folder = await mkdtemp(path.join(scratchRoot, "run-"))
})
afterAll(async () => {
  if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined)
})

const selectShape = {
  messageID: SessionContextStateTable.message_id,
  excluded: SessionContextStateTable.excluded,
  pinned: SessionContextStateTable.pinned,
  overrideData: SessionContextStateTable.override_data,
}

type Msg = {
  info: Record<string, unknown> & { id: string; role: "user" | "assistant"; sessionID: string }
  parts: { id: string; type: string; text?: string; metadata?: unknown; state?: unknown; callID?: string }[]
}

function userMessage(sessionID: string, index: number, extra: Record<string, unknown> = {}): Msg {
  const id = `msg_${sessionID}_v_${index}`
  return {
    info: { id, role: "user", sessionID, time: { created: 1000 + index }, agent: "perf", ...extra },
    parts: [{ id: `prt_${id}`, type: "text", text: `visible message ${index}` }],
  }
}

function messages(sessionID: string, count: number, hostile = false): Msg[] {
  const list = Array.from({ length: count }, (_, i) => userMessage(sessionID, i))
  if (hostile && list.length > 8) {
    // host-owned authoritative STATE projection: overlays must be ignored
    list[6] = {
      info: {
        id: `msg_${sessionID}_v_6`,
        role: "user",
        sessionID,
        time: { created: 1006 },
        provenance: { owner: "host", source: "goal.spec" },
      },
      parts: [{ id: `prt_msg_${sessionID}_v_6`, type: "text", text: "goal state" }],
    }
    // signed reasoning assistant message: exclude/edit must be refused
    list[7] = {
      info: {
        id: `msg_${sessionID}_v_7`,
        role: "assistant",
        sessionID,
        parentID: `msg_${sessionID}_v_5`,
        time: { created: 1007, completed: 1008 },
      },
      parts: [
        { id: `prt_${sessionID}_sig_r`, type: "reasoning", text: "secret", metadata: { anthropic: { signature: "sig" } } },
        { id: `prt_${sessionID}_sig_t`, type: "text", text: "answer" },
      ],
    }
    // completed tool part used by the collapsed overlay
    list[8] = {
      info: { id: `msg_${sessionID}_v_8`, role: "user", sessionID, time: { created: 1008 }, agent: "perf" },
      parts: [
        { id: `prt_${sessionID}_tool`, type: "tool", callID: `call_${sessionID}`, state: { status: "completed", input: {}, output: "x".repeat(64), time: { start: 1008, end: 1008 } } },
      ],
    }
  }
  return list
}

type Overlay = { message_id: string; excluded: boolean; pinned: boolean; override: Record<string, unknown> | null }

function overlays(sessionID: string, visible: number, cardinality: number, hostile = false): Overlay[] {
  const rows: Overlay[] = []
  const covered = Math.min(cardinality, visible)
  for (let i = 0; i < covered; i++) {
    rows.push({
      message_id: `msg_${sessionID}_v_${i}`,
      excluded: i % 17 === 0,
      pinned: i % 23 === 0,
      override: i % 5 === 0 ? { text: `edited ${i}`, partID: `prt_msg_${sessionID}_v_${i}` } : null,
    })
  }
  for (let i = 0; i < cardinality - covered; i++) {
    rows.push({
      message_id: `msg_${sessionID}_hist_${i}`,
      excluded: i % 7 === 0,
      pinned: i % 11 === 0,
      override: i % 13 === 0 ? { text: "historic edit ".repeat(16), partID: `prt_hist_${i}` } : null,
    })
  }
  if (hostile && rows.length > 8) {
    rows[0] = { message_id: `msg_${sessionID}_v_0`, excluded: true, pinned: false, override: null }
    rows[1] = { message_id: `msg_${sessionID}_v_1`, excluded: false, pinned: true, override: null }
    rows[2] = { message_id: `msg_${sessionID}_v_2`, excluded: true, pinned: true, override: null }
    rows[3] = {
      message_id: `msg_${sessionID}_v_3`,
      excluded: false,
      pinned: false,
      override: { text: "edited hostile", partID: `prt_msg_${sessionID}_v_3` },
    }
    rows[4] = {
      message_id: `msg_${sessionID}_v_4`,
      excluded: false,
      pinned: false,
      override: { collapsed: true, partID: `prt_${sessionID}_tool` },
    }
    rows[6] = {
      message_id: `msg_${sessionID}_v_6`,
      excluded: true,
      pinned: false,
      override: { text: "host-state-ignored" },
    }
    rows[7] = { message_id: `msg_${sessionID}_v_7`, excluded: true, pinned: false, override: null }
  }
  return rows
}

const seedSession = (sessionID: string, rows: Overlay[], badJSON = false) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`
      INSERT INTO project (id, worktree, name, sandboxes, time_created, time_updated)
      VALUES ('p_compiler_overlay', '/compiler-overlay', 'compiler-overlay', '[]', 1000, 1000)
      ON CONFLICT(id) DO NOTHING
    `)
    yield* db.run(sql`
      INSERT INTO session (id, project_id, directory, slug, title, version, time_created, time_updated)
      VALUES (${sessionID}, 'p_compiler_overlay', '/compiler-overlay', ${sessionID}, ${sessionID}, '1', 1000, 1000)
    `)
    for (let offset = 0; offset < rows.length; offset += 500) {
      const batch = rows.slice(offset, offset + 500)
      yield* db.run(sql`
        INSERT INTO session_context_state (session_id, message_id, excluded, pinned, override_data, modified_at)
        VALUES ${sql.join(
          batch.map(
            (row) =>
              sql`(${sessionID}, ${row.message_id}, ${row.excluded ? 1 : 0}, ${row.pinned ? 1 : 0}, ${row.override === null ? null : JSON.stringify(row.override)}, 1000)`,
          ),
          sql`, `,
        )}
      `)
    }
    if (badJSON) {
      yield* db.run(sql`
        INSERT INTO session_context_state (session_id, message_id, excluded, pinned, override_data, modified_at)
        VALUES (${sessionID}, ${`msg_${sessionID}_zzz_bad`}, 0, 0, ${"{not-json"}, 1000)
      `)
    }
  })

const legacyRows = (sessionID: string) =>
  Effect.gen(function* () {
    const { readDb } = yield* Database.Service
    return yield* readDb
      .select(selectShape)
      .from(SessionContextStateTable)
      .where(eq(SessionContextStateTable.session_id, sessionID as any))
      .all()
      .pipe(Effect.orDie)
  })


const stateMap = (rows: readonly any[]) =>
  new Map(
    rows.map((row) => [
      row.messageID,
      {
        excluded: row.excluded,
        pinned: row.pinned,
        overrideData: (row.overrideData as Record<string, unknown>) ?? undefined,
      },
    ] as const),
  )

const legacyPipeline = (sessionID: string, msgs: Msg[]) =>
  Effect.gen(function* () {
    const rows = yield* legacyRows(sessionID)
    if (rows.length === 0)
      return { effective: msgs.slice(), excluded: [], pinned: [], warnings: [], hadOverlays: false }
    return {
      ...EffectiveContextCompiler.compile({ messages: msgs as any, state: stateMap(rows) }),
      hadOverlays: true,
    }
  })

/** Normalize away the wall-clock `compacted` timestamp so the oracle is stable. */
const shape = (result: { effective: Msg[]; excluded: Msg[]; pinned: string[]; warnings: string[] }) => ({
  effective: result.effective.map((message) => ({
    id: message.info.id,
    parts: message.parts.map((part) => ({
      id: part.id,
      type: part.type,
      text: part.text,
      metadata: part.metadata ?? null,
      state:
        part.type === "tool" && part.state && typeof part.state === "object"
          ? { status: (part.state as any).status, output: (part.state as any).output }
          : undefined,
    })),
  })),
  excluded: result.excluded.map((message) => message.info.id).sort(),
  pinned: [...result.pinned].sort(),
  warnings: [...result.warnings].sort(),
})

const compile = (sessionID: string, msgs: Msg[]) =>
  EffectiveContextCompiler.compileForSession({ sessionID, messages: msgs as any })

/** Narrow the provider-lowered part union to its text payload. */
const partText = (result: { effective: { info: { id: string }; parts: readonly unknown[] }[] }, messageID: string) => {
  const part = result.effective.find((message) => message.info.id === messageID)?.parts[0] as
    | { type?: string; text?: string }
    | undefined
  return part?.type === "text" ? part.text : undefined
}


const quantile = (sorted: number[], q: number) => {
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return lo === hi ? sorted[lo]! : sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo)
}

describe("compileForSession adaptive overlay selection", () => {
  test("differential oracle matches the legacy full-overlay pipeline", async () => {
    const file = path.join(folder, "compiler-overlay-differential.db")
    await Effect.runPromise(
      Effect.gen(function* () {
        const specs = [
          { cardinality: 0, visible: 150, hostile: false },
          { cardinality: 40, visible: 150, hostile: true },
          { cardinality: 300, visible: 150, hostile: true },
          { cardinality: 300, visible: 600, hostile: true },
          { cardinality: 5_000, visible: 150, hostile: true },
        ] as const
        for (const spec of specs) {
          const sessionID = `ses_oracle_${spec.cardinality}_${spec.visible}`
          const msgs = messages(sessionID, spec.visible, spec.hostile)
          yield* seedSession(sessionID, overlays(sessionID, spec.visible, spec.cardinality, spec.hostile))
          const expected = yield* legacyPipeline(sessionID, msgs)
          const actual = yield* compile(sessionID, msgs)
          expect(shape(actual)).toEqual(shape(expected))
          expect(actual.hadOverlays).toBe(expected.hadOverlays)
          if (spec.cardinality > 4_096) {
            // The first compile records the dense strategy hint from a full read;
            // the second exercises the deferred scoped+json_valid path and must
            // still equal the complete-row oracle.
            const dense = yield* compile(sessionID, msgs)
            expect(shape(dense)).toEqual(shape(expected))
            expect(dense.hadOverlays).toBe(true)
          }
        }

        // 1/3/6 concurrent Sessions stay independent.
        for (const count of [1, 3, 6]) {
          const group = Array.from({ length: count }, (_, i) => {
            const sessionID = `ses_oracle_group_${count}_${i}`
            return { sessionID, msgs: messages(sessionID, 60, true) }
          })
          for (const [i, entry] of group.entries()) {
            yield* seedSession(entry.sessionID, overlays(entry.sessionID, 60, 100 + i, true))
          }
          const results = yield* Effect.all(
            group.map((entry) => compile(entry.sessionID, entry.msgs)),
            { concurrency: "unbounded" },
          )
          for (const [index, result] of results.entries()) {
            const entry = group[index]!
            const expected = yield* legacyPipeline(entry.sessionID, entry.msgs)
            expect(shape(result)).toEqual(shape(expected))
          }
        }
      }).pipe(Effect.provide(Database.layerFromPath(file))),
    )
  }, 120_000)

  test("malformed override_data still fails closed; an unrelated Session is unaffected", async () => {
    const file = path.join(folder, "compiler-overlay-malformed.db")
    await Effect.runPromise(
      Effect.gen(function* () {
        const badID = "ses_oracle_badjson"
        const badMsgs = messages(badID, 150, false)
        yield* seedSession(badID, overlays(badID, 150, 300), true)

        // Legacy pipeline decodes every row, so it fails. Production must retain
        // that fail-closed behavior rather than silently dropping off-tail rows.
        const legacyExit = yield* Effect.exit(legacyPipeline(badID, badMsgs))
        expect(legacyExit._tag).toBe("Failure")
        const actualExit = yield* Effect.exit(compile(badID, badMsgs))
        expect(actualExit._tag).toBe("Failure")

        // A malformed row belonging to another Session must not poison this one.
        const goodID = "ses_oracle_goodjson"
        const goodMsgs = messages(goodID, 150, false)
        yield* seedSession(goodID, overlays(goodID, 150, 300))
        yield* seedSession("ses_oracle_other_bad", overlays("ses_oracle_other_bad", 150, 300), true)
        const expected = yield* legacyPipeline(goodID, goodMsgs)
        const actual = yield* compile(goodID, goodMsgs)
        expect(shape(actual)).toEqual(shape(expected))
      }).pipe(Effect.provide(Database.layerFromPath(file))),
    )
  }, 120_000)

  test("writer commits between cycles invalidate without a stale subset", async () => {
    const file = path.join(folder, "compiler-overlay-invalidation.db")
    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const sessionID = "ses_oracle_invalidate"
        const msgs = messages(sessionID, 150, true)
        yield* seedSession(sessionID, overlays(sessionID, 150, 300, true))
        const first = yield* compile(sessionID, msgs)
        expect(partText(first, `msg_${sessionID}_v_3`)).toBe("edited hostile")

        yield* db
          .update(SessionContextStateTable)
          .set({ override_data: { text: "updated-after-commit", partID: `prt_msg_${sessionID}_v_3` } })
          .where(
            and(
              eq(SessionContextStateTable.session_id, sessionID as any),
              eq(SessionContextStateTable.message_id, `msg_${sessionID}_v_3` as any),
            ),
          )
          .run()
          .pipe(Effect.orDie)
        // Off-tail commit must not be served from a message-scoped subset.
        yield* db
          .update(SessionContextStateTable)
          .set({ excluded: false })
          .where(eq(SessionContextStateTable.message_id, `msg_${sessionID}_hist_1` as any))
          .run()
          .pipe(Effect.orDie)

        const second = yield* compile(sessionID, msgs)
        expect(second.hadOverlays).toBe(true)
        expect(partText(second, `msg_${sessionID}_v_3`)).toBe("updated-after-commit")
      }).pipe(Effect.provide(Database.layerFromPath(file))),
    )
  }, 120_000)

  test("a message-scoped read is never cached under the Session-only key", async () => {
    const file = path.join(folder, "compiler-overlay-cache-isolation.db")
    await Effect.runPromise(
      Effect.gen(function* () {
        const sessionID = "ses_oracle_cache_isolation"
        const full = messages(sessionID, 150, false)
        yield* seedSession(sessionID, overlays(sessionID, 150, 300))
        const first = yield* compile(sessionID, full)
        expect(first.hadOverlays).toBe(true)
        expect(first.effective).toHaveLength(150 - first.excluded.length)

        // A tiny visible subset overlaps at most a few overlays. The remaining
        // historical rows still make hadOverlays true, and must not be cached
        // as if they were the Session's complete overlay set.
        const subset = full.slice(20, 22)
        const narrowed = yield* compile(sessionID, subset)
        expect(narrowed.hadOverlays).toBe(true)
        expect(narrowed.effective).toHaveLength(subset.length - narrowed.excluded.length)

        const again = yield* compile(sessionID, full)
        expect(shape(again)).toEqual(shape(first))

        // Dense Session whose overlays are ALL off-tail: a visible multi-id
        // read selects zero rows yet hadOverlays must stay true, and a later
        // full read must still see the complete (unrelated) overlay set.
        const offTailID = "ses_oracle_offtail"
        const offTailMsgs = messages(offTailID, 150, false)
        yield* seedSession(offTailID, overlays(offTailID, 0, 300))
        const offTailFull = yield* compile(offTailID, offTailMsgs)
        expect(offTailFull.hadOverlays).toBe(true)
        expect(offTailFull.effective).toHaveLength(150)
        expect(shape(offTailFull)).toEqual(shape(yield* legacyPipeline(offTailID, offTailMsgs)))
        const offTailSubset = yield* compile(offTailID, offTailMsgs.slice(50, 55))
        expect(offTailSubset.hadOverlays).toBe(true)
        expect(offTailSubset.effective).toHaveLength(5)
        expect(shape(yield* compile(offTailID, offTailMsgs))).toEqual(shape(offTailFull))

        // Sparse session: a cached complete set stays complete.
        const sparseID = "ses_oracle_sparse"
        const sparseMsgs = messages(sparseID, 150, false)
        yield* seedSession(sparseID, overlays(sparseID, 150, 40))
        const sparseFirst = yield* compile(sparseID, sparseMsgs)
        const sparseAgain = yield* compile(sparseID, sparseMsgs)
        expect(shape(sparseAgain)).toEqual(shape(sparseFirst))
      }).pipe(Effect.provide(Database.layerFromPath(file))),
    )
  }, 120_000)

  test("a stale dense hint cannot fabricate hadOverlays after deletion", async () => {
    const file = path.join(folder, "compiler-overlay-dense-delete.db")
    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const sessionID = "ses_oracle_dense_delete"
        const msgs = messages(sessionID, 150, false)
        yield* seedSession(sessionID, overlays(sessionID, 150, 5_000))
        // First read is the legacy full SELECT and records the dense hint.
        expect((yield* compile(sessionID, msgs)).hadOverlays).toBe(true)
        expect((yield* compile(sessionID, msgs)).hadOverlays).toBe(true)
        // A different connection deletes every overlay row. The hint outlives
        // data_version by design, so the dense branch must establish current
        // truth in its own snapshot instead of trusting the hint.
        yield* db
          .delete(SessionContextStateTable)
          .where(eq(SessionContextStateTable.session_id, sessionID as any))
          .run()
          .pipe(Effect.orDie)
        const emptied = yield* compile(sessionID, msgs)
        expect(emptied.hadOverlays).toBe(false)
        expect(emptied.effective).toHaveLength(150)
        expect(emptied.excluded).toHaveLength(0)

        // Off-tail-only overlays still mean overlays exist (legacy semantics).
        const offTailID = "ses_oracle_dense_offtail"
        const offTailMsgs = messages(offTailID, 150, false)
        yield* seedSession(offTailID, overlays(offTailID, 0, 5_000))
        expect((yield* compile(offTailID, offTailMsgs)).hadOverlays).toBe(true)
        const offTailDense = yield* compile(offTailID, offTailMsgs)
        expect(offTailDense.hadOverlays).toBe(true)
        expect(offTailDense.effective).toHaveLength(150)
      }).pipe(Effect.provide(Database.layerFromPath(file))),
    )
  }, 180_000)

  test("in-memory alias (readDb === db) keeps every read authoritative", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { db, readDb } = yield* Database.Service
        expect(readDb).toBe(db)
        const sessionID = "ses_oracle_memory"
        const msgs = messages(sessionID, 20, false)
        yield* seedSession(sessionID, overlays(sessionID, 20, 300))
        const first = yield* compile(sessionID, msgs)
        expect(first.hadOverlays).toBe(true)
        yield* db
          .update(SessionContextStateTable)
          .set({ override_data: { text: "memory-update", partID: `prt_msg_${sessionID}_v_3` } })
          .where(eq(SessionContextStateTable.message_id, `msg_${sessionID}_v_3` as any))
          .run()
          .pipe(Effect.orDie)
        const second = yield* compile(sessionID, msgs)
        expect(partText(second, `msg_${sessionID}_v_3`)).toBe("memory-update")
      }).pipe(Effect.provide(Database.layerFromPath(":memory:"))),
    )
  }, 120_000)

  test("adaptive dense read beats the full overlay read (measured)", async () => {
    // One fresh WAL reader/cache per cardinality. The compiler cache tracks
    // consecutive cross-connection data_version changes and briefly prefers the
    // legacy SELECT during a churn window; seeding every cardinality into one
    // reader would let that deliberate write-storm bypass leak into later
    // measurements. Each arm here measures a settled reader after its own seed.
    for (const cardinality of [0, 40, 100, 257, 1_024, 4_096, 4_097, 5_000, 20_000]) {
      const file = path.join(folder, `compiler-overlay-bench-${cardinality}.db`)
      const report = await Effect.runPromise(
        Effect.gen(function* () {
          const sessionID = `ses_bench_${cardinality}`
          const msgs = messages(sessionID, 150, true)
          yield* seedSession(sessionID, overlays(sessionID, 150, cardinality, true))
          // Warm caches; ignore warmup.
          for (let i = 0; i < 3; i++) {
            yield* legacyPipeline(sessionID, msgs)
            yield* compile(sessionID, msgs)
          }
          const before: number[] = []
          const after: number[] = []
          for (let r = 0; r < 25; r++) {
            for (const mode of r % 2 === 0 ? (["old", "new"] as const) : (["new", "old"] as const)) {
              const started = performance.now()
              if (mode === "old") yield* legacyPipeline(sessionID, msgs)
              else yield* compile(sessionID, msgs)
              const elapsed = performance.now() - started
              ;(mode === "old" ? before : after).push(elapsed)
            }
          }
          const sb = [...before].sort((a, b) => a - b)
          const sa = [...after].sort((a, b) => a - b)
          return {
            overlayRows: cardinality,
            baseline: { p50: +quantile(sb, 0.5).toFixed(4), p95: +quantile(sb, 0.95).toFixed(4) },
            adaptive: { p50: +quantile(sa, 0.5).toFixed(4), p95: +quantile(sa, 0.95).toFixed(4) },
            ratioP50: +(quantile(sb, 0.5) / quantile(sa, 0.5)).toFixed(2),
            baselineMax: +Math.max(...before).toFixed(4),
            adaptiveMax: +Math.max(...after).toFixed(4),
          }
        }).pipe(Effect.provide(Database.layerFromPath(file))),
      )
      console.log("compiler-overlay-row", JSON.stringify(report))
    }
  }, 300_000)
})
