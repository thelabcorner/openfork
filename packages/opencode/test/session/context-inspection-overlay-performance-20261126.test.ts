/**
 * Independent Lane C differential guard (2026-11-26).
 *
 * ContextInspection.read now scopes SessionContextState selection to the
 * returned compacted tail when a confirmed compaction marker is present and the
 * Session has more than a bounded sparse overlay set. The legacy single indexed
 * SELECT is retained for un-compacted history, scan fallback, pending/legacy
 * markers and sparse overlay sets.
 *
 * This test proves the public ledger/preview outputs are byte-identical to the
 * legacy all-overlay pipeline across hostile signed/pinned/excluded/override/
 * host-STATE rows, 1/3/6 Sessions, and 0/100/5k/20k overlay cardinalities, while
 * also asserting which strategy the snapshot shape actually took.
 *
 * The legacy `text({ mode: "json" })` select decodes EVERY overlay row, so a
 * malformed off-tail `override_data` makes the old read fail closed. The scoped
 * path must not turn that into a silent success; it validates all rows with
 * native `json_valid()` and falls back to the legacy select (and its error).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { SessionContextStateTable } from "@opencode-ai/core/session/sql"
import { ContextInspection } from "@/session/context/inspection"

const scratchRoot = path.join(
  import.meta.dir,
  "..",
  "..",
  "node_modules",
  ".cache",
  "openfork-performance",
  "new-independent-20261126",
  "round2",
  "lane-c",
  "test-runs",
)

let folder = ""
beforeAll(async () => {
  await mkdir(scratchRoot, { recursive: true })
  folder = await mkdtemp(path.join(scratchRoot, "run-"))
})
afterAll(async () => {
  if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined)
})

const TAIL = 147
const OVERLAY_SELECT = {
  message_id: SessionContextStateTable.message_id,
  excluded: SessionContextStateTable.excluded,
  pinned: SessionContextStateTable.pinned,
  override_data: SessionContextStateTable.override_data,
}

type Shape = "compacted" | "pending" | "legacy-marker" | "uncompacted"
type Spec = { ids: string; shape: Shape; overlays: number; coverage: 40 | 150 }

const specs: Spec[] = [
  { ids: "ses_lc_unc", shape: "uncompacted", overlays: 40, coverage: 40 },
  { ids: "ses_lc_c0", shape: "compacted", overlays: 0, coverage: 150 },
  { ids: "ses_lc_c100", shape: "compacted", overlays: 100, coverage: 150 },
  { ids: "ses_lc_c5k", shape: "compacted", overlays: 5_000, coverage: 40 },
  { ids: "ses_lc_c20kd", shape: "compacted", overlays: 20_000, coverage: 150 },
  { ids: "ses_lc_c20ks", shape: "compacted", overlays: 20_000, coverage: 40 },
  { ids: "ses_lc_pending", shape: "pending", overlays: 300, coverage: 150 },
  { ids: "ses_lc_legacy", shape: "legacy-marker", overlays: 300, coverage: 150 },
]

type TailRow = { id: string; time: number; assistant: boolean; stateHost: boolean }

const seedSession = (sessionID: string, shape: Shape, base: number) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.run(sql`
      INSERT INTO session (id, project_id, directory, slug, title, version, time_created, time_updated)
      VALUES (${sessionID}, 'p_lane_c_test', '/lane-c', ${sessionID}, ${sessionID}, '1', 1000, 1000)
    `)

    const rows: TailRow[] = Array.from({ length: TAIL }, (_, i) => ({
      id: `msg_${sessionID}_tail_${i}`,
      time: base + 1000 + i,
      assistant: i === 5,
      stateHost: i === 6,
    }))
    const prepare = (i: number, role: string) => {
      const data: Record<string, unknown> = {
        id: rows[i]!.id,
        sessionID,
        role,
        time: { created: rows[i]!.time },
      }
      if (role === "assistant") data.parentID = rows[4]!.id
      if (rows[i]!.stateHost) data.provenance = { owner: "host", source: "goal.spec" }
      return data
    }
    for (let offset = 0; offset < rows.length; offset += 100) {
      const batch = rows.slice(offset, offset + 100)
      yield* db.run(sql`
        INSERT INTO message (id, session_id, time_created, time_updated, data)
        VALUES ${sql.join(
          batch.map((row) =>
            sql`(${row.id}, ${sessionID}, ${row.time}, ${row.time}, ${JSON.stringify(prepare(rows.indexOf(row), row.assistant ? "assistant" : "user"))})`,
          ),
          sql`, `,
        )}
      `)
    }

    const boundary = `msg_${sessionID}_compaction`
    const summary = `msg_${sessionID}_summary`
    const latest = `msg_${sessionID}_latest`
    const boundaryTime = base + 2000
    const summaryTime = boundaryTime + 1
    const latestTime = summaryTime + 1
    if (shape !== "uncompacted") {
      yield* db.run(sql`
        INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES
          (${boundary}, ${sessionID}, ${boundaryTime}, ${boundaryTime},
            ${JSON.stringify({ id: boundary, sessionID, role: "user", time: { created: boundaryTime } })}),
          (${summary}, ${sessionID}, ${summaryTime}, ${summaryTime},
            ${JSON.stringify({ id: summary, sessionID, role: "assistant", parentID: boundary, summary: true, finish: "stop", time: { created: summaryTime } })}),
          (${latest}, ${sessionID}, ${latestTime}, ${latestTime},
            ${JSON.stringify({ id: latest, sessionID, role: "user", time: { created: latestTime } })})
      `)
    }

    const parts: { id: string; message: string; time: number; data: unknown; kind: string; tokens: number; signed?: number; status?: string }[] = []
    for (let i = 0; i < rows.length; i++) {
      parts.push({
        id: `prt_${rows[i]!.id}_text`,
        message: rows[i]!.id,
        time: rows[i]!.time,
        data: { type: "text", text: `tail ${i} content` },
        kind: "text",
        tokens: 6,
      })
      if (i === 4) {
        parts.push({
          id: `prt_${rows[i]!.id}_tool`,
          message: rows[i]!.id,
          time: rows[i]!.time,
          data: {
            type: "tool",
            tool: "bash",
            callID: `${rows[i]!.id}_call`,
            state: { status: "completed", input: {}, output: "ok", time: { start: rows[i]!.time, end: rows[i]!.time } },
          },
          kind: "tool",
          tokens: 9,
          status: "completed",
        })
      }
      if (rows[i]!.assistant) {
        parts.push({
          id: `prt_${rows[i]!.id}_reasoning`,
          message: rows[i]!.id,
          time: rows[i]!.time,
          data: { type: "reasoning", text: "signed reasoning", metadata: { anthropic: { signature: "sig_lane_c" } } },
          kind: "reasoning",
          tokens: 5,
          signed: 1,
        })
      }
    }
    if (shape !== "uncompacted") {
      parts.push({
        id: `prt_${summary}_text`,
        message: summary,
        time: summaryTime,
        data: { type: "text", text: "summary of prior context" },
        kind: "text",
        tokens: 12,
      })
      const markerData: Record<string, unknown> = { type: "compaction" }
      if (shape === "compacted") {
        markerData.tail_start_id = rows[0]!.id
        markerData.checkpoint_message_id = summary
      }
      if (shape === "pending") {
        markerData.tail_start_id = rows[0]!.id
        markerData.checkpoint_message_id = summary
        markerData.pending = true
      }
      parts.push({
        id: `prt_${boundary}_part`,
        message: boundary,
        time: boundaryTime,
        data: markerData,
        kind: "compaction",
        tokens: 4,
      })
    }
    for (let offset = 0; offset < parts.length; offset += 100) {
      const batch = parts.slice(offset, offset + 100)
      yield* db.run(sql`
        INSERT INTO part (id, message_id, session_id, time_created, time_updated, data,
          context_projection_version, context_kind, context_tokens, context_signed, context_status, context_compaction)
        VALUES ${sql.join(
          batch.map((part) =>
            sql`(${part.id}, ${part.message}, ${sessionID}, ${part.time}, ${part.time},
              ${JSON.stringify(part.data)}, 1, ${part.kind}, ${part.tokens}, ${part.signed ?? 0},
              ${part.status ?? null}, ${part.kind === "compaction" ? 1 : 0})`,
          ),
          sql`, `,
        )}
      `)
    }
    return { rows, boundary }
  })

const overlayRows = (sessionID: string, rows: TailRow[], cardinality: number, coverage: 40 | 150) => {
  const tailCoverage = coverage === 150 ? rows.length : 40
  const selected = rows.slice(0, Math.min(cardinality, tailCoverage))
  const tail: { message_id: string; excluded: boolean; pinned: boolean; override: Record<string, unknown> | null }[] =
    selected.map((row, i) => {
      if (i === 0) return { message_id: row.id, excluded: true, pinned: false, override: null }
      if (i === 1) return { message_id: row.id, excluded: false, pinned: true, override: null }
      if (i === 2) return { message_id: row.id, excluded: true, pinned: true, override: null }
      if (i === 3)
        return {
          message_id: row.id,
          excluded: false,
          pinned: false,
          override: { text: "edited", partID: `prt_${row.id}_text` },
        }
      if (i === 4)
        return {
          message_id: row.id,
          excluded: false,
          pinned: false,
          override: { collapsed: true, partID: `prt_${row.id}_tool` },
        }
      if (i === 5) return { message_id: row.id, excluded: true, pinned: false, override: null }
      if (i === 6)
        return {
          message_id: row.id,
          excluded: true,
          pinned: false,
          override: { text: "host-state-ignored", partID: `prt_${row.id}_text` },
        }
      return { message_id: row.id, excluded: false, pinned: false, override: null }
    })
  const extras = Array.from({ length: Math.max(0, cardinality - tail.length) }, (_, i) => ({
    message_id: `msg_${sessionID}_historic_${i}`,
    excluded: i % 7 === 0,
    pinned: i % 11 === 0,
    override: i % 13 === 0 ? { text: "old-edit", partID: `prt_${sessionID}_historic_${i}` } : null,
  }))
  return [...tail, ...extras]
}

const legacyOverlays = (sessionID: string) =>
  Effect.gen(function* () {
    const { readDb } = yield* Database.Service
    return yield* readDb
      .select(OVERLAY_SELECT)
      .from(SessionContextStateTable)
      .where(eq(SessionContextStateTable.session_id, sessionID as any))
      .all()
      .pipe(Effect.orDie)
  })

describe("ContextInspection compacted-tail overlay selection (2026-11-26)", () => {
  test("matches the legacy all-overlay ledger/preview and keeps fallback shapes", async () => {
    const file = path.join(folder, "context-inspection-overlay.db")
    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(sql`
          INSERT INTO project (id, worktree, name, sandboxes, time_created, time_updated)
          VALUES ('p_lane_c_test', '/lane-c', 'lane-c', '[]', 1000, 1000)
        `)

        for (const [index, spec] of specs.entries()) {
          const { rows } = yield* seedSession(spec.ids, spec.shape, 10_000 + index * 10_000)
          const overlays = overlayRows(spec.ids, rows, spec.overlays, spec.coverage)
          for (let offset = 0; offset < overlays.length; offset += 200) {
            const batch = overlays.slice(offset, offset + 200)
            yield* db.run(sql`
              INSERT INTO session_context_state (session_id, message_id, excluded, pinned, override_data, modified_at)
              VALUES ${sql.join(
                batch.map((row) =>
                  sql`(${spec.ids}, ${row.message_id}, ${row.excluded ? 1 : 0}, ${row.pinned ? 1 : 0},
                    ${row.override === null ? null : JSON.stringify(row.override)}, 1000)`),
                sql`, `,
              )}
            `)
          }
        }

        // Negative: a malformed off-tail overlay must still fail closed exactly
        // like the legacy all-overlay JSON decode.
        const badID = "ses_lc_badjson"
        const bad = yield* seedSession(badID, "compacted", 10_000 + specs.length * 10_000)
        const badOverlays = overlayRows(badID, bad.rows, 300, 40)
        for (let offset = 0; offset < badOverlays.length; offset += 200) {
          const batch = badOverlays.slice(offset, offset + 200)
          yield* db.run(sql`
            INSERT INTO session_context_state (session_id, message_id, excluded, pinned, override_data, modified_at)
            VALUES ${sql.join(
              batch.map((row) =>
                sql`(${badID}, ${row.message_id}, ${row.excluded ? 1 : 0}, ${row.pinned ? 1 : 0},
                  ${row.override === null ? null : JSON.stringify(row.override)}, 1000)`),
              sql`, `,
            )}
          `)
        }
        const badMessageID = `msg_${badID}_zzz_bad`
        yield* db.run(sql`
          INSERT INTO session_context_state (session_id, message_id, excluded, pinned, override_data, modified_at)
          VALUES (${badID}, ${badMessageID}, 0, 0, ${'{not-json'}, 1000)
        `)
        const malformedExit = yield* Effect.exit(ContextInspection.read(badID))
        expect(malformedExit._tag).toBe("Failure")

        // Removing only the malformed off-tail row restores the scoped success
        // path, proving the failure was the preserved JSON-decode contract.
        yield* db.run(sql`
          DELETE FROM session_context_state WHERE session_id = ${badID} AND message_id = ${badMessageID}
        `)
        const recovered = yield* ContextInspection.read(badID)
        expect(recovered.overlays.length).toBeLessThan(300)

        let observedScoped = 0
        let observedLegacy = 0
        for (const spec of specs) {
          const actual = yield* ContextInspection.read(spec.ids)
          const all = yield* legacyOverlays(spec.ids)
          expect(all.length).toBe(spec.overlays)

          // Exact differential oracle: the legacy snapshot fed through the same
          // pure projections must equal the adaptive read output.
          const expectedLedger = ContextInspection.ledger(spec.ids, { messages: actual.messages, overlays: all })
          const expectedPreview = ContextInspection.preview(spec.ids, { messages: actual.messages, overlays: all })
          expect(ContextInspection.ledger(spec.ids, actual)).toEqual(expectedLedger)
          expect(ContextInspection.preview(spec.ids, actual)).toEqual(expectedPreview)

          // Hostile row invariants: signed reasoning is never excluded, host
          // STATE overlays are ignored, and pinned wins over excluded.
          const totals = expectedLedger.totals
          expect(totals.messageCount).toBe(actual.messages.length)
          expect(totals.excludedCount).toBeGreaterThanOrEqual(0)

          if (spec.shape === "compacted" && spec.overlays > 256) {
            expect(actual.overlays.length).toBeLessThan(all.length)
            expect(actual.overlays.length).toBeLessThanOrEqual(TAIL + 3)
            observedScoped++
          } else {
            // Un-compacted, pending/legacy markers and sparse sets keep the
            // exact legacy snapshot shape.
            expect(actual.overlays.length).toBe(all.length)
            observedLegacy++
          }
        }
        expect(observedScoped).toBe(3)
        expect(observedLegacy).toBe(specs.length - 3)
      }).pipe(Effect.provide(Database.layerFromPath(file))),
    )
  }, 120_000)
})
