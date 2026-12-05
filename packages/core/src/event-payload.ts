import { createHash, randomUUID } from "node:crypto"
import { Cause, Effect, Option, Schema } from "effect"
import { and, asc, eq, inArray, lt, or, sql } from "drizzle-orm"
import type { DatabaseShape } from "./database/database"
import type { SqliteMaintenanceQuietGate } from "./database/sqlite-maintenance"
import { EventPayloadChunkTable, EventPayloadMetaTable } from "./event/sql"

/**
 * Content-addressed jumbo-event representation.
 *
 * This module owns the durable reference shape and its lifecycle-facing decode
 * helpers. Both the foreground Event service and background semantic maintenance
 * consume this authority so a new storage representation cannot be understood by
 * one path while being leaked or skipped by another.
 */
export const EVENT_PAYLOAD_REF = "$eventPayload"
export const EVENT_PAYLOAD_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000
export const EVENT_PAYLOAD_RECLAIM_LIMIT = 8
export const EVENT_PAYLOAD_CHUNK_CHARS = 256 * 1024
export const EVENT_PAYLOAD_STAGE_LEASE_MS = 60_000
export const EVENT_PAYLOAD_RECLAIM_BATCH = 64
export const EVENT_PAYLOAD_RECLAIM_LEASE_MS = 60_000
export const EVENT_PAYLOAD_STAGE_ABANDON_GRACE_MS = 60_000
export const EVENT_PAYLOAD_CONTRACT_VERSION = 3

export type EventPayloadRef = {
  readonly [EVENT_PAYLOAD_REF]: {
    readonly id: string
    readonly count: number
  }
}

export type PreparedEventPayload = {
  readonly payloadID: string
  readonly chunks: readonly string[]
  readonly chunkUtf8Bytes: readonly number[]
  readonly contentBytes: number
}

export type EventPayloadClaim = {
  readonly payloadID: string
  readonly count: number
  readonly stageToken: string
  readonly stageGeneration: number
  readonly contentSha256: string
  readonly contentBytes: number
  readonly pinToken?: string
  readonly pinGeneration?: number
}

export type StagedEventPayload = {
  readonly ref: EventPayloadRef
  readonly claim: EventPayloadClaim
}

const chunkEnd = (text: string, start: number) => {
  let end = Math.min(text.length, start + EVENT_PAYLOAD_CHUNK_CHARS)
  if (end < text.length) {
    const tail = text.charCodeAt(end - 1)
    if (tail >= 0xd800 && tail <= 0xdbff) end -= 1
  }
  return end
}

/** Prepare canonical chunks/hash/byte lengths without acquiring a writer. */
export function prepareEventPayload(text: string): PreparedEventPayload | undefined {
  if (text.length <= EVENT_PAYLOAD_CHUNK_CHARS) return undefined
  const chunks: string[] = []
  const chunkUtf8Bytes: number[] = []
  const hash = createHash("sha256")
  for (let start = 0; start < text.length; ) {
    const end = chunkEnd(text, start)
    const chunk = text.slice(start, end)
    chunks.push(chunk)
    chunkUtf8Bytes.push(Buffer.byteLength(chunk, "utf8"))
    hash.update(chunk, "utf8")
    start = end
  }
  return {
    payloadID: hash.digest("hex"),
    chunks,
    chunkUtf8Bytes,
    contentBytes: Buffer.byteLength(text, "utf8"),
  }
}

export const eventPayloadContractEnabled = Effect.fnUntraced(function* (db: Pick<DatabaseShape, "get">) {
  const row = yield* db
    .get<{ enabled: number; contract_version: number }>(
      sql`SELECT enabled, contract_version FROM event_payload_contract WHERE id = 1`,
    )
    .pipe(Effect.orDie)
  if (!row) {
    throw new EventPayloadRehydrateError({
      payloadID: "event_payload_contract",
      reason: "staging contract row is missing",
    })
  }
  if (row.contract_version !== EVENT_PAYLOAD_CONTRACT_VERSION) {
    throw new EventPayloadRehydrateError({
      payloadID: "event_payload_contract",
      reason: `unsupported staging contract version ${row.contract_version}`,
    })
  }
  return row.enabled === 1
})

export class EventPayloadRehydrateError extends Schema.TaggedErrorClass<EventPayloadRehydrateError>()(
  "EventV2.EventPayloadRehydrateError",
  {
    payloadID: Schema.String,
    reason: Schema.String,
  },
) {}

export function isEventPayloadRef(data: unknown): data is EventPayloadRef {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false
  const record = data as Record<string, unknown>
  if (Object.keys(record).length !== 1) return false
  const ref = record[EVENT_PAYLOAD_REF]
  if (typeof ref !== "object" || ref === null || Array.isArray(ref)) return false
  const value = ref as Record<string, unknown>
  return typeof value.id === "string" && Number.isSafeInteger(value.count) && Number(value.count) > 0
}

type StoredChunk = {
  readonly payloadID: string
  readonly index: number
  readonly text: string
}

const resolvePayloads = Effect.fnUntraced(function* (
  refs: ReadonlyArray<EventPayloadRef>,
  chunks: ReadonlyArray<StoredChunk>,
) {
  const grouped = Map.groupBy(chunks, (chunk) => chunk.payloadID)
  const resolved = new Map<string, Record<string, unknown>>()
  const uniquePayloads = new Set(refs.map((item) => item[EVENT_PAYLOAD_REF].id)).size
  let resolvedCount = 0
  for (const item of refs) {
    const ref = item[EVENT_PAYLOAD_REF]
    if (resolved.has(ref.id)) continue
    const stored = grouped.get(ref.id) ?? []
    if (stored.length !== ref.count) {
      throw new EventPayloadRehydrateError({
        payloadID: ref.id,
        reason: `expected ${ref.count} chunks, found ${stored.length}`,
      })
    }
    const hash = createHash("sha256")
    const parts: string[] = []
    for (let index = 0; index < stored.length; index++) {
      const chunk = stored[index]!
      if (chunk.index !== index) {
        throw new EventPayloadRehydrateError({
          payloadID: ref.id,
          reason: `expected chunk ${index}, found ${chunk.index}`,
        })
      }
      hash.update(chunk.text, "utf8")
      parts.push(chunk.text)
      if ((index + 1) % 8 === 0 && index + 1 < stored.length) yield* Effect.yieldNow
    }
    if (hash.digest("hex") !== ref.id) {
      throw new EventPayloadRehydrateError({ payloadID: ref.id, reason: "sha256 mismatch" })
    }
    try {
      const value = JSON.parse(parts.join(""))
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("event payload is not an object")
      }
      resolved.set(ref.id, value as Record<string, unknown>)
      resolvedCount += 1
      // Parsing itself remains synchronous and fail-closed, but a batch of
      // independent jumbo values must yield between object constructions.
      if (resolvedCount < uniquePayloads) yield* Effect.yieldNow
    } catch (cause) {
      if (cause instanceof EventPayloadRehydrateError) throw cause
      throw new EventPayloadRehydrateError({ payloadID: ref.id, reason: `invalid JSON: ${String(cause)}` })
    }
  }
  return resolved
})

const loadPayloads = Effect.fnUntraced(function* (db: Pick<DatabaseShape, "select">, refs: ReadonlyArray<EventPayloadRef>) {
  const ids = Array.from(new Set(refs.map((item) => item[EVENT_PAYLOAD_REF].id)))
  if (ids.length === 0) return new Map<string, Record<string, unknown>>()
  const stored = yield* db
    .select({
      payloadID: EventPayloadChunkTable.payload_id,
      index: EventPayloadChunkTable.chunk_index,
      text: EventPayloadChunkTable.text,
    })
    .from(EventPayloadChunkTable)
    .where(inArray(EventPayloadChunkTable.payload_id, ids))
    .orderBy(asc(EventPayloadChunkTable.payload_id), asc(EventPayloadChunkTable.chunk_index))
    .all()
    .pipe(Effect.orDie)
  return yield* resolvePayloads(refs, stored)
})

/** Resolve one staged jumbo reference for a representation-aware maintenance path. */
export const resolveEventPayloadRef = Effect.fnUntraced(function* (
  db: Pick<DatabaseShape, "select">,
  ref: EventPayloadRef,
) {
  const resolved = yield* loadPayloads(db, [ref])
  const payloadID = ref[EVENT_PAYLOAD_REF].id
  const value = resolved.get(payloadID)
  if (!value) throw new EventPayloadRehydrateError({ payloadID, reason: "payload did not resolve" })
  return value
})

/** Batch rehydrate staged jumbo refs with one chunk lookup for normal event reads. */
export const rehydrateStagedEventPayloads = Effect.fnUntraced(function* <
  R extends { readonly data: Record<string, unknown> },
>(db: Pick<DatabaseShape, "select">, rows: ReadonlyArray<R>) {
  const refs: EventPayloadRef[] = []
  for (const row of rows) if (isEventPayloadRef(row.data)) refs.push(row.data)
  if (refs.length === 0) return rows
  const resolved = yield* loadPayloads(db, refs)
  return rows.map((row) => {
    if (!isEventPayloadRef(row.data)) return row
    const value = resolved.get(row.data[EVENT_PAYLOAD_REF].id)
    if (!value) return row
    return { ...row, data: value }
  }) as R[]
})

export type EventPayloadRefCount = {
  readonly payloadID: string
  readonly count: number
}

/**
 * Decrement committed ownership without deleting chunk bodies under the caller's
 * write transaction. Physical orphan reclamation remains age-gated and bounded.
 */
export const decrementEventPayloadRefs = Effect.fnUntraced(function* (
  db: Pick<DatabaseShape, "all">,
  refs: ReadonlyArray<EventPayloadRefCount>,
) {
  const grouped = new Map<string, number>()
  for (const ref of refs) {
    if (ref.count <= 0) continue
    grouped.set(ref.payloadID, (grouped.get(ref.payloadID) ?? 0) + ref.count)
  }
  if (grouped.size === 0) return
  const valid = Array.from(grouped, ([payloadID, count]) => ({ payloadID, count }))
  const rows = sql.join(valid.map((ref) => sql`(${ref.payloadID}, ${ref.count})`), sql`, `)
  const token = randomUUID()
  const now = Date.now()
  const changed = yield* db.all<{ payloadID: string }>(sql`
    WITH removed(payload_id, ref_count) AS (VALUES ${rows}),
         valid_owners AS (
           SELECT count(*) AS count
           FROM removed
           JOIN event_payload_meta meta ON meta.payload_id = removed.payload_id
           WHERE meta.refs >= removed.ref_count
         )
    UPDATE event_payload_meta
    SET refs = refs - (
          SELECT ref_count
          FROM removed
          WHERE removed.payload_id = event_payload_meta.payload_id
        ),
        time_touched = max(time_touched + 1, ${now}),
        last_decrement_token = ${token},
        pin_token = NULL,
        pin_generation = NULL,
        pin_expires_at = NULL
    WHERE payload_id IN (SELECT payload_id FROM removed)
      AND (SELECT count FROM valid_owners) = ${valid.length}
    RETURNING payload_id AS payloadID
  `).pipe(Effect.orDie)
  if (changed.length !== valid.length) {
    throw new EventPayloadRehydrateError({
      payloadID: valid.map((ref) => ref.payloadID).join(","),
      reason: "event payload refcount decrement would underflow or references missing lifecycle metadata",
    })
  }
})

export interface EventPayloadReclaimOptions {
  readonly now?: number
  readonly limit?: number
  readonly quietGate?: SqliteMaintenanceQuietGate
  /** Whole-pass foreground-quiet admission budget. On expiration return
   * with hasMore=true WITHOUT acquiring any SQLite writer reservation. */
  readonly quietWaitBudgetMs?: number
}

export interface CorruptPayloadAudit {
  /** Counts are limited to the bounded sample, not table-wide totals. */
  readonly sampledCounts: Readonly<Record<"legacy_corrupt" | "staging_corrupt" | "quarantined", number>>
  readonly sampleLimit: number
  readonly oldestTimeTouched?: number
  readonly hasMore: boolean
  readonly status: "read-only-unrecoverable"
}

/** Bounded, read-only audit for already-corrupt lifecycle rows. */
export const auditCorruptEventPayloads = Effect.fnUntraced(function* (
  db: Pick<DatabaseShape, "select">,
  options?: { readonly limit?: number },
) {
  const limit = Math.max(1, Math.min(128, options?.limit ?? EVENT_PAYLOAD_RECLAIM_LIMIT))
  const rows = yield* db
    .select({
      state: EventPayloadMetaTable.state,
      timeTouched: EventPayloadMetaTable.time_touched,
    })
    .from(EventPayloadMetaTable)
    .where(inArray(EventPayloadMetaTable.state, ["legacy_corrupt", "staging_corrupt", "quarantined"]))
    .orderBy(asc(EventPayloadMetaTable.time_touched))
    .limit(limit + 1)
    .all()
    .pipe(Effect.orDie)
  const sampled = rows.slice(0, limit)
  const counts = {
    legacy_corrupt: 0,
    staging_corrupt: 0,
    quarantined: 0,
  }
  for (const row of sampled) {
    if (row.state === "legacy_corrupt") counts.legacy_corrupt++
    else if (row.state === "staging_corrupt") counts.staging_corrupt++
    else if (row.state === "quarantined") counts.quarantined++
  }
  return {
    sampledCounts: counts,
    sampleLimit: limit,
    ...(sampled[0] ? { oldestTimeTouched: sampled[0].timeTouched } : {}),
    hasMore: rows.length > limit,
    status: "read-only-unrecoverable" as const,
  } satisfies CorruptPayloadAudit
})

const reclaimEnabledEventPayloads = Effect.fnUntraced(function* (
  db: DatabaseShape,
  options?: EventPayloadReclaimOptions,
) {
  const now = options?.now ?? Date.now()
  const cutoff = now - EVENT_PAYLOAD_ORPHAN_GRACE_MS
  const limit = Math.max(1, Math.min(128, options?.limit ?? EVENT_PAYLOAD_RECLAIM_LIMIT))
  const candidates = yield* db
    .select({
      payloadID: EventPayloadMetaTable.payload_id,
      state: EventPayloadMetaTable.state,
      refs: EventPayloadMetaTable.refs,
      timeTouched: EventPayloadMetaTable.time_touched,
      stageExpiresAt: EventPayloadMetaTable.stage_expires_at,
      pinToken: EventPayloadMetaTable.pin_token,
      pinExpiresAt: EventPayloadMetaTable.pin_expires_at,
      reclaimToken: EventPayloadMetaTable.reclaim_token,
      reclaimExpiresAt: EventPayloadMetaTable.reclaim_expires_at,
    })
    .from(EventPayloadMetaTable)
    .where(and(
      eq(EventPayloadMetaTable.refs, 0),
      inArray(EventPayloadMetaTable.state, [
        "ready",
        "legacy",
        "staging",
        "staging_corrupt",
        "legacy_corrupt",
        "quarantined",
        "reclaiming",
      ]),
      or(
        lt(EventPayloadMetaTable.time_touched, cutoff),
        eq(EventPayloadMetaTable.state, "staging"),
        eq(EventPayloadMetaTable.state, "reclaiming"),
      )!,
    ))
    .orderBy(asc(EventPayloadMetaTable.time_touched))
    .limit(limit + 1)
    .all()
    .pipe(Effect.orDie)

  const eligible = candidates.filter((row) => {
    if (row.state === "reclaiming") return row.reclaimExpiresAt !== null && row.reclaimExpiresAt < now
    if (row.state === "staging") {
      return row.stageExpiresAt !== null
        && row.stageExpiresAt < now - EVENT_PAYLOAD_STAGE_ABANDON_GRACE_MS
    }
    if (row.state === "ready" || row.state === "legacy") {
      return row.pinToken === null || row.pinExpiresAt === null || row.pinExpiresAt < now
    }
    return true
  })

  let reclaimed = 0
  let hasMore = eligible.length > limit
  const idleDeadline = options?.quietWaitBudgetMs === undefined
    ? undefined
    : performance.now() + Math.max(0, options.quietWaitBudgetMs)

  for (const candidate of eligible.slice(0, limit)) {
    if (options?.quietGate) {
      if (idleDeadline === undefined) yield* options.quietGate.wait()
      else {
        const remaining = idleDeadline - performance.now()
        if (remaining <= 0) return { reclaimed, hasMore: true, deferred: true }
        const admitted = yield* Effect.timeoutOption(options.quietGate.wait(), Math.ceil(remaining))
        if (Option.isNone(admitted)) return { reclaimed, hasMore: true, deferred: true }
      }
    }

    const outcome = yield* db
      .transaction(
        (tx) =>
          Effect.gen(function* () {
            const meta = yield* tx
              .select()
              .from(EventPayloadMetaTable)
              .where(eq(EventPayloadMetaTable.payload_id, candidate.payloadID))
              .get()
              .pipe(Effect.orDie)
            if (!meta || meta.refs !== 0) return { metaDeleted: false, chunksRemain: false }

            let reclaimToken: string
            if (meta.state === "reclaiming") {
              if (
                !meta.reclaim_token
                || meta.reclaim_expires_at === null
                || meta.reclaim_expires_at >= now
              ) {
                return { metaDeleted: false, chunksRemain: false }
              }
              reclaimToken = randomUUID()
              const taken = yield* tx
                .get<{ payload_id: string }>(sql`
                  UPDATE event_payload_meta
                  SET reclaim_token = ${reclaimToken},
                      reclaim_expires_at = ${now + EVENT_PAYLOAD_RECLAIM_LEASE_MS},
                      time_touched = ${now}
                  WHERE payload_id = ${meta.payload_id}
                    AND state = 'reclaiming'
                    AND refs = 0
                    AND reclaim_token = ${meta.reclaim_token}
                    AND reclaim_expires_at < ${now}
                  RETURNING payload_id
                `)
                .pipe(Effect.orDie)
              if (!taken) return { metaDeleted: false, chunksRemain: false }
            } else if (meta.state === "staging") {
              // Give stage takeover the first recovery window. Only reclaim an
              // expired staging row after the caller's abandonment cutoff and
              // with the exact observed token/generation/lease CAS.
              const abandonBefore = now - EVENT_PAYLOAD_STAGE_ABANDON_GRACE_MS
              if (
                !meta.stage_token
                || meta.stage_expires_at === null
                || meta.stage_expires_at >= abandonBefore
              ) {
                return { metaDeleted: false, chunksRemain: false }
              }
              reclaimToken = randomUUID()
              const taken = yield* tx
                .get<{ payload_id: string }>(sql`
                  UPDATE event_payload_meta
                  SET state = 'reclaiming',
                      reclaim_token = ${reclaimToken},
                      reclaim_expires_at = ${now + EVENT_PAYLOAD_RECLAIM_LEASE_MS},
                      pin_token = NULL,
                      pin_generation = NULL,
                      pin_expires_at = NULL,
                      time_touched = ${now}
                  WHERE payload_id = ${meta.payload_id}
                    AND state = 'staging'
                    AND refs = 0
                    AND stage_token = ${meta.stage_token}
                    AND stage_generation = ${meta.stage_generation}
                    AND stage_expires_at IS NOT NULL
                    AND stage_expires_at <= ${now - EVENT_PAYLOAD_STAGE_ABANDON_GRACE_MS}
                  RETURNING payload_id
                `)
                .pipe(Effect.orDie)
              if (!taken) return { metaDeleted: false, chunksRemain: false }
            } else {
              if (!["ready", "legacy", "staging_corrupt", "legacy_corrupt", "quarantined"].includes(meta.state)) {
                return { metaDeleted: false, chunksRemain: false }
              }
              if (
                (meta.state === "ready" || meta.state === "legacy")
                && meta.pin_token !== null
                && meta.pin_expires_at !== null
                && meta.pin_expires_at >= now
              ) {
                return { metaDeleted: false, chunksRemain: false }
              }
              reclaimToken = randomUUID()
              const taken = yield* tx
                .get<{ payload_id: string }>(sql`
                  UPDATE event_payload_meta
                  SET state = 'reclaiming',
                      reclaim_token = ${reclaimToken},
                      reclaim_expires_at = ${now + EVENT_PAYLOAD_RECLAIM_LEASE_MS},
                      pin_token = NULL,
                      pin_generation = NULL,
                      pin_expires_at = NULL,
                      time_touched = ${now}
                  WHERE payload_id = ${meta.payload_id}
                    AND state = ${meta.state}
                    AND refs = 0
                    AND (pin_token IS NULL OR pin_expires_at IS NULL OR pin_expires_at < ${now})
                  RETURNING payload_id
                `)
                .pipe(Effect.orDie)
              if (!taken) return { metaDeleted: false, chunksRemain: false }
            }

            yield* tx.run(sql`
              UPDATE event_payload_chunk
              SET reclaim_token = ${reclaimToken}
              WHERE rowid IN (
                SELECT rowid FROM event_payload_chunk
                WHERE payload_id = ${meta.payload_id}
                  AND reclaim_token IS NOT ${reclaimToken}
                ORDER BY chunk_index
                LIMIT ${EVENT_PAYLOAD_RECLAIM_BATCH}
              )
            `).pipe(Effect.orDie)
            yield* tx.run(sql`
              DELETE FROM event_payload_chunk
              WHERE rowid IN (
                SELECT rowid FROM event_payload_chunk
                WHERE payload_id = ${meta.payload_id} AND reclaim_token = ${reclaimToken}
                ORDER BY chunk_index
                LIMIT ${EVENT_PAYLOAD_RECLAIM_BATCH}
              )
            `).pipe(Effect.orDie)
            // Renew the exact lease after the bounded batch so a paused owner
            // cannot be taken over solely because the batch crossed the lease.
            // Use a fresh clock: the batch itself may have consumed the lease.
            const renewalAt = Math.max(Date.now(), now)
            yield* tx
              .get<{ payload_id: string }>(sql`
                UPDATE event_payload_meta
                SET reclaim_expires_at = ${renewalAt + EVENT_PAYLOAD_RECLAIM_LEASE_MS},
                    time_touched = ${renewalAt}
                WHERE payload_id = ${meta.payload_id}
                  AND state = 'reclaiming'
                  AND reclaim_token = ${reclaimToken}
                RETURNING payload_id
              `)
              .pipe(Effect.orDie)
            const remaining = yield* tx
              .get<{ n: number }>(sql`
                SELECT count(*) AS n FROM event_payload_chunk WHERE payload_id = ${meta.payload_id}
              `)
              .pipe(Effect.orDie)
            if ((remaining?.n ?? 0) === 0) {
              const deleted = yield* tx
                .get<{ payload_id: string }>(sql`
                  DELETE FROM event_payload_meta
                  WHERE payload_id = ${meta.payload_id}
                    AND state = 'reclaiming'
                    AND reclaim_token = ${reclaimToken}
                    AND NOT EXISTS (
                      SELECT 1 FROM event_payload_chunk WHERE payload_id = ${meta.payload_id}
                    )
                  RETURNING payload_id
                `)
                .pipe(Effect.orDie)
              return { metaDeleted: !!deleted, chunksRemain: false }
            }
            return { metaDeleted: false, chunksRemain: true }
          }),
        { behavior: "immediate" },
      )
      .pipe(Effect.orDie)
    if (outcome.metaDeleted) reclaimed += 1
    if (outcome.chunksRemain) hasMore = true
  }

  return { reclaimed, hasMore, deferred: false }
})

/**
 * Reclaim durable chunk bodies whose committed ownership has remained at zero
 * beyond the staging grace window.
 *
 * Candidate discovery is indexed and bounded. Every candidate is revalidated
 * under IMMEDIATE writer ownership before deletion, so a concurrent stager that
 * refreshes its lifecycle timestamp or a semantic event that claims a ref wins
 * safely. Chunk deletion and lifecycle-row deletion are one transaction per
 * payload, keeping unrelated payloads out of the same writer hold.
 */
export const reclaimOrphanedEventPayloads = Effect.fnUntraced(function* (
  db: DatabaseShape,
  options?: EventPayloadReclaimOptions,
) {
  const contract = yield* db
    .get<{ enabled: number }>(sql`SELECT enabled FROM event_payload_contract WHERE id = 1`)
    .pipe(Effect.orDie)
  if (contract?.enabled === 1) {
    return yield* reclaimEnabledEventPayloads(db, options)
  }
  if (!contract) {
    return { reclaimed: 0, hasMore: false, deferred: true }
  }
  const now = options?.now ?? Date.now()
  const cutoff = now - EVENT_PAYLOAD_ORPHAN_GRACE_MS
  const limit = Math.max(1, Math.min(128, options?.limit ?? EVENT_PAYLOAD_RECLAIM_LIMIT))
  const candidates = yield* db
    .select({ payloadID: EventPayloadMetaTable.payload_id })
    .from(EventPayloadMetaTable)
    .where(and(eq(EventPayloadMetaTable.refs, 0), lt(EventPayloadMetaTable.time_touched, cutoff)))
    .limit(limit + 1)
    .all()
    .pipe(Effect.orDie)

  let reclaimed = 0
  const idleDeadline = options?.quietWaitBudgetMs === undefined
    ? undefined
    : performance.now() + Math.max(0, options.quietWaitBudgetMs)
  for (const candidate of candidates.slice(0, limit)) {
    if (options?.quietGate) {
      if (idleDeadline === undefined) yield* options.quietGate.wait()
      else {
        const remaining = idleDeadline - performance.now()
        if (remaining <= 0) return { reclaimed, hasMore: true, deferred: true }
        const admitted = yield* Effect.timeoutOption(options.quietGate.wait(), Math.ceil(remaining))
        if (Option.isNone(admitted)) return { reclaimed, hasMore: true, deferred: true }
      }
    }
    const deleted = yield* db
      .transaction(
        (tx) =>
          Effect.gen(function* () {
            const meta = yield* tx
              .select({ refs: EventPayloadMetaTable.refs, touched: EventPayloadMetaTable.time_touched })
              .from(EventPayloadMetaTable)
              .where(eq(EventPayloadMetaTable.payload_id, candidate.payloadID))
              .get()
              .pipe(Effect.orDie)
            if (!meta || meta.refs !== 0 || meta.touched >= cutoff) return false
            yield* tx
              .delete(EventPayloadChunkTable)
              .where(eq(EventPayloadChunkTable.payload_id, candidate.payloadID))
              .run()
              .pipe(Effect.orDie)
            yield* tx
              .delete(EventPayloadMetaTable)
              .where(eq(EventPayloadMetaTable.payload_id, candidate.payloadID))
              .run()
              .pipe(Effect.orDie)
            return true
          }),
        { behavior: "immediate" },
      )
      .pipe(Effect.orDie)
    if (deleted) reclaimed += 1
  }
  return { reclaimed, hasMore: candidates.length > limit, deferred: false }
})

/**
 * Increment committed ownership without a read/modify/write race.
 *
 * Staging publishes the zero-ref lifecycle row before the semantic event exists;
 * the event commit then claims one durable reference atomically in the same
 * writer transaction as the event row. A missing lifecycle row is corruption /
 * concurrent cleanup and must fail closed rather than silently publishing a
 * reference whose chunks have no owner.
 */
export const incrementEventPayloadRef = Effect.fnUntraced(function* (
  db: Pick<DatabaseShape, "get">,
  payloadID: string,
  touched = Date.now(),
) {
  const result = yield* db.get<{ refs: number }>(sql`
    UPDATE event_payload_meta
    SET refs = refs + 1,
        time_touched = ${touched}
    WHERE payload_id = ${payloadID}
    RETURNING refs
  `).pipe(Effect.orDie)
  if (result === undefined) {
    throw new EventPayloadRehydrateError({
      payloadID,
      reason: "staged payload metadata disappeared before event commit",
    })
  }
})

const readPayloadMeta = Effect.fnUntraced(function* (db: Pick<DatabaseShape, "select">, payloadID: string) {
  return yield* db
    .select()
    .from(EventPayloadMetaTable)
    .where(eq(EventPayloadMetaTable.payload_id, payloadID))
    .get()
    .pipe(Effect.orDie)
})

const verifyPreparedChunks = Effect.fnUntraced(function* (
  db: Pick<DatabaseShape, "select">,
  prepared: PreparedEventPayload,
) {
  const rows = yield* db
    .select({ index: EventPayloadChunkTable.chunk_index, text: EventPayloadChunkTable.text })
    .from(EventPayloadChunkTable)
    .where(eq(EventPayloadChunkTable.payload_id, prepared.payloadID))
    .orderBy(asc(EventPayloadChunkTable.chunk_index))
    .all()
    .pipe(Effect.orDie)
  if (rows.length !== prepared.chunks.length) {
    throw new EventPayloadRehydrateError({
      payloadID: prepared.payloadID,
      reason: `expected ${prepared.chunks.length} staged chunks, found ${rows.length}`,
    })
  }
  const hash = createHash("sha256")
  let bytes = 0
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    if (row.index !== index || row.text !== prepared.chunks[index]) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: `staged chunk ${index} does not match prepared content`,
      })
    }
    hash.update(row.text, "utf8")
    bytes += Buffer.byteLength(row.text, "utf8")
    if ((index + 1) % 8 === 0 && index + 1 < rows.length) yield* Effect.yieldNow
  }
  if (hash.digest("hex") !== prepared.payloadID || bytes !== prepared.contentBytes) {
    throw new EventPayloadRehydrateError({
      payloadID: prepared.payloadID,
      reason: "staged content hash/byte length mismatch",
    })
  }
})

const writePreparedChunks = Effect.fnUntraced(function* (
  db: DatabaseShape,
  prepared: PreparedEventPayload,
  token: string,
  now: number,
) {
  const existing = yield* db
    .select({
      index: EventPayloadChunkTable.chunk_index,
      text: EventPayloadChunkTable.text,
      stageToken: EventPayloadChunkTable.stage_token,
      reclaimToken: EventPayloadChunkTable.reclaim_token,
      utf16: EventPayloadChunkTable.utf16_units,
      utf8: EventPayloadChunkTable.utf8_bytes,
    })
    .from(EventPayloadChunkTable)
    .where(eq(EventPayloadChunkTable.payload_id, prepared.payloadID))
    .all()
    .pipe(Effect.orDie)
  if (existing.length > prepared.chunks.length) {
    throw new EventPayloadRehydrateError({
      payloadID: prepared.payloadID,
      reason: "staged chunk count exceeds prepared content",
    })
  }
  const byIndex = new Map(existing.map((row) => [row.index, row]))
  for (let index = 0; index < prepared.chunks.length; index++) {
    const chunk = prepared.chunks[index]!
    const utf16 = chunk.length
    const utf8 = prepared.chunkUtf8Bytes[index]!
    const current = byIndex.get(index)
    if (!current) {
      yield* db
        .insert(EventPayloadChunkTable)
        .values({
          payload_id: prepared.payloadID,
          chunk_index: index,
          text: chunk,
          time_created: now,
          stage_token: token,
          reclaim_token: null,
          utf16_units: utf16,
          utf8_bytes: utf8,
        })
        .run()
        .pipe(Effect.orDie)
    } else {
      if (current.text !== chunk || current.reclaimToken !== null) {
        throw new EventPayloadRehydrateError({
          payloadID: prepared.payloadID,
          reason: `staged chunk ${index} conflicts with prepared content`,
        })
      }
      if (current.utf16 !== null && current.utf16 !== utf16 || current.utf8 !== null && current.utf8 !== utf8) {
        throw new EventPayloadRehydrateError({
          payloadID: prepared.payloadID,
          reason: `staged chunk ${index} has conflicting byte metadata`,
        })
      }
      if (current.stageToken !== token || current.utf16 === null || current.utf8 === null) {
        yield* db
          .update(EventPayloadChunkTable)
          .set({ stage_token: token, utf16_units: utf16, utf8_bytes: utf8 })
          .where(and(
            eq(EventPayloadChunkTable.payload_id, prepared.payloadID),
            eq(EventPayloadChunkTable.chunk_index, index),
          ))
          .run()
          .pipe(Effect.orDie)
      }
    }
    if ((index + 1) % 8 === 0 && index + 1 < prepared.chunks.length) yield* Effect.yieldNow
  }
})

const claimFromMeta = (meta: typeof EventPayloadMetaTable.$inferSelect, pin?: {
  readonly token: string
  readonly generation: number
}): EventPayloadClaim => ({
  payloadID: meta.payload_id,
  count: meta.chunk_count,
  stageToken: meta.stage_token!,
  stageGeneration: meta.stage_generation,
  contentSha256: meta.content_sha256 ?? meta.payload_id,
  contentBytes: meta.content_bytes ?? 0,
  ...(pin ? { pinToken: pin.token, pinGeneration: pin.generation } : {}),
})

/**
 * Stage a prepared canonical payload under the generation-fenced contract.
 *
 * The semantic event transaction claims the returned handle later. A refs=0
 * ready row is pinned here and the pin is cleared by that claim. Existing ready
 * content is reused; identical chunks are never rewritten.
 */
export const stagePreparedEventPayload = Effect.fnUntraced(function* (
  db: DatabaseShape,
  prepared: PreparedEventPayload,
) {
  const now = Date.now()
  let token = randomUUID()
  let generation = 1
  let meta = yield* readPayloadMeta(db, prepared.payloadID)

  if (!meta) {
    const inserted = yield* db
      .transaction(
        (tx) =>
          Effect.gen(function* () {
            const current = yield* readPayloadMeta(tx, prepared.payloadID)
            if (current) return false
            yield* tx
              .insert(EventPayloadMetaTable)
              .values({
                payload_id: prepared.payloadID,
                chunk_count: prepared.chunks.length,
                refs: 0,
                time_touched: now,
                state: "staging",
                stage_token: token,
                stage_generation: generation,
                stage_expires_at: now + EVENT_PAYLOAD_STAGE_LEASE_MS,
              })
              .run()
              .pipe(Effect.orDie)
            return true
          }),
        { behavior: "immediate" },
      )
      .pipe(
        Effect.catchCause(() =>
          readPayloadMeta(db, prepared.payloadID).pipe(Effect.map((current) => current !== undefined)),
        ),
      )
    if (inserted) {
      meta = yield* readPayloadMeta(db, prepared.payloadID)
      if (!meta) {
        throw new EventPayloadRehydrateError({
          payloadID: prepared.payloadID,
          reason: "staging row disappeared after creation",
        })
      }
    } else {
      meta = yield* readPayloadMeta(db, prepared.payloadID)
      if (!meta) {
        throw new EventPayloadRehydrateError({
          payloadID: prepared.payloadID,
          reason: "staging row disappeared during creation",
        })
      }
    }
  }

  if (!meta) {
    yield* writePreparedChunks(db, prepared, token, now)
    yield* verifyPreparedChunks(db, prepared)
    const pinToken = randomUUID()
    const ready = yield* db
      .get<{ payload_id: string }>(sql`
        UPDATE event_payload_meta
        SET state = 'ready',
            ready_origin = 'staged',
            content_sha256 = ${prepared.payloadID},
            content_bytes = ${prepared.contentBytes},
            ready_at = ${now},
            stage_expires_at = NULL,
            pin_token = ${pinToken},
            pin_generation = 1,
            pin_expires_at = ${now + EVENT_PAYLOAD_STAGE_LEASE_MS},
            time_touched = ${now}
        WHERE payload_id = ${prepared.payloadID}
          AND state = 'staging'
          AND refs = 0
          AND stage_token = ${token}
          AND stage_generation = ${generation}
        RETURNING payload_id
      `)
      .pipe(Effect.orDie)
    if (!ready) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "staging lost the ready CAS",
      })
    }
    return {
      ref: { [EVENT_PAYLOAD_REF]: { id: prepared.payloadID, count: prepared.chunks.length } },
      claim: {
        payloadID: prepared.payloadID,
        count: prepared.chunks.length,
        stageToken: token,
        stageGeneration: generation,
        contentSha256: prepared.payloadID,
        contentBytes: prepared.contentBytes,
        pinToken,
        pinGeneration: 1,
      },
    } satisfies StagedEventPayload
  }

  if (meta.state === "ready") {
    if (
      meta.content_sha256 !== prepared.payloadID
      || meta.content_bytes !== prepared.contentBytes
      || meta.chunk_count !== prepared.chunks.length
      || !meta.stage_token
    ) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "ready descriptor conflicts with prepared content",
      })
    }
    if (meta.refs > 0) return { ref: { [EVENT_PAYLOAD_REF]: { id: prepared.payloadID, count: meta.chunk_count } }, claim: claimFromMeta(meta) } satisfies StagedEventPayload
    const pinToken = randomUUID()
    const pinned = yield* db
      .get<{ payload_id: string }>(sql`
        UPDATE event_payload_meta
        SET pin_token = ${pinToken},
            pin_generation = 1,
            pin_expires_at = ${now + EVENT_PAYLOAD_STAGE_LEASE_MS},
            time_touched = ${now}
        WHERE payload_id = ${prepared.payloadID}
          AND state = 'ready'
          AND refs = 0
          AND (pin_token IS NULL OR pin_expires_at < ${now})
        RETURNING payload_id
      `)
      .pipe(Effect.orDie)
    if (!pinned) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "ready payload is pinned by another stager",
      })
    }
    return {
      ref: { [EVENT_PAYLOAD_REF]: { id: prepared.payloadID, count: meta.chunk_count } },
      claim: claimFromMeta(meta, { token: pinToken, generation: 1 }),
    } satisfies StagedEventPayload
  }

  if (meta.state === "staging") {
    if (meta.refs !== 0) {
      throw new EventPayloadRehydrateError({ payloadID: prepared.payloadID, reason: "staging row has refs" })
    }
    if (meta.stage_expires_at !== null && meta.stage_expires_at > now && meta.stage_token !== token) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "staging lease is held by another process",
      })
    }
    if (meta.stage_expires_at === null || meta.stage_expires_at <= now || meta.stage_token !== token) {
      const nextToken = randomUUID()
      const nextGeneration = meta.stage_generation + 1
      const taken = yield* db
        .get<{ payload_id: string }>(sql`
          UPDATE event_payload_meta
          SET stage_token = ${nextToken},
              stage_generation = ${nextGeneration},
              stage_expires_at = ${now + EVENT_PAYLOAD_STAGE_LEASE_MS},
              time_touched = ${now}
          WHERE payload_id = ${prepared.payloadID}
            AND state = 'staging'
            AND refs = 0
            AND stage_generation = ${meta.stage_generation}
            AND stage_token = ${meta.stage_token}
            AND (stage_expires_at IS NULL OR stage_expires_at <= ${now})
          RETURNING payload_id
        `)
        .pipe(Effect.orDie)
      if (!taken) {
        throw new EventPayloadRehydrateError({
          payloadID: prepared.payloadID,
          reason: "staging takeover lost the CAS",
        })
      }
      token = nextToken
      generation = nextGeneration
    } else {
      token = meta.stage_token!
      generation = meta.stage_generation
    }
    yield* writePreparedChunks(db, prepared, token, now)
    yield* verifyPreparedChunks(db, prepared)
    const pinToken = randomUUID()
    const ready = yield* db
      .get<{ payload_id: string }>(sql`
        UPDATE event_payload_meta
        SET state = 'ready',
            ready_origin = 'staged',
            content_sha256 = ${prepared.payloadID},
            content_bytes = ${prepared.contentBytes},
            ready_at = ${now},
            stage_expires_at = NULL,
            pin_token = ${pinToken},
            pin_generation = 1,
            pin_expires_at = ${now + EVENT_PAYLOAD_STAGE_LEASE_MS},
            time_touched = ${now}
        WHERE payload_id = ${prepared.payloadID}
          AND state = 'staging'
          AND refs = 0
          AND stage_token = ${token}
          AND stage_generation = ${generation}
        RETURNING payload_id
      `)
      .pipe(Effect.orDie)
    if (!ready) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "staging lost the ready CAS",
      })
    }
    return {
      ref: { [EVENT_PAYLOAD_REF]: { id: prepared.payloadID, count: prepared.chunks.length } },
      claim: {
        payloadID: prepared.payloadID,
        count: prepared.chunks.length,
        stageToken: token,
        stageGeneration: generation,
        contentSha256: prepared.payloadID,
        contentBytes: prepared.contentBytes,
        pinToken,
        pinGeneration: 1,
      },
    } satisfies StagedEventPayload
  }

  if (meta.state === "legacy") {
    return yield* Effect.gen(function* () {
    const rows = yield* db
      .select({
        index: EventPayloadChunkTable.chunk_index,
        text: EventPayloadChunkTable.text,
        stageToken: EventPayloadChunkTable.stage_token,
        reclaimToken: EventPayloadChunkTable.reclaim_token,
        utf16: EventPayloadChunkTable.utf16_units,
        utf8: EventPayloadChunkTable.utf8_bytes,
      })
      .from(EventPayloadChunkTable)
      .where(eq(EventPayloadChunkTable.payload_id, prepared.payloadID))
      .orderBy(asc(EventPayloadChunkTable.chunk_index))
      .all()
      .pipe(Effect.orDie)
    if (rows.some((row) => row.stageToken !== null || row.reclaimToken !== null)) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "legacy payload chunk token conflict",
      })
    }
    if (meta.chunk_count !== prepared.chunks.length) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "legacy payload metadata chunk_count mismatch",
      })
    }
    if (meta.refs === 0 && rows.length < prepared.chunks.length) {
      const prefixMatches = rows.every(
        (row, index) =>
          row.index === index
          && row.text === prepared.chunks[index]
          && row.reclaimToken === null
          && (row.utf16 === null || row.utf16 === prepared.chunks[index]!.length)
          && (row.utf8 === null || row.utf8 === prepared.chunkUtf8Bytes[index]),
      )
      if (prefixMatches) {
        const nextToken = randomUUID()
        const nextGeneration = meta.stage_generation + 1
        const adopted = yield* db
          .get<{ payload_id: string }>(sql`
            UPDATE event_payload_meta
            SET state = 'staging',
                stage_token = ${nextToken},
                stage_generation = ${nextGeneration},
                stage_expires_at = ${now + EVENT_PAYLOAD_STAGE_LEASE_MS},
                time_touched = ${now}
            WHERE payload_id = ${prepared.payloadID}
              AND state = 'legacy'
              AND refs = 0
            RETURNING payload_id
          `)
          .pipe(Effect.orDie)
        if (!adopted) {
          throw new EventPayloadRehydrateError({
            payloadID: prepared.payloadID,
            reason: "legacy adoption lost the staging CAS",
          })
        }
        yield* writePreparedChunks(db, prepared, nextToken, now)
        yield* verifyPreparedChunks(db, prepared)
        const pinToken = randomUUID()
        const ready = yield* db
          .get<{ payload_id: string }>(sql`
            UPDATE event_payload_meta
            SET state = 'ready',
                ready_origin = 'staged',
                content_sha256 = ${prepared.payloadID},
                content_bytes = ${prepared.contentBytes},
                ready_at = ${now},
                stage_expires_at = NULL,
                pin_token = ${pinToken},
                pin_generation = 1,
                pin_expires_at = ${now + EVENT_PAYLOAD_STAGE_LEASE_MS},
                time_touched = ${now}
            WHERE payload_id = ${prepared.payloadID}
              AND state = 'staging'
              AND refs = 0
              AND stage_token = ${nextToken}
              AND stage_generation = ${nextGeneration}
            RETURNING payload_id
          `)
          .pipe(Effect.orDie)
        if (!ready) {
          throw new EventPayloadRehydrateError({
            payloadID: prepared.payloadID,
            reason: "legacy adoption lost the ready CAS",
          })
        }
        return {
          ref: { [EVENT_PAYLOAD_REF]: { id: prepared.payloadID, count: prepared.chunks.length } },
          claim: {
            payloadID: prepared.payloadID,
            count: prepared.chunks.length,
            stageToken: nextToken,
            stageGeneration: nextGeneration,
            contentSha256: prepared.payloadID,
            contentBytes: prepared.contentBytes,
            pinToken,
            pinGeneration: 1,
          },
        } satisfies StagedEventPayload
      }
    }
    if (rows.length !== prepared.chunks.length) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "legacy payload is incomplete; prefix repair is not enabled",
      })
    }
    const hash = createHash("sha256")
    let bytes = 0
    for (let index = 0; index < rows.length; index++) {
      if (rows[index]!.index !== index || rows[index]!.text !== prepared.chunks[index]) {
        throw new EventPayloadRehydrateError({
          payloadID: prepared.payloadID,
          reason: "legacy payload conflicts with prepared content",
        })
      }
      hash.update(rows[index]!.text, "utf8")
      bytes += Buffer.byteLength(rows[index]!.text, "utf8")
    }
    if (hash.digest("hex") !== prepared.payloadID || bytes !== prepared.contentBytes) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "legacy payload hash/byte length mismatch",
      })
    }
    const pinToken = meta.refs === 0 ? randomUUID() : undefined
    const promoted = yield* db
      .get<{ payload_id: string }>(sql`
        UPDATE event_payload_meta
        SET state = 'ready',
            ready_origin = 'verified_legacy',
            stage_token = ${token},
            stage_generation = ${meta.stage_generation + 1},
            stage_expires_at = ${now + EVENT_PAYLOAD_STAGE_LEASE_MS},
            content_sha256 = ${prepared.payloadID},
            content_bytes = ${prepared.contentBytes},
            ready_at = ${now},
            pin_token = ${pinToken ?? null},
            pin_generation = ${pinToken ? 1 : null},
            pin_expires_at = ${pinToken ? now + EVENT_PAYLOAD_STAGE_LEASE_MS : null},
            time_touched = ${now}
        WHERE payload_id = ${prepared.payloadID}
          AND state = 'legacy'
          AND refs = ${meta.refs}
        RETURNING payload_id
      `)
      .pipe(Effect.orDie)
    if (!promoted) {
      throw new EventPayloadRehydrateError({
        payloadID: prepared.payloadID,
        reason: "legacy promotion lost the CAS",
      })
    }
    return {
      ref: { [EVENT_PAYLOAD_REF]: { id: prepared.payloadID, count: prepared.chunks.length } },
      claim: {
        payloadID: prepared.payloadID,
        count: prepared.chunks.length,
        stageToken: token,
        stageGeneration: meta.stage_generation + 1,
        contentSha256: prepared.payloadID,
        contentBytes: prepared.contentBytes,
        ...(pinToken ? { pinToken, pinGeneration: 1 } : {}),
      },
    } satisfies StagedEventPayload
    }).pipe(
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause)
        const reason = error instanceof EventPayloadRehydrateError ? error.reason : ""
        if (error instanceof EventPayloadRehydrateError && reason.includes("legacy payload")) {
          return Effect.gen(function* () {
            if (meta.refs > 0) {
              yield* db
                .get<{ payload_id: string }>(sql`
                  UPDATE event_payload_meta
                  SET state = 'legacy_corrupt',
                      time_touched = ${now}
                  WHERE payload_id = ${prepared.payloadID}
                    AND state = 'legacy'
                    AND refs > 0
                  RETURNING payload_id
                `)
                .pipe(Effect.orDie)
            } else {
              yield* db
                .get<{ payload_id: string }>(sql`
                  UPDATE event_payload_meta
                  SET state = 'quarantined',
                      time_touched = ${now}
                  WHERE payload_id = ${prepared.payloadID}
                    AND state = 'legacy'
                    AND refs = 0
                  RETURNING payload_id
                `)
                .pipe(Effect.orDie)
            }
            return yield* Effect.failCause(cause)
          })
        }
        return Effect.failCause(cause)
      }),
    )
  }

  throw new EventPayloadRehydrateError({
    payloadID: prepared.payloadID,
    reason: `payload state ${meta.state} is not stageable`,
  })
})

export const stageEventPayloadV3 = Effect.fnUntraced(function* (db: DatabaseShape, text: string) {
  const prepared = prepareEventPayload(text)
  if (!prepared) return undefined
  return yield* stagePreparedEventPayload(db, prepared)
})

/** Claim one staged ready payload inside the event writer transaction. */
export const claimEventPayloadRef = Effect.fnUntraced(function* (
  db: Pick<DatabaseShape, "get">,
  claim: EventPayloadClaim,
) {
  const now = Date.now()
  const claimed = yield* db
    .get<{ refs: number }>(sql`
      UPDATE event_payload_meta
      SET refs = refs + 1,
          last_claim_token = ${randomUUID()},
          pin_token = NULL,
          pin_generation = NULL,
          pin_expires_at = NULL,
          time_touched = ${now}
      WHERE payload_id = ${claim.payloadID}
        AND state = 'ready'
        AND chunk_count = ${claim.count}
        AND stage_token = ${claim.stageToken}
        AND stage_generation = ${claim.stageGeneration}
        AND content_sha256 = ${claim.contentSha256}
        AND content_bytes = ${claim.contentBytes}
        AND (
          (refs = 0
            AND pin_token = ${claim.pinToken ?? null}
            AND pin_generation = ${claim.pinGeneration ?? null}
            AND pin_expires_at > ${now})
          OR refs > 0
        )
      RETURNING refs
    `)
    .pipe(Effect.orDie)
  if (!claimed) {
    throw new EventPayloadRehydrateError({
      payloadID: claim.payloadID,
      reason: "staged payload claim failed its ready/token/generation/pin CAS",
    })
  }
})
