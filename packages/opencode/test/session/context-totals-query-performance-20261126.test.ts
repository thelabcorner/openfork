/**
 * Exact differential regression for the Context totals aggregate optimization
 * (2026-11-26, independent Lane A).
 *
 * The production aggregate now:
 *  - materializes one provenance decision per message instead of re-parsing
 *    `message.data` JSON for every joined part;
 *  - resolves the per-message `session_context_state` overlay before the part
 *    loop (the two LEFT JOINs are independent);
 *  - evaluates the override partID extraction once per part via COALESCE.
 *
 * Measured on a disposable 20k-message / 59.9k-part WAL fixture: 24.3% lower
 * median and 27.8% lower p95 for the aggregate. This test is the semantic
 * guard: the optimized query must produce exactly the legacy six scalars for
 * every legacy/opaque/override/state case, and must still fail closed where
 * the public read opts out.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { SessionTurnProvenance } from "@opencode-ai/schema/session-turn-provenance"
import { readChronologicalTotals, readTotals } from "@/session/context/totals"

const scratchRoot = path.join(
  import.meta.dir,
  "..",
  "..",
  "node_modules",
  ".cache",
  "openfork-performance",
  "new-independent-20261126",
  "lane-a",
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

const stateSources = Object.entries(SessionTurnProvenance.policies)
  .filter(([, policy]) => policy.owner === "host" && policy.lineage === "state")
  .map(([source]) => source)
const stateList = sql.join(stateSources.map((source) => sql`${source}`), sql`, `)

/** Pre-optimization aggregate, retained verbatim as the differential oracle. */
function legacyTotalsSql(sessionID: string) {
  return sql`
    WITH per_message AS (
      SELECT
        m.id,
        4 + COALESCE(SUM(p.context_tokens), 0) AS tokens,
        MAX(CASE WHEN p.context_signed = 1 THEN 1 ELSE 0 END) AS signed,
        MAX(CASE WHEN p.context_kind IN ('text','reasoning')
          AND (json_extract(s.override_data, '$.partID') IS NULL
            OR p.id = json_extract(s.override_data, '$.partID'))
          THEN 1 ELSE 0 END) AS edit_target,
        MAX(CASE WHEN p.context_kind = 'tool' AND p.context_status = 'completed'
          AND p.id = json_extract(s.override_data, '$.partID')
          THEN 1 ELSE 0 END) AS collapse_target,
        COALESCE(s.excluded, 0) AS requested_excluded,
        COALESCE(s.pinned, 0) AS requested_pinned,
        json_type(s.override_data, '$.text') AS override_text_type,
        json_extract(s.override_data, '$.collapsed') AS override_collapsed,
        CASE WHEN json_extract(m.data, '$.provenance.owner') = 'host'
          AND json_extract(m.data, '$.provenance.source') IN (${stateList})
          THEN 1 ELSE 0 END AS state_owned
      FROM message m
      LEFT JOIN part p ON p.message_id = m.id
      LEFT JOIN session_context_state s ON s.session_id = m.session_id AND s.message_id = m.id
      WHERE m.session_id = ${sessionID}
      GROUP BY m.id
    ), decisions AS (
      SELECT *,
        CASE WHEN state_owned = 0 AND requested_excluded = 1
          AND requested_pinned = 0 AND COALESCE(signed, 0) = 0
          THEN 1 ELSE 0 END AS excluded,
        CASE WHEN state_owned = 0 AND requested_pinned = 1 THEN 1 ELSE 0 END AS pinned
      FROM per_message
    )
    SELECT
      COUNT(*) AS messageCount,
      COALESCE(SUM(excluded), 0) AS excludedCount,
      COALESCE(SUM(pinned), 0) AS pinnedCount,
      COALESCE(SUM(CASE WHEN state_owned = 0 AND excluded = 0
        AND ((override_text_type IS NOT NULL AND override_text_type <> 'null'
          AND COALESCE(signed, 0) = 0 AND COALESCE(edit_target, 0) = 1)
          OR (override_collapsed = 1 AND COALESCE(collapse_target, 0) = 1))
        THEN 1 ELSE 0 END), 0) AS editedCount,
      COALESCE(SUM(CASE WHEN excluded = 0 THEN tokens ELSE 0 END), 0) AS estimatedTokens,
      COALESCE(SUM(CASE WHEN excluded = 1 THEN tokens ELSE 0 END), 0) AS estimatedTokensExcluded
    FROM decisions
  `
}

const normalize = (row: Record<string, unknown>) => ({
  messageCount: Number(row.messageCount),
  excludedCount: Number(row.excludedCount),
  pinnedCount: Number(row.pinnedCount),
  editedCount: Number(row.editedCount),
  estimatedTokens: Number(row.estimatedTokens),
  estimatedTokensExcluded: Number(row.estimatedTokensExcluded),
})

type PartSpec = {
  id: string
  kind: "text" | "reasoning" | "tool"
  tokens: number
  signed?: boolean
  status?: string
  opaque?: boolean
  compaction?: boolean
}

type MessageSpec = {
  id: string
  role: "user" | "assistant"
  stateOwned?: boolean
  parts: PartSpec[]
  state?: {
    excluded?: boolean
    pinned?: boolean
    override?: Record<string, unknown> | null
  }
}

describe("Context totals query differential (2026-11-26)", () => {
  test("optimized aggregate matches the legacy six scalars across edge cases", async () => {
    const file = path.join(folder, "context-totals-diff.db")
    const valid = "ses_totals_diff_valid"
    const project = "p_totals_diff"

    const messages: MessageSpec[] = [
      { id: "msg_v_plain_user", role: "user", parts: [{ id: "prt_v_pu_t", kind: "text", tokens: 10 }] },
      {
        id: "msg_v_plain_assistant",
        role: "assistant",
        parts: [
          { id: "prt_v_pa_t", kind: "text", tokens: 5 },
          { id: "prt_v_pa_r", kind: "reasoning", tokens: 3 },
          { id: "prt_v_pa_x", kind: "tool", tokens: 7, status: "completed" },
        ],
      },
      {
        id: "msg_v_excluded",
        role: "user",
        parts: [{ id: "prt_v_ex_t", kind: "text", tokens: 20 }],
        state: { excluded: true },
      },
      {
        id: "msg_v_pinned",
        role: "user",
        parts: [{ id: "prt_v_pin_t", kind: "text", tokens: 4 }],
        state: { pinned: true },
      },
      {
        id: "msg_v_edited_text",
        role: "assistant",
        parts: [
          { id: "prt_v_edit_t", kind: "text", tokens: 6 },
          { id: "prt_v_edit_x", kind: "tool", tokens: 9, status: "completed" },
        ],
        state: { override: { text: "edited", partID: "prt_v_edit_t" } },
      },
      {
        id: "msg_v_edited_any",
        role: "assistant",
        parts: [{ id: "prt_v_any_t", kind: "text", tokens: 2 }],
        state: { override: { text: "edited" } },
      },
      {
        id: "msg_v_collapsed",
        role: "assistant",
        parts: [{ id: "prt_v_col_x", kind: "tool", tokens: 11, status: "completed" }],
        state: { override: { collapsed: true, partID: "prt_v_col_x" } },
      },
      {
        id: "msg_v_signed_excluded",
        role: "assistant",
        parts: [{ id: "prt_v_se_t", kind: "text", tokens: 13, signed: true }],
        state: { excluded: true },
      },
      {
        id: "msg_v_signed_edited",
        role: "assistant",
        parts: [{ id: "prt_v_sed_t", kind: "text", tokens: 15, signed: true }],
        state: { override: { text: "edited", partID: "prt_v_sed_t" } },
      },
      { id: "msg_v_no_parts", role: "user", parts: [] },
      {
        id: "msg_v_host_state_excluded",
        role: "user",
        stateOwned: true,
        parts: [{ id: "prt_v_hse_t", kind: "text", tokens: 8 }],
        state: { excluded: true },
      },
      {
        id: "msg_v_host_state_pinned",
        role: "user",
        stateOwned: true,
        parts: [{ id: "prt_v_hsp_t", kind: "text", tokens: 3 }],
        state: { pinned: true },
      },
      {
        id: "msg_v_host_state_edited",
        role: "user",
        stateOwned: true,
        parts: [{ id: "prt_v_hsd_t", kind: "text", tokens: 9 }],
        state: { override: { text: "edited", partID: "prt_v_hsd_t" } },
      },
      {
        id: "msg_v_nonmatching_override",
        role: "user",
        parts: [{ id: "prt_v_nm_t", kind: "text", tokens: 4 }],
        state: { override: { text: "edited", partID: "prt_does_not_exist" } },
      },
      {
        id: "msg_v_json_null_override",
        role: "user",
        parts: [{ id: "prt_v_jn_t", kind: "text", tokens: 5 }],
        state: { override: { text: null, partID: "prt_v_jn_t" } },
      },
      {
        id: "msg_v_null_partid_text",
        role: "user",
        parts: [{ id: "prt_v_np_t", kind: "text", tokens: 7 }],
        state: { override: { text: "edited", partID: null } },
      },
      {
        id: "msg_v_multi_signed",
        role: "assistant",
        parts: [
          { id: "prt_v_ms_t", kind: "text", tokens: 2, signed: true },
          { id: "prt_v_ms_r", kind: "reasoning", tokens: 3 },
          { id: "prt_v_ms_x", kind: "tool", tokens: 4, status: "completed" },
        ],
      },
      {
        id: "msg_v_opaque_part",
        role: "user",
        parts: [{ id: "prt_v_op_t", kind: "text", tokens: 6, opaque: true }],
      },
      {
        id: "msg_v_collapsed_nonmatching",
        role: "assistant",
        parts: [{ id: "prt_v_cnm_x", kind: "tool", tokens: 5, status: "completed" }],
        state: { override: { collapsed: true, partID: "prt_other" } },
      },
    ]

    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const time = 1_000
        yield* db.run(sql`
          INSERT INTO project (id, worktree, name, sandboxes, time_created, time_updated)
          VALUES (${project}, '/totals-diff', 'totals-diff', '[]', ${time}, ${time})
        `)

        const sessionRows = [valid, "ses_totals_diff_v0", "ses_totals_diff_kind", "ses_totals_diff_negative",
          "ses_totals_diff_opaque_msg", "ses_totals_diff_opaque_part", "ses_totals_diff_compaction"]
        yield* db.run(sql`
          INSERT INTO session (id, project_id, directory, slug, title, version, time_created, time_updated)
          VALUES ${sql.join(sessionRows.map((id) => sql`
            (${id}, ${project}, '/totals-diff', ${id}, ${id}, '1', ${time}, ${time})
          `), sql`, `)}
        `)

        const messageRows = messages.map((message, index) => {
          const data: Record<string, unknown> = {
            id: message.id,
            sessionID: valid,
            role: message.role,
            time: { created: time + index },
          }
          if (message.stateOwned) data.provenance = { owner: "host", source: "goal.spec" }
          return sql`(${message.id}, ${valid}, ${time + index}, ${time + index}, ${JSON.stringify(data)})`
        })
        yield* db.run(sql`
          INSERT INTO message (id, session_id, time_created, time_updated, data)
          VALUES ${sql.join(messageRows, sql`, `)}
        `)

        const partRows = messages.flatMap((message, index) =>
          message.parts.map((part, partIndex) => sql`
            (${part.id}, ${message.id}, ${valid}, ${time + index}, ${time + index + partIndex},
              ${JSON.stringify({ type: part.kind, text: `${part.id}` })},
              1, ${part.kind}, ${part.tokens}, ${part.signed ? 1 : 0}, ${part.status ?? null},
              ${part.opaque ? 1 : 0}, ${part.compaction ? 1 : 0})
          `),
        )
        if (partRows.length > 0) {
          yield* db.run(sql`
            INSERT INTO part (id, message_id, session_id, time_created, time_updated, data,
              context_projection_version, context_kind, context_tokens, context_signed, context_status,
              context_opaque, context_compaction)
            VALUES ${sql.join(partRows, sql`, `)}
          `)
        }

        const stateRows = messages.flatMap((message, index) => {
          if (!message.state) return []
          return [sql`
            (${valid}, ${message.id}, ${message.state.excluded ? 1 : 0}, ${message.state.pinned ? 1 : 0},
              ${message.state.override === undefined ? null : JSON.stringify(message.state.override)},
              ${time + index})
          `]
        })
        if (stateRows.length > 0) {
          yield* db.run(sql`
            INSERT INTO session_context_state (session_id, message_id, excluded, pinned, override_data, modified_at)
            VALUES ${sql.join(stateRows, sql`, `)}
          `)
        }

        // Unsupported/opaque fixtures: each must fail closed.
        const negative = [
          { session: "ses_totals_diff_v0", version: 0, kind: "text", tokens: 1, opaqueMessage: 0 },
          { session: "ses_totals_diff_kind", version: 1, kind: null, tokens: 1, opaqueMessage: 0 },
          { session: "ses_totals_diff_negative", version: 1, kind: "text", tokens: -1, opaqueMessage: 0 },
          { session: "ses_totals_diff_opaque_msg", version: 1, kind: "text", tokens: 1, opaqueMessage: 1 },
          { session: "ses_totals_diff_opaque_part", version: 1, kind: "text", tokens: 6, opaqueMessage: 0 },
        ]
        for (const item of negative) {
          const messageID = `${item.session}_msg`
          const partID = `${item.session}_prt`
          yield* db.run(sql`
            INSERT INTO message (id, session_id, time_created, time_updated, data, context_opaque)
            VALUES (${messageID}, ${item.session}, ${time}, ${time},
              ${JSON.stringify({ id: messageID, sessionID: item.session, role: "user", time: { created: time } })},
              ${item.opaqueMessage})
          `)
          yield* db.run(sql`
            INSERT INTO part (id, message_id, session_id, time_created, time_updated, data,
              context_projection_version, context_kind, context_tokens)
            VALUES (${partID}, ${messageID}, ${item.session}, ${time}, ${time},
              ${JSON.stringify({ type: "text", text: partID })},
              ${item.version}, ${item.kind}, ${item.tokens})
          `)
        }

        // Compaction is a public-read opt-out, even though the physical part facts exist.
        yield* db.run(sql`
          INSERT INTO message (id, session_id, time_created, time_updated, data)
          VALUES ('ses_totals_diff_compaction_msg', 'ses_totals_diff_compaction', ${time}, ${time},
            ${JSON.stringify({ id: "ses_totals_diff_compaction_msg", sessionID: "ses_totals_diff_compaction", role: "user", time: { created: time } })})
        `)
        yield* db.run(sql`
          INSERT INTO part (id, message_id, session_id, time_created, time_updated, data,
            context_projection_version, context_kind, context_tokens, context_compaction)
          VALUES ('ses_totals_diff_compaction_prt', 'ses_totals_diff_compaction_msg', 'ses_totals_diff_compaction',
            ${time}, ${time}, ${JSON.stringify({ type: "compaction" })}, 1, 'compaction', 4, 1)
        `)

        const legacyRow = yield* db.get<Record<string, unknown>>(legacyTotalsSql(valid)).pipe(Effect.orDie)
        if (!legacyRow) throw new Error("legacy totals oracle returned no row")
        const legacy = legacyRow
        const optimized = yield* readChronologicalTotals(valid, db)
        expect(optimized).toBeDefined()
        expect(Object.keys(optimized!).sort()).toEqual([
          "editedCount",
          "estimatedTokens",
          "estimatedTokensExcluded",
          "excludedCount",
          "messageCount",
          "pinnedCount",
        ])
        expect(optimized).toEqual(normalize(legacy))
        // Named invariants: host STATE overlays cannot exclude/pin/edit, and
        // signed parts suppress both exclusion and edit counting.
        expect(optimized).toEqual({
          messageCount: 19,
          excludedCount: 1,
          pinnedCount: 1,
          editedCount: 4,
          estimatedTokens: 213,
          estimatedTokensExcluded: 24,
        })

        for (const session of ["ses_totals_diff_v0", "ses_totals_diff_kind", "ses_totals_diff_negative",
          "ses_totals_diff_opaque_msg"]) {
          expect(yield* readChronologicalTotals(session, db)).toBeUndefined()
        }
        // A part-level OPCL reference is safe when v1 producer facts are intact.
        expect(yield* readChronologicalTotals("ses_totals_diff_opaque_part", db)).toEqual({
          messageCount: 1,
          excludedCount: 0,
          pinnedCount: 0,
          editedCount: 0,
          estimatedTokens: 10,
          estimatedTokensExcluded: 0,
        })
        // Historical SQLite text primary keys can contain NULL. If this schema
        // still permits one, prove the optimized aggregate keeps the legacy
        // NULL-sensitive override predicate: a NULL part id must NOT match a
        // non-null override partID (COALESCE(p.id = ..., 1) would match it).
        const partInfo = yield* db.all<{ name: string; notnull: number }>(sql`PRAGMA table_info(part)`)
        const idNotNull = partInfo.find((column) => column.name === "id")?.notnull === 1
        if (!idNotNull) {
          const nullSession = "ses_totals_diff_null_part"
          const nullMessage = "msg_null_part"
          yield* db.run(sql`
            INSERT INTO session (id, project_id, directory, slug, title, version, time_created, time_updated)
            VALUES (${nullSession}, ${project}, '/totals-diff', ${nullSession}, ${nullSession}, '1', ${time}, ${time})
          `)
          yield* db.run(sql`
            INSERT INTO message (id, session_id, time_created, time_updated, data)
            VALUES (${nullMessage}, ${nullSession}, ${time}, ${time},
              ${JSON.stringify({ id: nullMessage, sessionID: nullSession, role: "user", time: { created: time } })})
          `)
          yield* db.run(sql`
            INSERT INTO part (id, message_id, session_id, time_created, time_updated, data,
              context_projection_version, context_kind, context_tokens)
            VALUES (NULL, ${nullMessage}, ${nullSession}, ${time}, ${time},
              ${JSON.stringify({ type: "text", text: "null-id" })}, 1, 'text', 5)
          `)
          yield* db.run(sql`
            INSERT INTO session_context_state (session_id, message_id, excluded, pinned, override_data, modified_at)
            VALUES (${nullSession}, ${nullMessage}, 0, 0,
              ${JSON.stringify({ text: "edited", partID: "prt_missing_target" })}, ${time})
          `)
          const nullLegacy = yield* db.get<Record<string, unknown>>(legacyTotalsSql(nullSession)).pipe(Effect.orDie)
          if (!nullLegacy) throw new Error("legacy null-part oracle returned no row")
          const nullOptimized = yield* readChronologicalTotals(nullSession, db)
          expect(nullOptimized).toEqual(normalize(nullLegacy))
          expect(nullOptimized).toEqual({
            messageCount: 1,
            excludedCount: 0,
            pinnedCount: 0,
            editedCount: 0,
            estimatedTokens: 9,
            estimatedTokensExcluded: 0,
          })
        }

        // The public read still opts out of any compaction-reordered history.
        expect(yield* readTotals("ses_totals_diff_compaction")).toEqual({ revision: -1, totals: undefined })

        // Concurrent/out-of-band write invalidates the persistent scan reader
        // via PRAGMA data_version while the event revision stays unchanged.
        const before = yield* readTotals(valid)
        yield* db.run(sql`UPDATE part SET context_tokens = 30 WHERE id = 'prt_v_pu_t'`)
        const after = yield* readTotals(valid)
        expect(after.revision).toBe(before.revision)
        expect(after.totals?.estimatedTokens).toBe(before.totals!.estimatedTokens + 20)
        const legacyAfterRow = yield* db.get<Record<string, unknown>>(legacyTotalsSql(valid)).pipe(Effect.orDie)
        if (!legacyAfterRow) throw new Error("legacy totals oracle returned no row after update")
        expect(after.totals).toEqual(normalize(legacyAfterRow))
      }).pipe(Effect.provide(Database.layerFromPath(file))),
    )
  }, 60_000)
})
