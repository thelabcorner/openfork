export * as SessionRecall from "./recall"

import { createHash } from "node:crypto"
import { Effect } from "effect"
import { and, eq, sql } from "drizzle-orm"
import { Database } from "../database/database"
import { ProjectV2 } from "../project"
import { CompactionAdmission } from "./compaction-admission"
import { SessionSchema } from "./schema"
import { MessageTable, SessionTable } from "./sql"
import { SessionSearch } from "./search"
import { snippet } from "./search-text"

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

export interface RecallInput extends SessionSearch.SearchScopeInput {
  readonly query?: string
  readonly tool?: string
  readonly limit?: number
  /** recent is used by conversational recall surfaces; relevance preserves historical BM25 behavior. */
  readonly ranking?: SessionSearch.SearchRanking
  /**
   * M1 recovery contract. Without a mode the legacy behavior is unchanged.
   * Mode-bearing calls require an exact sessionID and return unified `hits`
   * with source-fidelity labels. `search` is term/tool evidence (query or tool
   * required); `recent` is bounded chronology navigation; `precompaction`
   * scopes evidence strictly before the chosen checkpoint boundary.
   */
  readonly mode?: RecallMode
  /**
   * Explicit compaction boundary (immutable message ID) for `precompaction`
   * and an optional hard bound for `search`. The latest-admitted default is
   * supplied by the M3 compaction view; M1 requires the explicit selector.
   */
  readonly checkpointMessageID?: string
  /**
   * Deterministic chronology cursor from a previous `recent`/`precompaction`
   * listing page. It is a sort anchor only - never an authorization token; the
   * exact sessionID and scope are revalidated on every page.
   */
  readonly cursor?: string
}

export interface ToolMatch {
  readonly source: "v1_part" | "v2_message"
  readonly sessionID: SessionSchema.ID
  readonly messageID: string
  readonly partID?: string
  readonly sessionTitle: string
  readonly directory: string
  readonly projectID: ProjectV2.ID
  readonly time: { readonly created: number }
  readonly tool: string
  readonly snippet: string
  readonly matchedTerms: readonly string[]
}

export interface Coverage {
  readonly v1PartIndexReady: boolean
  readonly v2MessageIndexReady: boolean
  /** Historical V2 rows have been reprojected with the current tool-name marker extractor. */
  readonly v2ToolIndexReady: boolean
  readonly v1ToolRecallReady: boolean
  readonly v2ToolRecallReady: boolean
  /** More exact sidecar rows matched than the requested presentation limit. */
  readonly toolResultsTruncated: boolean
  readonly complete: boolean
}

export interface RecallResult {
  readonly titleMatches: SessionSchema.Info[]
  readonly messageMatches: SessionSearch.SearchMessageMatch[]
  readonly partMatches: SessionSearch.SearchPartMatch[]
  readonly toolMatches: ToolMatch[]
  /**
   * Unified evidence rows for mode-bearing calls (AC-03). Every hit carries its
   * source locator, provenance, fidelity label and checkpoint relationship.
   * Legacy (no-mode) calls return an empty array and keep their channel shape.
   */
  readonly hits: readonly RecallHit[]
  /** Deterministic continuation anchor for chronology listings; absent otherwise. */
  readonly nextCursor?: string
  /**
   * Internal per-hit chronology anchors. Adapters may shorten an oversized
   * projection and must resume after the LAST DELIVERED hit, not the full SQL
   * window. These are generated against the resolved checkpoint in Core.
   */
  readonly continuationCursors?: readonly string[]
  readonly coverage: Coverage
}

type DatabaseService = Database.Interface["db"]

type ToolProjectionRow = {
  readonly source: "v1_part" | "v2_message"
  readonly message_id: string
  readonly part_id: string
  readonly session_id: string
  readonly time_created: number
  readonly search_text: string
  readonly tool: string
  readonly session_title: string
  readonly directory: string
  readonly project_id: string
}

function normalizeLimit(limit: number | undefined) {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)))
}

function searchToolProjection(
  db: DatabaseService,
  input: RecallInput & { readonly tool: string },
  limit: number,
  before?: { readonly createdAt: number; readonly messageID: string },
): Effect.Effect<{ readonly matches: ToolMatch[]; readonly truncated: boolean }, SessionSearch.SearchError> {
  return Effect.gen(function* () {
    const query = input.query?.trim()
    const terms = SessionSearch.matchTerms(query ?? "")
    const scope = SessionSearch.scopeConditions(input)
    const scopeClause = scope.length > 0 ? sql`AND ${sql.join(scope, sql` AND `)}` : sql``
    // Compaction boundary (precompaction mode): applied in SQL BEFORE ranking so
    // tool evidence outside the requested segment is never returned.
    const beforeClause = before
      ? sql`AND (t.time_created < ${before.createdAt} OR (t.time_created = ${before.createdAt} AND t.message_id < ${before.messageID}))`
      : sql``

    let rows: ToolProjectionRow[]
    if (query) {
      // Exact identity is relational (`t.tool = ?`). FTS owns only bounded
      // input/lineage text so tool-name tokens cannot create false matches or
      // distort relevance.
      const match = SessionSearch.matchQuery(query)
      if (!match) return { matches: [], truncated: false }
      const order = input.ranking === "recent"
        ? sql`t.time_created DESC, t.id DESC`
        : sql`rank`
      rows = yield* db
        .all<ToolProjectionRow>(sql`
          SELECT
            t.source,
            t.message_id,
            t.part_id,
            t.session_id,
            t.time_created,
            t.search_text,
            t.tool,
            s.title AS session_title,
            s.directory,
            s.project_id
          -- Query+tool must be text-selectivity-first. Without CROSS JOIN,
          -- SQLite may drive from (tool,time_created,id) to satisfy the recent
          -- ORDER BY and probe FTS once per tool call, which is pathological
          -- for rare terms. FTS narrows rowids first; the base-table rowid
          -- lookup then proves exact tool identity before the small result set
          -- is ranked by time or BM25.
          FROM session_tool_recall_fts
          CROSS JOIN session_tool_recall t NOT INDEXED
            ON t.id = session_tool_recall_fts.rowid
          JOIN ${SessionTable} s ON s.id = t.session_id
          WHERE session_tool_recall_fts MATCH ${match}
            AND t.tool = ${input.tool}
            ${scopeClause}
            ${beforeClause}
          ORDER BY ${order}
          LIMIT ${limit + 1}
        `)
        .pipe(
          Effect.mapError(
            () => new SessionSearch.SearchError({ message: "Exact tool-call projection search could not be executed" }),
          ),
        )
    } else {
      // Exact tool-only recall has two materially different access patterns.
      // Directory/workspace/parent scopes have selective Session indexes, so
      // drive from Session and probe the compact sidecar by Session + tool.
      // Project-only/global/prefix scopes can be broad; there the tool-time
      // index can stop immediately after the requested newest rows. An exact
      // sessionID is maximally selective and always drives Session-first.
      const sessionFirst = Boolean(input.directory || input.workspaceID || input.parentID || input.sessionID)
      const statement = sessionFirst
        ? sql`
            SELECT
              t.source,
              t.message_id,
              t.part_id,
              t.session_id,
              t.time_created,
              t.search_text,
              t.tool,
              s.title AS session_title,
              s.directory,
              s.project_id
            FROM ${SessionTable} s
            CROSS JOIN session_tool_recall t INDEXED BY session_tool_recall_session_tool_time_idx
            WHERE t.session_id = s.id
              AND t.tool = ${input.tool}
              ${scopeClause}
              ${beforeClause}
            ORDER BY t.time_created DESC, t.id DESC
            LIMIT ${limit + 1}
          `
        : sql`
            SELECT
              t.source,
              t.message_id,
              t.part_id,
              t.session_id,
              t.time_created,
              t.search_text,
              t.tool,
              s.title AS session_title,
              s.directory,
              s.project_id
            FROM session_tool_recall t INDEXED BY session_tool_recall_tool_time_idx
            JOIN ${SessionTable} s ON s.id = t.session_id
            WHERE t.tool = ${input.tool}
              ${scopeClause}
              ${beforeClause}
            ORDER BY t.time_created DESC, t.id DESC
            LIMIT ${limit + 1}
          `
      rows = yield* db.all<ToolProjectionRow>(statement).pipe(
        Effect.mapError(
          () => new SessionSearch.SearchError({ message: "Exact tool-call projection search could not be executed" }),
        ),
      )
    }

    return {
      matches: rows.slice(0, limit).map((row) => ({
        source: row.source,
        sessionID: SessionSchema.ID.make(row.session_id),
        messageID: row.message_id,
        partID: row.part_id,
        sessionTitle: row.session_title,
        directory: row.directory,
        projectID: ProjectV2.ID.make(row.project_id),
        time: { created: row.time_created },
        tool: row.tool,
        snippet: snippet(row.search_text, terms),
        matchedTerms: terms,
      })),
      truncated: rows.length > limit,
    }
  })
}

// ---------------------------------------------------------------------------
// M1 recovery contract: bounded chronology modes with deterministic cursors.
// Hits are always evidence projections (durable search_text), never claimed
// original bytes; original-source reads own fidelity "original" (M2).
// ---------------------------------------------------------------------------

export type RecallMode = "search" | "precompaction" | "recent"
export type RecallFidelity = "bounded-index-projection" | "excerpt"
export type CheckpointRelation = "before" | "retained" | "after" | "unknown"

export interface RecallHit {
  readonly sessionID: SessionSchema.ID
  readonly messageID: string
  readonly partID?: string
  readonly source: "v1-message" | "v1-part" | "current-message" | "current-part"
  /** Exact tool identity for tool-call evidence (the sidecar/part tool column, never inferred from text). */
  readonly tool?: string
  readonly provenance: "user" | "assistant" | "host-synthetic" | "compaction" | "tool" | "other"
  readonly createdAt: number
  readonly snippet: string
  readonly fidelity: RecallFidelity
  readonly matchedTerms: readonly string[]
  /** True when the hit text is the durable FTS-backed search projection. */
  readonly indexed: boolean
  /**
   * Relation to the chosen compaction boundary. M1 emits "before"/"unknown";
   * "retained" (inside effective context) is refined by the M3 compaction view.
   */
  readonly checkpointRelation: CheckpointRelation
}

const ModeDefaultLimit = 8
const ModeMaxLimit = 50
const CursorVersion = 1

type CursorState = {
  readonly v: number
  readonly f: string
  readonly t: number
  readonly i: string
  readonly p: string
}

type Boundary = {
  readonly createdAt: number
  readonly messageID: string
}

function cursorFingerprint(input: {
  readonly sessionID?: string
  readonly mode?: string
  readonly query?: string
  readonly tool?: string
  readonly checkpointMessageID?: string
}) {
  return createHash("sha256")
    .update([input.sessionID ?? "", input.mode ?? "", input.query ?? "", input.tool ?? "", input.checkpointMessageID ?? ""].join("|||"))
    .digest("hex")
    .slice(0, 16)
}

function encodeCursor(state: CursorState) {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url")
}

function decodeCursor(cursor: string): CursorState | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<CursorState>
    if (
      parsed.v !== CursorVersion ||
      typeof parsed.f !== "string" ||
      typeof parsed.t !== "number" ||
      !Number.isFinite(parsed.t) ||
      typeof parsed.i !== "string"
    ) {
      return undefined
    }
    return { v: parsed.v, f: parsed.f, t: parsed.t, i: parsed.i, p: typeof parsed.p === "string" ? parsed.p : "" }
  } catch {
    return undefined
  }
}

function normalizeModeLimit(limit: number | undefined) {
  if (limit === undefined || !Number.isFinite(limit)) return ModeDefaultLimit
  return Math.max(1, Math.min(ModeMaxLimit, Math.floor(limit)))
}

function resolveBoundary(
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  checkpointMessageID: string,
): Effect.Effect<Boundary, SessionSearch.SearchError> {
  return Effect.gen(function* () {
    const row = yield* db
      .select({ id: MessageTable.id, time: MessageTable.time_created })
      .from(MessageTable)
      .where(and(eq(MessageTable.session_id, sessionID as never), eq(MessageTable.id, checkpointMessageID as never)))
      .get()
      .pipe(Effect.orDie)
    if (!row) {
      return yield* new SessionSearch.SearchError({ message: "checkpointMessageID is not in the requested Session" })
    }
    return { createdAt: row.time, messageID: row.id }
  })
}

function deriveProvenance(
  role: string | null,
  partType: string | null,
  owner: string | null,
): RecallHit["provenance"] {
  if (partType === "tool") return "tool"
  if (partType === "compaction") return "compaction"
  if (owner === "host") return "host-synthetic"
  if (role === "assistant") return "assistant"
  if (role === "user") return "user"
  if (partType === "synthetic" || partType === "system") return "host-synthetic"
  return "other"
}

type ChronologyRow = {
  readonly source: string
  readonly part_id: string | null
  readonly message_id: string
  readonly created_at: number
  readonly text: string
  readonly role: string | null
  readonly part_type: string | null
  readonly owner: string | null
  readonly tool_name: string | null
}

function chronologyPage(
  db: DatabaseService,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly boundary?: Boundary
    readonly cursor?: CursorState
    readonly limit: number
    readonly relation: CheckpointRelation
    readonly terms: readonly string[]
    /** Exact tool identity filter (index-independent navigation). */
    readonly tool?: string
  },
): Effect.Effect<{ readonly hits: RecallHit[]; readonly more: boolean }, SessionSearch.SearchError> {
  return Effect.gen(function* () {
    const before = input.boundary
      ? sql`(x.created_at < ${input.boundary.createdAt} OR (x.created_at = ${input.boundary.createdAt} AND x.message_id < ${input.boundary.messageID}))`
      : sql`1`
    const cursor = input.cursor
      ? sql`(x.created_at < ${input.cursor.t} OR (x.created_at = ${input.cursor.t} AND (x.message_id < ${input.cursor.i} OR (x.message_id = ${input.cursor.i} AND COALESCE(x.part_id, '') < ${input.cursor.p}))))`
      : sql`1`
    // Exact tool identity filter: chronology navigation by tool call must not
    // depend on FTS/sidecar index coverage (the plan's index-independent
    // fallback). Current-host messages carry no tool identity and drop out.
    const v1Tool = input.tool ? sql`AND json_extract(p.data, '$.tool') = ${input.tool}` : sql``
    const v2Tool = input.tool ? sql`AND 0` : sql``
    // One bounded union over the two durable evidence stores, ordered by the
    // immutable (createdAt, messageID, partID) tuple. The tuple cursor is a
    // sort anchor only: rows are re-authorized by the sessionID predicate on
    // every page, and deleted anchor rows cannot corrupt resumption.
    const rows = yield* db
      .all<ChronologyRow>(sql`
        SELECT * FROM (
          SELECT
            'v1-part' AS source,
            p.id AS part_id,
            p.message_id AS message_id,
            p.time_created AS created_at,
            p.search_text AS text,
            json_extract(m.data, '$.role') AS role,
            json_extract(p.data, '$.type') AS part_type,
            json_extract(m.data, '$.provenance.owner') AS owner,
            json_extract(p.data, '$.tool') AS tool_name
          FROM part p
          JOIN message m ON m.id = p.message_id
          JOIN session s ON s.id = p.session_id
          WHERE s.id = ${String(input.sessionID)}
            AND p.search_text != ''
            ${v1Tool}
          UNION ALL
          SELECT
            'current-message' AS source,
            NULL AS part_id,
            m.id AS message_id,
            m.time_created AS created_at,
            m.search_text AS text,
            NULL AS role,
            m.type AS part_type,
            NULL AS owner,
            NULL AS tool_name
          FROM session_message m
          JOIN session s ON s.id = m.session_id
          WHERE s.id = ${String(input.sessionID)}
            AND m.search_text != ''
            ${v2Tool}
        ) AS x
        WHERE ${before} AND ${cursor}
        ORDER BY x.created_at DESC, x.message_id DESC, COALESCE(x.part_id, '') DESC
        LIMIT ${input.limit + 1}
      `)
      .pipe(
        Effect.mapError(
          () => new SessionSearch.SearchError({ message: "Session chronology listing could not be executed" }),
        ),
      )
    const more = rows.length > input.limit
    const selected = more ? rows.slice(0, input.limit) : rows
    const hits = selected.map(
      (row): RecallHit => ({
        sessionID: input.sessionID,
        messageID: row.message_id,
        ...(row.part_id ? { partID: row.part_id } : {}),
        ...(row.tool_name ? { tool: row.tool_name } : {}),
        source: row.source === "current-message" ? "current-message" : "v1-part",
        provenance: deriveProvenance(row.role, row.part_type, row.owner),
        createdAt: row.created_at,
        snippet: snippet(row.text, input.terms),
        fidelity: "bounded-index-projection",
        matchedTerms: input.terms,
        indexed: true,
        checkpointRelation: input.relation,
      }),
    )
    return { hits, more }
  })
}

function mapSearchHits(
  input: {
    readonly sessionID: SessionSchema.ID
    readonly relation: CheckpointRelation
    /** Exact tool identity filter; when set, non-matching evidence never becomes a hit. */
    readonly toolFilter?: string
  },
  broad: {
    readonly messageMatches: readonly SessionSearch.SearchMessageMatch[]
    readonly partMatches: readonly SessionSearch.SearchPartMatch[]
  },
  toolMatches: readonly ToolMatch[],
): RecallHit[] {
  const hits: RecallHit[] = []
  const seenParts = new Set<string>()
  for (const match of broad.partMatches) {
    if (input.toolFilter && match.tool !== input.toolFilter) continue
    if (match.partID) seenParts.add(match.messageID + " " + match.partID)
    hits.push({
      sessionID: match.sessionID,
      messageID: match.messageID,
      partID: match.partID,
      source: "v1-part",
      ...(match.tool ? { tool: match.tool } : {}),
      provenance: deriveProvenance(match.role, match.partType, null),
      createdAt: match.time.created,
      snippet: match.snippet,
      fidelity: "bounded-index-projection",
      matchedTerms: match.matchedTerms,
      indexed: true,
      checkpointRelation: input.relation,
    })
  }
  for (const match of broad.messageMatches) {
    // V1-origin message matches are projections of part rows already present
    // above; only current-host message rows add a distinct source locator.
    // Message-level rows carry no tool identity, so an exact tool filter
    // excludes them entirely.
    if (match.source === "v1-part") continue
    if (input.toolFilter) continue
    hits.push({
      sessionID: match.sessionID,
      messageID: String(match.messageID),
      source: match.source ?? "current-message",
      provenance: match.type === "assistant" ? "assistant" : match.type === "user" ? "user" : "host-synthetic",
      createdAt: match.time.created,
      snippet: match.snippet,
      fidelity: "bounded-index-projection",
      matchedTerms: match.matchedTerms,
      indexed: true,
      checkpointRelation: input.relation,
    })
  }
  for (const match of toolMatches) {
    if (match.partID && seenParts.has(match.messageID + " " + match.partID)) continue
    hits.push({
      sessionID: match.sessionID,
      messageID: match.messageID,
      ...(match.partID ? { partID: match.partID } : {}),
      source: match.source === "v2_message" ? "current-message" : "v1-part",
      tool: match.tool,
      provenance: "tool",
      createdAt: match.time.created,
      snippet: match.snippet,
      fidelity: "bounded-index-projection",
      matchedTerms: match.matchedTerms,
      indexed: true,
      checkpointRelation: input.relation,
    })
  }
  return hits
}

function recallModes(
  db: DatabaseService,
  input: RecallInput,
  mode: RecallMode,
): Effect.Effect<RecallResult, SessionSearch.SearchError> {
  return Effect.gen(function* () {
    const query = input.query?.trim()
    const tool = input.tool?.trim()
    const sessionID = input.sessionID
    if (!sessionID) {
      return yield* new SessionSearch.SearchError({ message: "session recall modes require an exact sessionID" })
    }
    if (mode === "search" && !query && !tool) {
      return yield* new SessionSearch.SearchError({ message: "search mode requires query or tool" })
    }
    if (mode !== "search" && query && mode === "recent") {
      return yield* new SessionSearch.SearchError({
        message: "recent mode is a chronology listing; use search mode for term queries",
      })
    }
    if (mode === "recent" && input.checkpointMessageID) {
      return yield* new SessionSearch.SearchError({ message: "checkpointMessageID is only valid in precompaction or search modes" })
    }

    // Boundary resolution: an explicit selector must name a message in this
    // Session; otherwise precompaction defaults to the NEWEST ADMITTED
    // checkpoint reconstructed from producer evidence with the production
    // admission rule. A pending/failed candidate is never a boundary.
    let boundary: Boundary | undefined
    if (mode === "precompaction") {
      boundary = input.checkpointMessageID
        ? yield* resolveBoundary(db, sessionID, input.checkpointMessageID)
        : yield* CompactionAdmission.latestAdmittedBoundary(db, sessionID).pipe(
            Effect.map((resolved) =>
              resolved ? { createdAt: resolved.createdAt, messageID: resolved.messageID } : undefined,
            ),
            Effect.flatMap((resolved) =>
              resolved
                ? Effect.succeed(resolved)
                : Effect.fail(
                    new SessionSearch.SearchError({ message: "no admitted compaction checkpoint in this Session" }),
                  ),
            ),
          )
    } else if (input.checkpointMessageID) {
      boundary = yield* resolveBoundary(db, sessionID, input.checkpointMessageID)
    }
    const relation: CheckpointRelation = boundary ? "before" : "unknown"

    const listingMode = mode === "recent" || (mode === "precompaction" && !query)
    let cursor: CursorState | undefined
    if (input.cursor) {
      if (!listingMode) {
        return yield* new SessionSearch.SearchError({
          message: "cursor is only supported for chronology listings (recent, or precompaction without query)",
        })
      }
      cursor = decodeCursor(input.cursor)
      if (!cursor) {
        return yield* new SessionSearch.SearchError({ message: "unsupported or malformed recall cursor" })
      }
      // The fingerprint binds the RESOLVED boundary anchor so a cursor cannot
      // silently cross a newly promoted compaction checkpoint.
      const fingerprint = cursorFingerprint({ sessionID: String(sessionID), mode, query, tool, checkpointMessageID: boundary?.messageID })
      if (cursor.f !== fingerprint) {
        return yield* new SessionSearch.SearchError({ message: "stale recall cursor (query, mode, or boundary changed)" })
      }
    }

    const limit = normalizeModeLimit(input.limit)
    const terms = SessionSearch.matchTerms(query ?? "")
    const indexCoverage = yield* SessionSearch.indexCoverage(db)

    if (listingMode) {
      const page = yield* chronologyPage(db, {
        sessionID,
        ...(boundary ? { boundary } : {}),
        ...(cursor ? { cursor } : {}),
        limit,
        relation,
        terms,
        ...(tool ? { tool } : {}),
      })
      const fingerprint = cursorFingerprint({
        sessionID: String(sessionID), mode, query, tool, checkpointMessageID: boundary?.messageID,
      })
      const continuationCursors = page.hits.map((hit) =>
        encodeCursor({
          v: CursorVersion,
          f: fingerprint,
          t: hit.createdAt,
          i: hit.messageID,
          p: hit.partID ?? "",
        }),
      )
      return {
        titleMatches: [],
        messageMatches: [],
        partMatches: [],
        toolMatches: [],
        hits: page.hits,
        continuationCursors,
        ...(page.more && continuationCursors.length
          ? { nextCursor: continuationCursors[continuationCursors.length - 1] }
          : {}),
        coverage: {
          ...indexCoverage,
          toolResultsTruncated: false,
          // Chronology listings read durable rows directly (bounded projection
          // columns); they never claim FTS completeness for term matching.
          complete: true,
        },
      }
    }

    // Term/tool evidence within the mode contract: the same authoritative
    // scoped search, with the checkpoint bound applied in SQL pre-ranking.
    const shared = {
      sessionID,
      directory: input.directory,
      directoryPrefixes: input.directoryPrefixes,
      workspaceID: input.workspaceID,
      project: input.project,
      parentID: input.parentID,
      roots: input.roots,
      includeArchived: input.includeArchived,
      limit,
      ranking: input.ranking,
      ...(boundary ? { before: { createdAt: boundary.createdAt, messageID: boundary.messageID } } : {}),
    }
    const broad = query
      ? yield* SessionSearch.search(db, { ...shared, query })
      : { titleMatches: [], messageMatches: [], partMatches: [] }
    const toolResult = tool
      ? yield* searchToolProjection(db, { ...input, tool }, limit, boundary)
      : { matches: [] as ToolMatch[], truncated: false }
    const complete =
      (!query || (indexCoverage.v1PartIndexReady && indexCoverage.v2MessageIndexReady && indexCoverage.v2ToolIndexReady)) &&
      (!tool || (indexCoverage.v1ToolRecallReady && indexCoverage.v2ToolRecallReady))
    return {
      titleMatches: broad.titleMatches,
      messageMatches: broad.messageMatches,
      partMatches: broad.partMatches,
      toolMatches: toolResult.matches,
      hits: mapSearchHits({ sessionID, relation, ...(tool ? { toolFilter: tool } : {}) }, broad, toolResult.matches),
      coverage: {
        ...indexCoverage,
        toolResultsTruncated: toolResult.truncated,
        complete,
      },
    }
  })
}

export function recall(
  db: DatabaseService,
  input: RecallInput,
): Effect.Effect<RecallResult, SessionSearch.SearchError> {
  return Effect.gen(function* () {
    if (input.mode) return yield* recallModes(db, input, input.mode)
    const query = input.query?.trim()
    const tool = input.tool?.trim()
    if (!query && !tool) {
      return yield* new SessionSearch.SearchError({ message: "Session recall requires query or tool" })
    }
    if (tool && tool.length > 128) {
      return yield* new SessionSearch.SearchError({ message: "Tool name is too long" })
    }

    const limit = normalizeLimit(input.limit)
    const shared = {
      sessionID: input.sessionID,
      directory: input.directory,
      directoryPrefixes: input.directoryPrefixes,
      workspaceID: input.workspaceID,
      project: input.project,
      parentID: input.parentID,
      roots: input.roots,
      includeArchived: input.includeArchived,
      limit,
      ranking: input.ranking,
    }
    const broad = query
      ? yield* SessionSearch.search(db, { ...shared, query })
      : { titleMatches: [], messageMatches: [], partMatches: [] }

    const indexCoverage = yield* SessionSearch.indexCoverage(db)
    // Ordinary recall is projection-only. Historical message/part decoding is
    // owned by explicit bounded repair/backfill, never by this Tier 0/1 read.
    // While a backfill cursor is incomplete, return the producer-projected and
    // already-repaired subset and surface incomplete coverage instead of
    // silently hydrating history on the caller's latency path.
    const toolResult = tool
      ? yield* searchToolProjection(db, { ...input, tool }, limit)
      : { matches: [] as ToolMatch[], truncated: false }

    // The original V2 content backfill cursor does not certify the CURRENT
    // extractor. Version 2 added searchable structural tool-name markers;
    // returning complete=true while that replay is outstanding is false
    // confidence for ordinary text searches over historical tool work.
    const complete =
      (!query || (indexCoverage.v1PartIndexReady &&
        indexCoverage.v2MessageIndexReady && indexCoverage.v2ToolIndexReady)) &&
      (!tool || (indexCoverage.v1ToolRecallReady && indexCoverage.v2ToolRecallReady))

    return {
      titleMatches: broad.titleMatches,
      messageMatches: broad.messageMatches,
      partMatches: broad.partMatches,
      toolMatches: toolResult.matches,
      hits: [],
      coverage: {
        ...indexCoverage,
        toolResultsTruncated: toolResult.truncated,
        complete,
      },
    }
  })
}
