/**
 * Shared pure compaction-admission rule and read-side admitted-boundary lookup.
 *
 * The admission rule is the single authoritative expression of "is this
 * marker/summary pair a completed, admitted V1 compaction checkpoint" used by
 * the production selector (MessageV2.filterCompacted / completedCompactions via
 * hasUsableCompactionCheckpoint) and by read-side boundary reconstruction.
 * Pending, errored, partial, mismatched or incompatible summaries never define
 * a boundary and never conceal older durable history.
 */
export * as CompactionAdmission from "./compaction-admission"

import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "../database/database"
import { SessionSchema } from "./schema"
import { SessionSearch } from "./search"

export type SummaryAdmissionInfo = {
  readonly summary?: boolean
  readonly finish?: string | null
  readonly error?: unknown
}

export type SummaryAdmissionPart = {
  readonly type: string
  readonly ignored?: boolean
  readonly text?: string | null
}

/**
 * Pure admission predicate for a candidate summary assistant message. A
 * provider's nonempty finish flag does not prove a usable checkpoint: a
 * partial/tool-call/error finish must never hide durable history. Intentionally
 * no Markdown-template requirement (V1 permits custom compaction prompts).
 */
export function hasUsableSummary(input: {
  readonly info: SummaryAdmissionInfo
  readonly parts: readonly SummaryAdmissionPart[]
}): boolean {
  return (
    input.info.summary === true &&
    (input.info.finish === "stop" || input.info.finish === "end_turn") &&
    !input.info.error &&
    !input.parts.some((part) => part.type === "tool" || part.type === "file") &&
    input.parts.some(
      (part) => part.type === "text" && part.ignored !== true && typeof part.text === "string" && part.text.trim().length > 0,
    )
  )
}

export type AdmittedBoundary = {
  /** The compaction marker user message; "before" means strictly before this tuple. */
  readonly messageID: string
  readonly createdAt: number
  /** The admitted summary assistant message promoted by the marker. */
  readonly checkpointMessageID: string
}

type MarkerRow = {
  readonly marker_id: string
  readonly marker_time: number
  readonly pending: number | boolean | null
  readonly checkpoint_id: string | null
}

type SummaryRow = {
  readonly id: string
  readonly summary: number | boolean | null
  readonly finish: string | null
  readonly error: string | null
}

type SummaryPartRow = {
  readonly type: string | null
  readonly ignored: number | boolean | null
  readonly text: string | null
}

type MarkerCandidate = MarkerRow

const markerRows = (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  projected: boolean,
) =>
  db
    .all<MarkerRow>(sql`
      SELECT
        m.id AS marker_id,
        m.time_created AS marker_time,
        json_extract(p.data, '$.pending') AS pending,
        json_extract(p.data, '$.checkpoint_message_id') AS checkpoint_id
      FROM part p
      JOIN message m ON m.id = p.message_id
      WHERE p.session_id = ${String(sessionID)}
        ${
          projected
            ? sql`AND p.context_compaction = 1
                  AND json_extract(p.data, '$.type') = 'compaction'`
            // Legacy/unflagged population. Deliberately NO byte-substring
            // prefilter: JSON permits escaped spellings (e.g.
            // "\\u0063ompaction") that still decode to 'compaction', so a
            // substring gate would silently drop legitimate legacy markers.
            // This is the honest O(session parts) fallback required while
            // projection coverage is uncertified; opaque/non-JSON data yields
            // NULL from json_extract and is skipped safely.
            : sql`AND p.context_compaction = 0
                  AND json_extract(p.data, '$.type') = 'compaction'`
        }
      ORDER BY m.time_created DESC, m.id DESC
    `)
    .pipe(
      Effect.mapError(() => new SessionSearch.SearchError({ message: "Compaction boundary lookup could not be executed" })),
    )

const admitFrom = (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  markers: readonly MarkerCandidate[],
): Effect.Effect<AdmittedBoundary | undefined, SessionSearch.SearchError> =>
  Effect.gen(function* () {
    for (const marker of markers) {
      const pending = marker.pending === true || marker.pending === 1
      if (pending) continue
      const summaries = yield* db
        .all<SummaryRow>(sql`
          SELECT
            m.id AS id,
            json_extract(m.data, '$.summary') AS summary,
            json_extract(m.data, '$.finish') AS finish,
            json_extract(m.data, '$.error') AS error
          FROM message m
          WHERE m.session_id = ${String(sessionID)}
            AND json_extract(m.data, '$.role') = 'assistant'
            AND json_extract(m.data, '$.parentID') = ${marker.marker_id}
        `)
        .pipe(
          Effect.mapError(() => new SessionSearch.SearchError({ message: "Compaction boundary lookup could not be executed" })),
        )
      for (const summary of summaries) {
        // The marker must reference this exact candidate when it names one;
        // an unpaired stale candidate is never promoted in place of it.
        if (marker.checkpoint_id && marker.checkpoint_id !== summary.id) continue
        const parts = yield* db
          .all<SummaryPartRow>(sql`
            SELECT
              json_extract(data, '$.type') AS type,
              json_extract(data, '$.ignored') AS ignored,
              json_extract(data, '$.text') AS text
            FROM part
            WHERE session_id = ${String(sessionID)}
              AND message_id = ${summary.id}
          `)
          .pipe(
            Effect.mapError(() => new SessionSearch.SearchError({ message: "Compaction boundary lookup could not be executed" })),
          )
        const admitted = hasUsableSummary({
          info: {
            summary: summary.summary === true || summary.summary === 1,
            finish: summary.finish,
            error: summary.error === null ? undefined : summary.error,
          },
          parts: parts.map((part) => ({
            type: part.type ?? "unknown",
            ignored: part.ignored === true || part.ignored === 1,
            text: part.text,
          })),
        })
        if (!admitted) continue
        return {
          messageID: marker.marker_id,
          createdAt: marker.marker_time,
          checkpointMessageID: summary.id,
        } satisfies AdmittedBoundary
      }
    }
    return undefined
  })

/**
 * Read-side reconstruction of the newest ADMITTED compaction boundary from
 * durable producer evidence, using the same admission rule as production.
 * A speculative/pending/failed candidate is never a boundary. Returns
 * undefined when the Session has no admitted compaction checkpoint.
 *
 * The result is the MAX admitted boundary by (time_created, id) across BOTH
 * populations: producer-flagged markers (`part.context_compaction = 1`, served
 * by the partial index at ~0.07 ms for 50k parts) and legacy/unflagged markers.
 * Projected-first early return is intentionally NOT used: in a partially
 * backfilled or imported database a newer unflagged admitted checkpoint can
 * coexist with an older flagged one, and returning early would hide the true
 * newest boundary and mis-scope recall/effective context.
 *
 * Coverage caveat, stated rather than hidden: without a certified completeness
 * watermark or a completed resumable backfill of the legacy population, the
 * legacy marker scan remains O(session parts) (JSON semantics are evaluated per
 * unflagged row; no substring prefilter is used because escaped JSON spellings
 * are legitimate). The partial index improves the flagged population only; it
 * is not proof of historical completeness or universal O(1).
 */
export const latestAdmittedBoundary = Effect.fn("CompactionAdmission.latestAdmittedBoundary")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const projected = yield* markerRows(db, sessionID, true)
  const legacy = yield* markerRows(db, sessionID, false)
  const merged = [...projected, ...legacy].sort((a, b) => {
    if (b.marker_time !== a.marker_time) return b.marker_time - a.marker_time
    // DESC text order, matching the SQL ORDER BY (ULID/ASCII ids).
    return a.marker_id < b.marker_id ? 1 : a.marker_id > b.marker_id ? -1 : 0
  })
  return yield* admitFrom(db, sessionID, merged)
})
