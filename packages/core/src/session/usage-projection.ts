export * as SessionUsageProjection from "./usage-projection"

import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "../database/database"
import type { SessionSchema } from "./schema"
import { MessageTable, SessionTable } from "./sql"

/**
 * Compact, read-only V1 usage projection for ACP and other O(1) consumers.
 *
 * Total cost is the producer-maintained `session.cost` aggregate. The migration
 * `20260510033149_session_usage` backfilled it from every historical assistant
 * message, and the canonical V1 PartUpdated projector now applies each
 * step-finish Part's cost (add, replace, decrement on type change/removal).
 * MessageRemoved/PartRemoved decrement the same contribution. This is the same
 * set of contributions `sum(assistant.info.cost)` represents, without walking
 * the message table or hydrating any Part.
 *
 * The latest assistant is found with bounded newest-first keyset pages on the
 * existing `(session_id, time_created, id)` index. Only one `message.data` row
 * is fetched after the newest assistant-like row is identified. `role` is the
 * exact same structural field the V1 history reader exposes, so an OPCL
 * reference row (which has no `role`) is skipped exactly as it is by the old
 * ACP latest-assistant filter.
 *
 * This module never reads `part`, never hydrates Message Parts, and never
 * materializes a workspace Instance.
 */

export type Tokens = {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cache: { readonly read: number; readonly write: number }
}

export type LatestAssistant = {
  readonly messageID: string
  readonly providerID?: string
  readonly modelID?: string
  readonly cost: number
  readonly tokens: Tokens
  readonly completed?: number
}

export type Projection = {
  readonly sessionID: string
  readonly totalCost: number
  readonly timeUpdated: number
  readonly latestAssistant?: LatestAssistant
}

/** Scalar rows per keyset page. A session with no assistant can require more
 * pages, but each page is index-ordered and never hydrates Part data. */
const PAGE = 64

const finite = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback
const tokenCount = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback

const tokensOf = (value: unknown): Tokens => {
  const tokens = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
  const cache =
    typeof tokens.cache === "object" && tokens.cache !== null
      ? (tokens.cache as Record<string, unknown>)
      : {}
  return {
    input: tokenCount(tokens.input),
    output: tokenCount(tokens.output),
    reasoning: tokenCount(tokens.reasoning),
    cache: { read: tokenCount(cache.read), write: tokenCount(cache.write) },
  }
}

/** Structural projection of the exact V1 assistant fields the old ACP usage
 * path consumed. Never schema-decodes unrelated historical metadata. */
const assistantOf = (data: unknown): Omit<LatestAssistant, "messageID"> | undefined => {
  if (typeof data !== "object" || data === null) return undefined
  const value = data as Record<string, unknown>
  if (value.role !== "assistant") return undefined
  const time =
    typeof value.time === "object" && value.time !== null
      ? (value.time as Record<string, unknown>)
      : {}
  return {
    ...(typeof value.providerID === "string" ? { providerID: value.providerID } : {}),
    ...(typeof value.modelID === "string" ? { modelID: value.modelID } : {}),
    cost: finite(value.cost, 0),
    tokens: tokensOf(value.tokens),
    ...(typeof time.completed === "number" ? { completed: time.completed } : {}),
  }
}

/**
 * Read one Session's compact usage projection on an explicit database
 * connection. Callers own connection tier/admission; this function issues one
 * indexed PK read plus bounded newest-first message metadata reads.
 */
export const readOn = Effect.fnUntraced(function* (
  db: Pick<Database.Interface["db"], "select">,
  sessionID: SessionSchema.ID | string,
) {
  const session = yield* db
    .select({ cost: SessionTable.cost, updated: SessionTable.time_updated })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID as SessionSchema.ID))
    .get()
    .pipe(Effect.orDie)
  if (!session) return undefined

  const base: Projection = {
    sessionID: String(sessionID),
    totalCost: finite(session.cost, 0),
    timeUpdated: finite(session.updated, 0),
  }

  // Producer-certified rows need no JSON role decoding: the canonical V1
  // MessageUpdated projector writes assistant_open/assistant_closed in the
  // same transaction as the message. This is the steady-state O(log n) anchor.
  const certified = yield* db
    .select({ id: MessageTable.id, time: MessageTable.time_created })
    .from(MessageTable)
    .where(
      and(
        eq(MessageTable.session_id, sessionID as SessionSchema.ID),
        or(
          eq(MessageTable.recovery_state, "assistant_open"),
          eq(MessageTable.recovery_state, "assistant_closed"),
        ),
      ),
    )
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  let anchor: Projection["latestAssistant"] | undefined
  if (certified) {
    const source = yield* db
      .select({ data: MessageTable.data })
      .from(MessageTable)
      .where(and(eq(MessageTable.id, certified.id), eq(MessageTable.session_id, sessionID as SessionSchema.ID)))
      .get()
      .pipe(Effect.orDie)
    const assistant = source && assistantOf(source.data)
    if (assistant) anchor = { messageID: certified.id, ...assistant }
  }

  // Uncensored historical/imported rows (recovery_state NULL) can still be
  // newer than the newest certified row. Scan only the rows above that anchor
  // so mixed histories preserve exact latest-assistant semantics. This never
  // selects Part rows; only candidate message.data rows are read.
  const boundary = certified && anchor ? { time: certified.time, id: certified.id } : undefined
  let cursor: { readonly time: number; readonly id: string } | undefined
  while (true) {
    const rows = yield* db
      .select({
        id: MessageTable.id,
        time: MessageTable.time_created,
        role: sql<string | null>`json_extract(CASE WHEN json_valid(${MessageTable.data}) THEN ${MessageTable.data} ELSE '{}' END, '$.role')`,
      })
      .from(MessageTable)
      .where(
        and(
          eq(MessageTable.session_id, sessionID as SessionSchema.ID),
          // With a valid certified anchor, only uncertified historical rows can
          // be newer. Without any certified row, assistants can only be NULL.
          // If the newest certified row itself is malformed/opaque, fall back
          // to an unfiltered scan so an older certified assistant is not lost.
          certified && !anchor ? undefined : isNull(MessageTable.recovery_state),
          cursor
            ? or(
                lt(MessageTable.time_created, cursor.time),
                and(eq(MessageTable.time_created, cursor.time), sql`${MessageTable.id} < ${cursor.id}`),
              )
            : undefined,
        ),
      )
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(PAGE)
      .all()
      .pipe(Effect.orDie)

    if (rows.length === 0) return anchor ? { ...base, latestAssistant: anchor } : base

    for (const row of rows) {
      if (boundary && (row.time < boundary.time || (row.time === boundary.time && row.id <= boundary.id))) {
        return anchor ? { ...base, latestAssistant: anchor } : base
      }
      if (row.role !== "assistant") continue
      const source = yield* db
        .select({ data: MessageTable.data })
        .from(MessageTable)
        .where(and(eq(MessageTable.id, row.id), eq(MessageTable.session_id, sessionID as SessionSchema.ID)))
        .get()
        .pipe(Effect.orDie)
      if (!source) continue // deleted concurrently; continue newest-first
      const assistant = assistantOf(source.data)
      if (!assistant) continue
      return { ...base, latestAssistant: { messageID: row.id, ...assistant } }
    }

    if (rows.length < PAGE) return anchor ? { ...base, latestAssistant: anchor } : base
    const tail = rows[rows.length - 1]!
    cursor = { time: tail.time, id: tail.id }
  }
})

/** Read one Session's compact usage projection from the primary Database
 * service. Route callers should provide their read-only Database view. */
export const read = Effect.fn("SessionUsageProjection.read")(function* (
  sessionID: SessionSchema.ID | string,
) {
  const { db } = yield* Database.Service
  return yield* readOn(db, sessionID)
})
