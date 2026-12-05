export * as EventV2 from "./event"

import { Cause, Context, Duration, Effect, Layer, Option, PubSub, Queue, Result, Schema, Stream } from "effect"
import { Event } from "@opencode-ai/schema/event"
import type { Data, Definition, Payload } from "@opencode-ai/schema/event"
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm"
import { Database, isHistoryConnection } from "./database/database"
import type { DatabaseShape } from "./database/database"
import {
  decodeValueBytesObject,
  isV4Frame,
  v4SegmentDecompressors,
  OCDBFrameError,
  isV5Frame,
  parseV5Header,
  decodeV5Correction,
  applyV5Correction,
  decodeValueBytesRaw,
  preencodeJson,
  preencodedJsonText,
} from "./database/json-codec"
import { decompressValueAsync, shouldUseDecompressPool } from "./database/decompress-pool"
import { rehydrateCacheBudget } from "./database/rehydrate-cache-budget"
import {
  EventPayloadChunkTable,
  EventPayloadMetaTable,
  EventSequenceTable,
  EventTable,
  EventValueTable,
} from "./event/sql"
import { Flag } from "./flag/flag"
import { EventTrace } from "./event-trace"
import { Location } from "./location"
import { makeGlobalNode } from "./effect/app-node"
import { Flock } from "./util/flock"
import { makeSqliteMaintenanceQuietGate } from "./database/sqlite-maintenance"
import { RUNTIME_LOCK_DIRNAME } from "./storage-identity"
import { dirname, join } from "node:path"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { Durable } from "@opencode-ai/schema/durable-event-manifest"
import { estimateEventBytes } from "./event-replay"
import { indexSemanticEvent } from "./database/chunk-semantic"
import { isCompactedSequence, loadCompaction, recordCompactedSequences } from "./database/chunk-compaction"
import {
  claimEventPayloadRef,
  decrementEventPayloadRefs,
  EVENT_PAYLOAD_REF,
  EventPayloadRehydrateError,
  eventPayloadContractEnabled,
  incrementEventPayloadRef,
  type EventPayloadRef,
  isEventPayloadRef,
  reclaimOrphanedEventPayloads,
  rehydrateStagedEventPayloads,
  stageEventPayloadV3,
  type StagedEventPayload,
} from "./event-payload"

export { EventPayloadRehydrateError } from "./event-payload"

const streamingDecoder = new TextDecoder()
type DatabaseReader = Pick<DatabaseShape, "select">

export const ID = Event.ID
export type ID = import("@opencode-ai/schema/event").ID
export type { Data, Definition, Payload } from "@opencode-ai/schema/event"

export type Subscriber<D extends Definition = Definition> = (event: Payload<D>, writer?: DatabaseShape) => Effect.Effect<void>
export type Unsubscribe = Effect.Effect<void>

export const latestSequence = Effect.fn("EventV2.latestSequence")(function* (
  db: DatabaseReader,
  aggregateID: string,
) {
  const row = yield* db
    .select({ seq: EventSequenceTable.seq })
    .from(EventSequenceTable)
    .where(eq(EventSequenceTable.aggregate_id, aggregateID))
    .get()
    .pipe(Effect.orDie)
  return row?.seq ?? -1
})

export type SerializedEvent = {
  readonly id: ID
  readonly type: string
  readonly seq: number
  readonly aggregateID: string
  readonly data: Record<string, unknown>
}

export class InvalidDurableEventError extends Schema.TaggedErrorClass<InvalidDurableEventError>()(
  "EventV2.InvalidDurableEvent",
  {
    type: Schema.String,
    message: Schema.String,
  },
) {}

/** Internal outbox writer rejected before any durable write. */
export class OutboxWriterRejected extends Schema.TaggedErrorClass<OutboxWriterRejected>()(
  "EventV2.OutboxWriterRejected",
  { reason: Schema.String },
) {}

/** Opt-in atomic-admission conflict. Raised before any new durable write. */
export class AtomicSeamConflict extends Schema.TaggedErrorClass<AtomicSeamConflict>()(
  "EventV2.AtomicSeamConflict",
  { eventID: Schema.String, reason: Schema.String },
) {}

/** Opt-in atomic admission refuses staged/jumbo payloads until staged ownership is verified. */
export class AtomicSeamStagedPayloadOpen extends Schema.TaggedErrorClass<AtomicSeamStagedPayloadOpen>()(
  "EventV2.AtomicSeamStagedPayloadOpen",
  { codeUnits: Schema.Int },
) {}

/** Opt-in atomic admission can suppress a new event after its own fence refuses. */
export class AtomicSeamSuppressed extends Schema.TaggedErrorClass<AtomicSeamSuppressed>()(
  "EventV2.AtomicSeamSuppressed",
  { reason: Schema.Literals(["already_settled"]) },
) {}

/** Opt-in atomic admission could not prove the commit outcome; reconcile by event id. */
export class AtomicSeamUnknown extends Schema.TaggedErrorClass<AtomicSeamUnknown>()(
  "EventV2.AtomicSeamUnknown",
  { eventID: Schema.String, reason: Schema.String, cause: Schema.Unknown },
) {}

/**
 * Rehydration analog of json-codec's OCDBFrameError. Raised when a
 * `{"$cdbRef": "<id>"}` reference in `event.data` cannot be resolved to an
 * `event_value` row (dangling/corrupt). We FAIL CLOSED and never synthesize a
 * value — surfacing the break is safer than returning a plausible-but-wrong
 * payload.
 */
export class CdbRehydrateError extends Schema.TaggedErrorClass<CdbRehydrateError>()("EventV2.CdbRehydrateError", {
  aggregateID: Schema.String,
  valueID: Schema.String,
  reason: Schema.String,
}) {}

const CDB_REF = "$cdbRef"
// Bound each implicit SQLite writer transaction to at most ~768 KiB even for
// three-byte UTF-8 BMP code points. ASCII/base64 payloads are exactly 256 KiB.
// A trailing high surrogate is carried into the next chunk so round-trip UTF-8
// encoding never substitutes U+FFFD at a chunk boundary.
const EVENT_PAYLOAD_CHUNK_CHARS = 256 * 1024

/**
 * A promoted reference is EXACTLY `{"$cdbRef": "<value_id>"}` — a sole-key JSON
 * object. Requiring the sole key means a real payload that merely happens to
 * contain a `$cdbRef` field is never mistaken for a reference (it stays inline;
 * the hot path is unaffected).
 */
function isCdbRef(data: unknown): data is { readonly [CDB_REF]: string } {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false
  const record = data as Record<string, unknown>
  if (Object.keys(record).length !== 1) return false
  return typeof record[CDB_REF] === "string"
}

function payloadChunkEnd(text: string, start: number) {
  let end = Math.min(text.length, start + EVENT_PAYLOAD_CHUNK_CHARS)
  if (end < text.length) {
    const tail = text.charCodeAt(end - 1)
    if (tail >= 0xd800 && tail <= 0xdbff) end -= 1
  }
  return end
}

/**
 * Stage an oversized canonical event body in short, independently committed
 * chunks. The semantic event is still committed atomically later; these rows
 * are unreachable until its tiny content-addressed reference is inserted.
 */
const stageEventPayload = Effect.fnUntraced(function* (db: DatabaseShape, text: string) {
  if (text.length <= EVENT_PAYLOAD_CHUNK_CHARS) return undefined

  const chunks: string[] = []
  const hash = createHash("sha256")
  for (let start = 0; start < text.length; ) {
    const end = payloadChunkEnd(text, start)
    const chunk = text.slice(start, end)
    chunks.push(chunk)
    hash.update(chunk, "utf8")
    start = end
    // Hashing/slicing a very large payload must not itself become one long JS
    // turn before the cooperative SQLite phase even starts.
    if (chunks.length % 8 === 0 && start < text.length) yield* Effect.yieldNow
  }
  const payloadID = hash.digest("hex")
  const touched = Date.now()

  // Publish-independent staging is intentionally allowed, so record a tiny
  // zero-ref lifecycle row first. If the process dies before the semantic
  // event commits, a later startup can distinguish this orphan from a payload
  // referenced by one or more durable events without scanning the event log.
  yield* db
    .insert(EventPayloadMetaTable)
    .values({ payload_id: payloadID, chunk_count: chunks.length, refs: 0, time_touched: touched })
    .onConflictDoUpdate({
      target: EventPayloadMetaTable.payload_id,
      set: { time_touched: touched },
    })
    .run()
    .pipe(Effect.orDie)

  // Identical jumbo payloads are naturally deduplicated. Count first so a
  // fully staged prior value avoids all writer work; a partial crash residue is
  // repaired by the idempotent inserts below.
  const existing = yield* db
    .select({ count: EventPayloadChunkTable.chunk_index })
    .from(EventPayloadChunkTable)
    .where(eq(EventPayloadChunkTable.payload_id, payloadID))
    .all()
    .pipe(Effect.orDie)
  if (existing.length !== chunks.length) {
    const created = Date.now()
    for (let index = 0; index < chunks.length; index++) {
      yield* db
        .insert(EventPayloadChunkTable)
        .values({ payload_id: payloadID, chunk_index: index, text: chunks[index]!, time_created: created })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      // Release both the native connection permit and the Effect scheduler
      // between bounded writes so another Session's tiny durable commit can run.
      if (index + 1 < chunks.length) yield* Effect.yieldNow
    }
  }

  return { [EVENT_PAYLOAD_REF]: { id: payloadID, count: chunks.length } } satisfies EventPayloadRef
})

/**
 * Epoch-3 HOT-VALUE rehydration cache: a per-database, size-bounded,
 * frequency-aware cache of `(aggregate_id, value_id)` -> decoded payload.
 *
 * - HOT-VALUE (ANVIL Experiment R): entries are weighted by `event_value.refs`
 *   (how many events share the payload). Eviction discards the LOWEST-refs
 *   entry first, so the most-referenced payloads — the "compiled hot set" —
 *   stay PRE-DECODED (parsed object) and replay at ZERO decompress + ZERO
 *   JSON.parse. A generic LRU would evict them under read churn; this does not.
 * - LOGICALLY BOUNDED: capped at `REHYDRATE_CACHE_MAX_ENTRIES` entries and
 *   `REHYDRATE_CACHE_MAX_BYTES` of source `raw_len`. This is an admission
 *   budget, NOT a JS heap/RSS estimate: parsed objects and runtime-managed
 *   strings can retain several times their UTF-8 source bytes. Keep the raw-byte
 *   charge observable and do not describe this setting as a process-memory cap.
 * - VALIDATED: a cached payload is byte-identical to the original. Frames are
 *   CRC-verified by `decodeValueBytesObject`; raw BLOBs are SHA-256 verified
 *   against `event_value.sha256` at decode time, so the memoized object is safe
 *   to reuse across reads.
 * - PER-DB: keyed by the live db instance via WeakMap, so distinct databases
 *   never share entries and the cache is GC'd with the connection.
 */
const REHYDRATE_CACHE_MAX_ENTRIES = 1024
const REHYDRATE_CACHE_MAX_BYTES = 64 * 1024 * 1024 // 64 MiB of raw payload bytes

interface RehydrateEntry {
  readonly value: unknown
  readonly bytes: number
  readonly refs: number
}

class RehydrateCache {
  private readonly map = new Map<string, RehydrateEntry>()
  private totalBytes = 0
  // Per-db observability. The cache is keyed by the live db via WeakMap, so
  // stats are scoped to one connection — never a process-wide sum that would
  // over-count when several db instances coexist (e.g. across test runs).
  hits = 0
  misses = 0
  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
  ) {}

  get(key: string): unknown | undefined {
    const entry = this.map.get(key)
    if (entry === undefined) return undefined
    // Recency touch (secondary signal); eviction is driven by refs, not order.
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  set(key: string, value: unknown, bytes: number, refs: number): void {
    const existing = this.map.get(key)
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes
      this.map.delete(key)
    }
    this.map.set(key, { value, bytes, refs })
    this.totalBytes += bytes
    this.evict()
  }

  // Evict the lowest-refs entry first (LRU tiebreak among equal refs), so the
  // high-refs hot set survives read churn that would evict it from a plain LRU.
  // Strictly enforces `map.size <= maxEntries` after every write.
  private evict(): void {
    while (this.map.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      let victim: string | undefined
      let victimRefs = Infinity
      for (const [k, e] of this.map) {
        if (e.refs < victimRefs) {
          victimRefs = e.refs
          victim = k
        }
      }
      if (victim === undefined) break
      const evicted = this.map.get(victim)
      if (evicted) this.totalBytes -= evicted.bytes
      this.map.delete(victim)
    }
  }

  get size(): number {
    return this.map.size
  }

  get chargedBytes(): number {
    return this.totalBytes
  }
}

const rehydrateCache = new WeakMap<object, RehydrateCache>()

const rehydrateCacheKey = (aggregateID: string, valueID: string) => `${aggregateID} ${valueID}`

/**
 * Epoch-3 rehydration cache stats for a SPECIFIC database connection. The cache
 * is per-db (keyed by the live db via WeakMap), so stats are scoped to `db` —
 * this is what callers/tests should assert against, not a process-wide sum.
 */
export const rehydrateCacheStats = (db: object) => {
  const cache = rehydrateCache.get(db)
  if (cache === undefined) return { hits: 0, misses: 0, entries: 0, chargedBytes: 0 }
  return { hits: cache.hits, misses: cache.misses, entries: cache.size, chargedBytes: cache.chargedBytes }
}

/**
 * Resolve a single `$cdbRef` `value_id` against `event_value`: look up the row,
 * decode (frame or raw), SHA-256-validate against the stored hash, and return
 * the canonical payload. Shared by `rehydrateEvents` (event.data) and the #8
 * OPCL projection columns (session_message.data / message.data /
 * session.summary_diffs). Lookups use the table's real composite identity
 * `(aggregate_id, value_id)` instead of relying on a value-id naming convention.
 *
 * - FAIL-CLOSED by default: a dangling/corrupt ref throws `CdbRehydrateError`.
 * - `failSoft` (used for `session.summary_diffs`, Q4): returns `undefined`
 *   instead of throwing, so the caller can regenerate from event history.
 * - Cached per-db (refs-weighted) like the event.data path.
 */
export const resolveCdbRef = Effect.fn("EventV2.resolveCdbRef")(function* (
  db: DatabaseReader,
  aggregateID: string,
  valueID: string,
  opts?: { readonly failSoft?: boolean },
) {
  const failSoft = opts?.failSoft ?? false
  let cache = rehydrateCache.get(db)
  if (cache === undefined) {
    // The single-ref reader must honor the SAME bounded policy as the batch
    // reader. Whichever path creates this per-DB cache first owns its budget.
    cache = new RehydrateCache(REHYDRATE_CACHE_ENTRIES, REHYDRATE_CACHE_BYTES)
    rehydrateCache.set(db, cache)
  }
  const cacheKey = rehydrateCacheKey(aggregateID, valueID)
  const cached = cache.get(cacheKey)
  if (cached !== undefined) {
    cache.hits++
    return cached
  }
  cache.misses++
  const stored = yield* db
    .select({
      bytes: EventValueTable.bytes,
      sha256: EventValueTable.sha256,
      rawLen: EventValueTable.raw_len,
      refs: EventValueTable.refs,
    })
    .from(EventValueTable)
    .where(and(eq(EventValueTable.aggregate_id, aggregateID), eq(EventValueTable.value_id, valueID)))
    .all()
    .pipe(Effect.orDie)
  if (stored.length === 0) {
    if (failSoft) return undefined
    throw new CdbRehydrateError({ aggregateID, valueID, reason: "no event_value row for $cdbRef" })
  }
  const row = stored[0]
  const bytes = row.bytes as Uint8Array
  // v5 delta_ref frame (epoch-4 #10): the stored bytes are a sparse correction
  // against a base value in event_value. Load the base, apply the correction,
  // and SHA-validate the reconstructed payload. Fail-closed on a missing base
  // (quarantined by the ops-v2 repair path) — never silent degrade.
  if (isV5Frame(bytes)) {
    const header = parseV5Header(bytes)
    const baseRow = yield* db
      .select({ bytes: EventValueTable.bytes })
      .from(EventValueTable)
      .where(and(eq(EventValueTable.aggregate_id, aggregateID), eq(EventValueTable.value_id, header.baseValueId)))
      .all()
      .pipe(Effect.orDie)
    if (baseRow.length === 0) {
      if (failSoft) return undefined
      throw new CdbRehydrateError({ aggregateID, valueID, reason: "delta_ref base missing" })
    }
    const baseRaw = decodeValueBytesRaw(baseRow[0].bytes as Uint8Array)
    const correction = decodeV5Correction(header.correction, header.codec, header.storedCrc)
    const raw = applyV5Correction(baseRaw, correction, header.totalRawLen)
    const actualSha = createHash("sha256").update(raw).digest("hex")
    if (actualSha !== row.sha256) {
      if (failSoft) return undefined
      throw new CdbRehydrateError({ aggregateID, valueID, reason: "sha256 mismatch for delta_ref payload" })
    }
    const value = JSON.parse(streamingDecoder.decode(raw))
    cache.set(cacheKey, value, header.totalRawLen, row.refs)
    return value
  }
  const useWorkers = Flag.OPENCODE_SEAL_WORKERS
  const decoded =
    useWorkers && shouldUseDecompressPool(bytes)
      ? yield* Effect.promise(() => decompressValueAsync(bytes))
      : yield* decodeValueBytesObjectStreaming(bytes)
  const { value, raw } = decoded
  const actualSha = createHash("sha256").update(raw).digest("hex")
  if (actualSha !== row.sha256) {
    if (failSoft) return undefined
    throw new CdbRehydrateError({ aggregateID, valueID, reason: "sha256 mismatch for event_value payload" })
  }
  cache.set(cacheKey, value, row.rawLen, row.refs)
  return value
})

/**
 * #8 OPCL read path: resolve a `$cdbRef` in a collapsed projection column back
 * to its canonical payload. Gated on `Flag.OPENCODE_OPCL` (default OFF) — when
 * off, the value passes through untouched (no event_value lookup).
 *
 * - `session_message.data` / `message.data`: FAIL-CLOSED (a dangling ref throws
 *   `CdbRehydrateError`, consistent with event.data).
 * - `session.summary_diffs`: FAIL-SOFT (Q4) — a dangling ref returns `undefined`
 *   so the caller regenerates from event history instead of throwing.
 */
export const resolveProjectionRef = Effect.fn("EventV2.resolveProjectionRef")(function* (
  db: DatabaseReader,
  aggregateID: string,
  column: "session_message.data" | "message.data" | "session.summary_diffs" | "part.data",
  value: unknown,
) {
  if (!Flag.OPENCODE_OPCL) return value
  if (value === null || typeof value !== "object" || !isCdbRef(value)) return value
  const valueID = (value as Record<string, string>)[CDB_REF]
  if (column === "session.summary_diffs") {
    const resolved = yield* resolveCdbRef(db, aggregateID, valueID, { failSoft: true })
    if (resolved !== undefined) return resolved
    // Q4 fail-soft: regenerate from event history. A dangling/missing ref
    // returns `undefined` (caller sees no diffs) rather than throwing,
    // because summary_diffs are regenerable from git/snapshot. Log a
    // warning with the session id so the miss is observable.
    yield* Effect.logWarning(`session.summary_diffs ref unresolved for session ${aggregateID} (value_id=${valueID})`)
    return undefined
  }
  return yield* resolveCdbRef(db, aggregateID, valueID, { failSoft: false })
})

/** Test helper: reset the hit/miss counters for a specific db's cache. */
export const resetRehydrateCacheStats = (db: object) => {
  const cache = rehydrateCache.get(db)
  if (cache !== undefined) {
    cache.hits = 0
    cache.misses = 0
  }
}

/** Test helper: drop a specific db's rehydration cache entirely. */
export const resetRehydrateCache = (db: object) => {
  rehydrateCache.delete(db)
}

/**
 * Per-device cache tuning. Read once at module load; preserve defaults while
 * refusing NaN, Infinity, and effectively unbounded environment overrides.
 * raw_len/source bytes are NOT a measured parsed-object heap budget.
 */
const { entries: REHYDRATE_CACHE_ENTRIES, rawBytes: REHYDRATE_CACHE_BYTES } = rehydrateCacheBudget({
  entries: process.env.OPENCODE_SEAL_CACHE_ENTRIES,
  rawMiB: process.env.OPENCODE_SEAL_CACHE_BYTES_MB,
})

/** Epoch-3 rehydration cache capacity (entries). Exposed for tests. */
export const REHYDRATE_CACHE_CAP_ENTRIES = REHYDRATE_CACHE_MAX_ENTRIES

/**
 * Incremental v4 decompression for the inline read path (ANVIL Experiment M2):
 * decompresses a v4 SEGMENTED frame one segment at a time, yielding between
 * segments via Effect.yieldNow so the event loop stays responsive during a
 * ~120ms jumbo decode (workers-off fallback; the worker-pool path is already
 * off-main-thread). Non-v4 frames and raw BLOBs decode in one sync pass via
 * decodeValueBytesObject.
 */
export const decodeValueBytesObjectStreaming = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    if (!isV4Frame(bytes)) return decodeValueBytesObject(bytes)
    const codec = bytes[5]
    const { totalRawLen, decompressors } = v4SegmentDecompressors(bytes, codec)
    const parts: Uint8Array[] = []
    let total = 0
    for (const decompress of decompressors) {
      const raw = decompress()
      parts.push(raw)
      total += raw.byteLength
      // Yield between segments so a 32MiB v4 frame doesn't block the read fiber
      // for ~120ms on the inline path.
      yield* Effect.yieldNow
    }
    if (total !== totalRawLen) throw new OCDBFrameError(`corrupt frame: expected ${totalRawLen}, got ${total}`)
    const out = new Uint8Array(total)
    let o = 0
    for (const part of parts) {
      out.set(part, o)
      o += part.byteLength
    }
    return { value: JSON.parse(streamingDecoder.decode(out)), raw: out }
  })

/**
 * Epoch-3 rehydration step for the event read path. Given rows materialized
 * from `event` (with `data` already parsed by the column's fromDriver), splice
 * any `{"$cdbRef": "<id>"}` references back to their full payloads, byte-exact.
 *
 * - HOT PATH: when `OPENCODE_SEAL_DEDUP` is off, or when no row in the batch is
 *   a reference, this returns the rows untouched with ZERO extra lookup.
 * - BATCHED LOOKUP: referenced value_ids are resolved in ONE `IN (...)` query
 *   against `event_value` for the aggregate — O(1) per read regardless of how
 *   many references share a payload.
 * - FUSED DECODE (ANVIL M): each referenced value is decompressed + JSON-parsed
 *   + sha256-validated in a single pass (`decodeValueBytesObject`), with no
 *   intermediate string kept alive and no re-encode for the integrity check.
 *   v4 SEGMENTED frames (>4MiB) decompress incrementally via
 *   `decodeValueBytesObjectStreaming` — one segment at a time with
 *   Effect.yieldNow between segments, so a ~120ms jumbo decode doesn't block
 *   the read fiber on the inline path (workers-off fallback; the worker-pool
 *   path is already off-main-thread).
 * - HOT-VALUE CACHE (ANVIL R): decoded payloads are memoized per
 *   (aggregate_id, value_id), weighted by `refs`, so the most-referenced
 *   payloads replay at ZERO decompress + ZERO JSON.parse.
 * - FAIL-CLOSED: a reference with no matching `event_value` row, or whose bytes
 *   fail sha256 validation, throws CdbRehydrateError rather than returning a
 *   fabricated value.
 */
export const rehydrateEvents = Effect.fn("EventV2.rehydrateEvents")(function* <
  R extends { readonly data: Record<string, unknown> },
>(db: DatabaseReader, aggregateID: string, rows: ReadonlyArray<R>) {
  const source = yield* rehydrateStagedEventPayloads(db, rows)
  if (!Flag.OPENCODE_SEAL_DEDUP) return source

  const refs: Array<{ row: R; valueID: string }> = []
  for (const row of source) {
    if (isCdbRef(row.data)) refs.push({ row, valueID: row.data[CDB_REF] })
  }
  if (refs.length === 0) return source

  let cache = rehydrateCache.get(db)
  if (cache === undefined) {
    cache = new RehydrateCache(REHYDRATE_CACHE_ENTRIES, REHYDRATE_CACHE_BYTES)
    rehydrateCache.set(db, cache)
  }

  // Split references into cache hits and misses BEFORE touching event_value.
  // A decoded cache hit is already CRC/SHA validated and immutable, so fetching
  // its BLOB again merely to discover that no decode is needed defeats the
  // large-value heap's warm-read locality. Only misses reach SQLite.
  // Misses are deduped by value_id: under dedup many events share one payload,
  // so we decode each unique payload ONCE (also avoids transferring the same
  // underlying buffer to the worker pool more than once, which would detach it).
  const missSet = new Set<string>()
  const resolved = new Map<string, unknown>()
  for (const ref of refs) {
    const valueID = ref.valueID
    const cached = cache.get(rehydrateCacheKey(aggregateID, valueID))
    if (cached !== undefined) {
      cache.hits++
      resolved.set(valueID, cached)
    } else {
      missSet.add(valueID)
    }
  }
  cache.misses += missSet.size
  const misses = Array.from(missSet)

  const stored =
    misses.length === 0
      ? []
      : yield* db
          .select({
            valueID: EventValueTable.value_id,
            bytes: EventValueTable.bytes,
            sha256: EventValueTable.sha256,
            rawLen: EventValueTable.raw_len,
            refs: EventValueTable.refs,
          })
          .from(EventValueTable)
          .where(and(eq(EventValueTable.aggregate_id, aggregateID), inArray(EventValueTable.value_id, misses)))
          .all()
          .pipe(Effect.orDie)
  const byID = new Map(stored.map((row) => [row.valueID, row] as const))

  // v5 is reader-only historical compatibility now, but existing databases can
  // contain thousands of delta children. The old path issued one SELECT for
  // every child and decoded a shared base repeatedly. Pre-parse the already
  // loaded children, fetch every missing base in ONE aggregate-scoped query,
  // and memoize reconstructed base bytes for this replay page.
  const v5Headers = new Map<string, ReturnType<typeof parseV5Header>>()
  const baseBytesByID = new Map<string, Uint8Array>()
  const missingBaseIDs = new Set<string>()
  for (const [valueID, row] of byID) {
    const bytes = row.bytes as Uint8Array
    if (!isV5Frame(bytes)) continue
    let header: ReturnType<typeof parseV5Header>
    try {
      header = parseV5Header(bytes)
    } catch (cause) {
      throw new CdbRehydrateError({
        aggregateID,
        valueID,
        reason: `invalid delta_ref header: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
    }
    v5Headers.set(valueID, header)
    const loadedBase = byID.get(header.baseValueId)
    if (loadedBase !== undefined) {
      baseBytesByID.set(header.baseValueId, loadedBase.bytes as Uint8Array)
    } else {
      missingBaseIDs.add(header.baseValueId)
    }
  }

  if (missingBaseIDs.size > 0) {
    const baseRows = yield* db
      .select({
        valueID: EventValueTable.value_id,
        bytes: EventValueTable.bytes,
      })
      .from(EventValueTable)
      .where(
        and(
          eq(EventValueTable.aggregate_id, aggregateID),
          inArray(EventValueTable.value_id, Array.from(missingBaseIDs)),
        ),
      )
      .all()
      .pipe(Effect.orDie)
    for (const base of baseRows) baseBytesByID.set(base.valueID, base.bytes as Uint8Array)
  }
  const baseRawByID = new Map<string, Uint8Array>()

  // Decompress misses. When `OPENCODE_SEAL_WORKERS` is on, payloads at/above
  // DECOMPRESS_POOL_THRESHOLD (and any batch of them) decompress IN PARALLEL
  // on the worker pool, so a jumbo row (~32MiB / ~120ms sync) or a wide batch
  // never blocks the read fiber on the main thread — the clog the sync path
  // would cause on cold replay. Small payloads decode inline to avoid the
  // worker round-trip overhead. sha256 is validated on the main thread over
  // the returned raw bytes (cheap, ~5–65us) before the value is trusted.
  const useWorkers = Flag.OPENCODE_SEAL_WORKERS
  const decodeOne = (valueID: string) =>
    Effect.gen(function* () {
      const storedRow = byID.get(valueID)
      // FAIL-CLOSED: a dangling/corrupt $cdbRef resolves to no event_value row.
      if (storedRow === undefined) {
        throw new CdbRehydrateError({ aggregateID, valueID, reason: "no event_value row for $cdbRef" })
      }
      const bytes = storedRow.bytes as Uint8Array
      if (isV5Frame(bytes)) {
        const header = v5Headers.get(valueID)
        if (header === undefined) {
          throw new CdbRehydrateError({ aggregateID, valueID, reason: "delta_ref header missing from replay plan" })
        }
        const baseBytes = baseBytesByID.get(header.baseValueId)
        if (baseBytes === undefined) {
          throw new CdbRehydrateError({ aggregateID, valueID, reason: "delta_ref base missing" })
        }
        if (isV5Frame(baseBytes)) {
          throw new CdbRehydrateError({ aggregateID, valueID, reason: "nested delta_ref base is outside the v5 format contract" })
        }
        let baseRaw = baseRawByID.get(header.baseValueId)
        if (baseRaw === undefined) {
          baseRaw = decodeValueBytesRaw(baseBytes)
          baseRawByID.set(header.baseValueId, baseRaw)
        }
        const correction = decodeV5Correction(header.correction, header.codec, header.storedCrc)
        const raw = applyV5Correction(baseRaw, correction, header.totalRawLen)
        const actualSha = createHash("sha256").update(raw).digest("hex")
        if (actualSha !== storedRow.sha256) {
          throw new CdbRehydrateError({ aggregateID, valueID, reason: "sha256 mismatch for delta_ref payload" })
        }
        return {
          valueID,
          value: JSON.parse(streamingDecoder.decode(raw)),
          rawLen: storedRow.rawLen,
          refs: storedRow.refs,
        }
      }
      const decodedBytes =
        useWorkers && shouldUseDecompressPool(bytes)
          ? yield* Effect.promise(() => decompressValueAsync(bytes))
          : yield* decodeValueBytesObjectStreaming(bytes)
      const { value, raw } = decodedBytes
      const actualSha = createHash("sha256").update(raw).digest("hex")
      if (actualSha !== storedRow.sha256) {
        throw new CdbRehydrateError({ aggregateID, valueID, reason: "sha256 mismatch for event_value payload" })
      }
      return { valueID, value, rawLen: storedRow.rawLen, refs: storedRow.refs }
    })
  const decoded = yield* Effect.all(
    misses.map((valueID) => decodeOne(valueID)),
    {
      concurrency: useWorkers ? 16 : 1,
    },
  )
  for (const d of decoded) {
    const key = rehydrateCacheKey(aggregateID, d.valueID)
    cache.set(key, d.value, d.rawLen, d.refs)
    resolved.set(d.valueID, d.value)
  }

  // Splice resolved payloads back into their rows, byte-exact.
  return source.map((row) => {
    if (!isCdbRef(row.data)) return row
    const value = resolved.get(row.data[CDB_REF])
    if (value === undefined) return row
    return { ...row, data: value as Record<string, unknown> }
  })
})

const decodeSerializedEvent = (event: SerializedEvent): Payload => {
  const definition = Durable.get(event.type)
  if (!definition?.durable) {
    throw new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` })
  }
  return {
    id: event.id,
    type: definition.type,
    durable: { aggregateID: event.aggregateID, seq: event.seq, version: definition.durable.version },
    data: Schema.decodeUnknownSync(definition.data)(event.data),
  }
}

export const readAggregate = Effect.fn("EventV2.readAggregate")(function* <A>(
  db: Database.Interface["db"],
  input: {
    readonly aggregateID: string
    readonly after?: number
    readonly limit: number
    readonly manifest: {
      readonly definitions: ReadonlyMap<string, Definition>
      readonly schema: Schema.Decoder<A, never>
    }
  },
) {
  const after = input.after ?? -1
  const rows = yield* db
    .select()
    .from(EventTable)
    .where(
      and(
        eq(EventTable.aggregate_id, input.aggregateID),
        gt(EventTable.seq, after),
        inArray(EventTable.type, Array.from(input.manifest.definitions.keys())),
      ),
    )
    .orderBy(asc(EventTable.seq))
    .limit(input.limit + 1)
    .all()
    .pipe(Effect.orDie)
  const rehydrated = yield* rehydrateEvents(db, input.aggregateID, rows)
  const page = rehydrated.slice(0, input.limit)
  const decode = Schema.decodeUnknownSync(input.manifest.schema)
  const events = page.map((event) =>
    decode({
      id: event.id,
      type: input.manifest.definitions.get(event.type)?.type ?? event.type,
      durable: {
        aggregateID: event.aggregate_id,
        seq: event.seq,
        version: input.manifest.definitions.get(event.type)?.durable?.version,
      },
      data: event.data,
    }),
  )
  return {
    events,
    hasMore: rows.length > input.limit,
  }
})

export class SubscriberOverflowError extends Schema.TaggedErrorClass<SubscriberOverflowError>()(
  "EventV2.SubscriberOverflow",
  { capacity: Schema.Int },
) {}

export const define = Event.define
export const versionedType = Event.versionedType

export interface PublishOptions {
  readonly id?: ID
  readonly metadata?: Record<string, unknown>
  readonly location?: Location.Ref
  /** Validate admission under the durable event's writer transaction, before projectors. Not replayed. */
  readonly admit?: (seq: number, database: DatabaseShape) => Effect.Effect<void>
  /** Local operational projection committed atomically with a new durable event. Not replayed or serialized. */
  readonly commit?: (seq: number) => Effect.Effect<void>
}

/** The outer Core domain transaction owns the final COMMIT acknowledgement.
 * Deliver exactly once only AFTER that transaction succeeds. Never expose
 * this receipt outside trusted Core producers or a real SQL owner. */
export interface DeferredDurablePublication<D extends Definition> {
  readonly event: Payload<D>
  readonly deliverAfterCommit: Effect.Effect<void>
}

export interface PublishWithAdmissionOptions {
  /** Stable event identity. A retry must reuse this exact id. */
  readonly id: ID
  /** Durable sequence owner. A retry must reuse the exact owner. */
  readonly ownerID?: string
  /** Writes the caller's domain rows through the EventV2 transaction. */
  readonly admit: (seq: number, database: DatabaseShape) => Effect.Effect<void>
}

export type PublishWithAdmissionResult<D extends Definition> =
  | { readonly event: Payload<D>; readonly admission: "inserted"; readonly seq: number }
  | { readonly event: Payload<D>; readonly admission: "existing"; readonly seq: number }
  | { readonly admission: "suppressed"; readonly reason: "already_settled" }

export interface Interface {
  readonly publish: <D extends Definition>(
    definition: D,
    data: Data<D>,
    options?: PublishOptions,
  ) => Effect.Effect<Payload<D>>
  /**
   * Trusted nested-domain admission only. Persist the original durable
   * event and projector rows inside the caller's outer SQLite transaction,
   * but defer PubSub and observer delivery until its COMMIT is acknowledged.
   * Must be called within an outer transaction using the SAME Database db.
   * Discard the receipt on rollback or unknown commit outcome.
   */
  readonly publishDeferred: <D extends Definition>(
    definition: D,
    data: Data<D>,
    options?: PublishOptions,
  ) => Effect.Effect<DeferredDurablePublication<D>>
  /**
   * Internal durable-history outbox writer. Only the cached Database.historyDb
   * connection is accepted, and every projector for the event type must be
   * explicitly writer-aware. Normal publish callers must use `publish`.
   */
  readonly publishOutbox: <D extends Definition>(
    definition: D,
    data: Data<D>,
    options: { readonly id: ID; readonly writer: DatabaseShape; readonly admit?: (seq: number, database: DatabaseShape) => Effect.Effect<void> },
  ) => Effect.Effect<Payload<D>, OutboxWriterRejected>
  /**
   * Opt-in atomic admission. Checks the stable event id inside the same
   * immediate transaction and returns `existing` without a second event or
   * notification; a divergent id/content/owner is a typed conflict. The
   * caller's `admit` writes its domain rows through that transaction. Staged
   * jumbo payloads are rejected before staging until staged ownership is
   * verified. No production caller is enabled.
   */
  readonly publishWithAdmission: <D extends Definition>(
    definition: D,
    data: Data<D>,
    options: PublishWithAdmissionOptions,
  ) => Effect.Effect<PublishWithAdmissionResult<D>, AtomicSeamConflict | AtomicSeamStagedPayloadOpen | AtomicSeamUnknown>
  readonly subscribe: <D extends Definition>(definition: D) => Stream.Stream<Payload<D>>
  readonly all: () => Stream.Stream<Payload>
  readonly durable: (input: { readonly aggregateID: string; readonly after?: number }) => Stream.Stream<Payload>
  /** @deprecated Use `all()` and consume the returned stream. */
  readonly listen: (listener: Subscriber) => Effect.Effect<Unsubscribe>
  /**
   * Subscribe synchronously to one event type across all locations. Use this
   * instead of process-global `listen()` when a consumer only needs one type,
   * so high-rate unrelated events never invoke its callback.
   */
  readonly listenType: <D extends Definition>(definition: D, listener: Subscriber<D>) => Effect.Effect<Unsubscribe>
  /**
   * Subscribe to one event type for one Session. Unlike listenType + an
   * in-callback session filter, unrelated Sessions do not invoke this handler.
   * This is a local routing optimization, not a new authorization boundary.
   * Event data without a string sessionID never reaches this index.
   */
  readonly listenSessionType: <D extends Definition>(
    definition: D,
    sessionID: string,
    listener: Subscriber<D>,
  ) => Effect.Effect<Unsubscribe>
  /**
   * Atomically register a single batch waiter across addressed Session IDs and
   * event types. Dispatch remains indexed (never process-global), ordering is
   * unchanged, and one unsubscribe releases the entire registration.
   */
  readonly listenSessionTypes: (
    definitions: readonly Definition[],
    sessionIDs: readonly string[],
    listener: Subscriber,
  ) => Effect.Effect<Unsubscribe>
  /**
   * Subscribe synchronously to one event type at one exact Location. High-rate
   * location services should prefer this over `listen()` so events from another
   * project never invoke their callback just to be filtered out.
   */
  readonly listenLocation: <D extends Definition>(
    definition: D,
    location: Location.Ref,
    listener: Subscriber<D>,
  ) => Effect.Effect<Unsubscribe>
  /**
   * Subscribe to one event type for every workspace at a directory. This is
   * the preferred replacement for process-global `listen()` + a directory
   * check in per-project services.
   */
  readonly listenDirectory: <D extends Definition>(
    definition: D,
    directory: string,
    listener: Subscriber<D>,
  ) => Effect.Effect<Unsubscribe>
  /**
   * Subscribe to all event types at a directory. Intended for per-project
   * plugin/event bridges that genuinely need the complete local event stream
   * without paying process-global fanout for every other open project.
   */
  readonly listenDirectoryAll: (
    directory: string,
    listener: Subscriber,
  ) => Effect.Effect<Unsubscribe>
  /** Subscribe synchronously to one durable aggregate without process-global fanout. */
  readonly listenAggregate: (aggregateID: string, listener: Subscriber) => Effect.Effect<Unsubscribe>
  readonly project: <D extends Definition>(
    definition: D,
    projector: Subscriber<D>,
    options?: { readonly writerAware?: boolean },
  ) => Effect.Effect<void>
  readonly replay: (
    event: SerializedEvent,
    options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
  ) => Effect.Effect<void>
  readonly replayAll: (
    events: SerializedEvent[],
    options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
  ) => Effect.Effect<string | undefined>
  /**
   * Delete an owning domain aggregate and EventV2 history in the SAME writer
   * transaction. A false domain result skips event removal unless an explicit
   * domain-owned orphan verifier proves the parent was already deleted while
   * durable history remains. That verifier runs under the SAME writer lock,
   * must be fail-closed for foreign/ambiguous aggregates, and does not turn
   * a missing parent into a reported new deletion. Any failure rolls back
   * event sequence and staged payload reference decrements as one unit.
   * An unknown COMMIT result must be reconciled, never blindly retried.
   */
  readonly removeWithDomain: (
    aggregateID: string,
    removeDomain: (writer: DatabaseShape) => Effect.Effect<boolean>,
    options?: {
      readonly purgeCanonicalValues?: boolean
      readonly verifyOrphan?: (writer: DatabaseShape) => Effect.Effect<boolean>
    },
  ) => Effect.Effect<boolean>
  readonly remove: (aggregateID: string) => Effect.Effect<void>
  readonly claim: (aggregateID: string, ownerID: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Event") {}

// For synchronous event emitters: never suspend a producer behind a slow
// subscriber, and never silently discard an append-only event on overflow.
export const makeSubscriberQueue = <A>(capacity: number) =>
  Effect.gen(function* () {
    const queue = yield* Queue.dropping<A, SubscriberOverflowError>(capacity)
    yield* Effect.addFinalizer(() => Queue.shutdown(queue).pipe(Effect.asVoid))
    let failed = false
    const offer = (event: A) => {
      if (failed) return false
      if (Queue.offerUnsafe(queue, event)) return true
      failed = true
      Queue.failCauseUnsafe(queue, Cause.fail(new SubscriberOverflowError({ capacity })))
      return false
    }
    return { queue, offer, stream: Stream.fromQueue(queue) }
  })

/**
 * A subscriber queue with both item and byte bounds.
 *
 * Item counts alone are insufficient for transports such as PTY sockets: one
 * read can be megabytes even when it is only one queued item. `take` is the
 * only supported drain operation so the retained-byte counter is released as
 * soon as a frame is handed to the writer.
 */
export const makeByteBoundedSubscriberQueue = <A>(options: {
  readonly capacity: number
  /**
   * Maximum ordinary backlog bytes, excluding the largest retained frame when
   * `maxSingleFrameBytes` is supplied. Without `maxSingleFrameBytes` this keeps
   * the historical total-retained-byte semantics.
   */
  readonly maxBytes: number
  /**
   * Optional independent per-frame ceiling. Transports use this when one
   * authoritative snapshot is legitimately close to the wire/ring limit: that
   * frame must not consume the entire ordinary backlog budget by itself.
   */
  readonly maxSingleFrameBytes?: number
  readonly sizeOf: (value: A) => number
  /** Metadata-only label for overflow traces; never return payload content. */
  readonly typeOf?: (value: A) => string | undefined
}) =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(options.capacity) || options.capacity < 1) {
      throw new Error("Subscriber queue capacity must be positive")
    }
    if (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0) {
      throw new Error("Subscriber queue byte capacity must be positive")
    }
    if (
      options.maxSingleFrameBytes !== undefined &&
      (!Number.isFinite(options.maxSingleFrameBytes) || options.maxSingleFrameBytes <= 0)
    ) {
      throw new Error("Subscriber queue single-frame byte capacity must be positive")
    }
    const queue = yield* Queue.dropping<A, SubscriberOverflowError>(options.capacity)
    yield* Effect.addFinalizer(() => Queue.shutdown(queue).pipe(Effect.asVoid))
    let failed = false
    let pendingBytes = 0
    let largestPendingBytes = 0
    const pendingSizes = new Map<number, number>()
    const singleFrameLimit = options.maxSingleFrameBytes ?? options.maxBytes
    const addPendingSize = (size: number) => {
      pendingSizes.set(size, (pendingSizes.get(size) ?? 0) + 1)
      if (size > largestPendingBytes) largestPendingBytes = size
    }
    const removePendingSize = (size: number) => {
      const count = pendingSizes.get(size)
      if (count === undefined) return
      if (count > 1) pendingSizes.set(size, count - 1)
      else pendingSizes.delete(size)
      if (size !== largestPendingBytes || count > 1) return
      largestPendingBytes = 0
      for (const retained of pendingSizes.keys()) {
        if (retained > largestPendingBytes) largestPendingBytes = retained
      }
    }
    const typeOf = (event: A) => {
      try {
        const value = options.typeOf?.(event)
        return value === undefined || value.length === 0 ? "unknown" : value
      } catch {
        return "unknown"
      }
    }
    const offer = (event: A) => {
      if (failed) return false
      const rawSize = options.sizeOf(event)
      const size = Number.isFinite(rawSize) ? Math.max(0, rawSize) : Number.POSITIVE_INFINITY
      const nextPendingBytes = pendingBytes + size
      const nextLargestBytes = Math.max(largestPendingBytes, size)
      const nextBacklogBytes =
        options.maxSingleFrameBytes === undefined ? nextPendingBytes : nextPendingBytes - nextLargestBytes
      if (size > singleFrameLimit || nextBacklogBytes > options.maxBytes) {
        failed = true
        EventTrace.count("queue.overflow")
        EventTrace.event({
          phase: "queue.overflow",
          capacity: options.capacity,
          size,
          type: typeOf(event),
          branch: size > singleFrameLimit ? "oversize" : "backpressure",
          pendingBytes,
          largestPendingBytes,
          backlogBytes: Math.max(0, pendingBytes - largestPendingBytes),
        })
        Queue.failCauseUnsafe(queue, Cause.fail(new SubscriberOverflowError({ capacity: options.capacity })))
        return false
      }
      if (Queue.offerUnsafe(queue, event)) {
        pendingBytes += size
        addPendingSize(size)
        EventTrace.count("queue.offered")
        EventTrace.sum("queue.offeredBytes", size)
        return true
      }
      failed = true
      EventTrace.count("queue.overflow")
      EventTrace.event({
        phase: "queue.overflow",
        capacity: options.capacity,
        size,
        type: typeOf(event),
        branch: "backpressure",
        pendingBytes,
        largestPendingBytes,
        backlogBytes: Math.max(0, pendingBytes - largestPendingBytes),
      })
      Queue.failCauseUnsafe(queue, Cause.fail(new SubscriberOverflowError({ capacity: options.capacity })))
      return false
    }
    const release = (event: A) =>
      Effect.sync(() => {
        const rawSize = options.sizeOf(event)
        const size = Number.isFinite(rawSize) ? Math.max(0, rawSize) : Number.POSITIVE_INFINITY
        pendingBytes = Math.max(0, pendingBytes - size)
        removePendingSize(size)
      })
    const take = Queue.take(queue).pipe(Effect.tap(release))
    // Do not expose the raw queue stream: consumers of `stream` do not call
    // the custom `take` effect, so using Stream.fromQueue directly would leak
    // retained-byte accounting after every successful read.
    const stream = Stream.fromQueue(queue).pipe(Stream.tap(release))
    return { queue, offer, take, stream, pendingBytes: () => pendingBytes }
  })

export const allBounded = (events: Interface, capacity: number, maxBytes = 8 * 1024 * 1024) =>
  Effect.gen(function* () {
    const subscriber = yield* makeByteBoundedSubscriberQueue<Payload>({
      capacity,
      maxBytes,
      sizeOf: estimateEventBytes,
      typeOf: (event) => event.type,
    })
    const unsubscribe = yield* events.listen((event) => Effect.sync(() => subscriber.offer(event)))
    yield* Effect.addFinalizer(() => unsubscribe)
    return subscriber.stream
  })

/**
 * Explicit memory-bounded volatile type stream. Overflow FAILS this subscriber
 * with SubscriberOverflowError; it must resubscribe/recover as appropriate.
 * Durable consumers needing lossless resume MUST use durable(aggregateID)
 * with a sequence cursor, never this live-only API.
 */
export const subscribeBounded = <D extends Definition>(
  events: Interface,
  definition: D,
  capacity: number,
  maxBytes = 8 * 1024 * 1024,
) =>
  Effect.gen(function* () {
    const subscriber = yield* makeByteBoundedSubscriberQueue<Payload<D>>({
      capacity,
      maxBytes,
      sizeOf: estimateEventBytes,
      typeOf: (event) => event.type,
    })
    const unsubscribe = yield* events.listenType(definition, (event) =>
      Effect.sync(() => subscriber.offer(event)))
    yield* Effect.addFinalizer(() => unsubscribe)
    return subscriber.stream
  })

export interface LayerOptions {
  readonly beforeAggregateRead?: (aggregateID: string) => Effect.Effect<void>
}

export const layerWith = (options?: LayerOptions) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const pubsub = {
        all: yield* PubSub.unbounded<Payload>(),
        durable: new Map<string, Set<PubSub.PubSub<void>>>(),
        typed: new Map<string, PubSub.PubSub<Payload>>(),
      }
      type ProjectorEntry = { readonly run: Subscriber; readonly writerAware: boolean }
      const projectors = new Map<string, ProjectorEntry[]>()
      // TODO: Bind durable projectors to exact type+version before supporting incompatible historical payloads.
      const listeners = new Array<Subscriber>()
      const typeListeners = new Map<string, Subscriber[]>()
      const sessionTypeListeners = new Map<string, Subscriber[]>()
      const locatedListeners = new Map<string, Subscriber[]>()
      const directoryListeners = new Map<string, Subscriber[]>()
      const directoryTypeListeners = new Map<string, Subscriber[]>()
      const aggregateListeners = new Map<string, Subscriber[]>()
       const { db, readDb, filename, historyDb } = yield* Database.Service
       // Orphan cleanup is never a Session/HTTP startup dependency. The
       // maintenance owner is isolated from the foreground writer and has a
       // cross-process lease. Stagger it away from 10s planner optimization
       // and 30s WAL checkpoint startup passes.
       if (filename === ":memory:") {
         yield* reclaimOrphanedEventPayloads(db)
       } else {
         yield* Effect.gen(function* () {
           yield* Effect.sleep(Duration.minutes(2))
           for (;;) {
             const outcome = yield* Effect.scoped(
               Flock.effect(`event-payload-reclaim:${filename}`, {
                 dir: join(dirname(filename), RUNTIME_LOCK_DIRNAME),
                 protectLiveProcess: true,
                 staleMs: 60_000,
                 timeoutMs: 100,
                 baseDelayMs: 25,
                 maxDelayMs: 50,
               }).pipe(
                 Effect.andThen(
                   Database.withBackfillDb(
                     filename,
                     (maintenance) => Effect.gen(function* () {
                       const quietGate = makeSqliteMaintenanceQuietGate(maintenance, {
                         quietMs: 500,
                         pollMs: 100,
                       })
                       for (let page = 0; page < 32; page++) {
                         // A continually busy host must not retain a
                         // cross-process Flock + SQLite worker indefinitely
                         // while waiting for a quiet period that never comes.
                         const result = yield* reclaimOrphanedEventPayloads(maintenance, {
                           quietGate,
                           quietWaitBudgetMs: 10_000,
                         })
                         // Do not spin through another 31 ten-second idle
                         // waits under sustained writes while holding the
                         // process-global maintenance lease. Yield ownership
                         // immediately and retry on the five-minute cooldown.
                         if (result.deferred) return true
                         if (!result.hasMore) return false
                         // Bounded per-page work; a large abandoned-payload
                         // backlog cannot produce a continuous write storm.
                         yield* Effect.sleep(Duration.millis(250))
                       }
                       return true
                     }),
                     { busyTimeoutMs: 0, asyncWorker: true },
                   ),
                 ),
               ),
             ).pipe(
               Effect.map((hasMore) => ({ ok: true as const, hasMore })),
               Effect.catchCause(() => Effect.succeed({ ok: false as const, hasMore: false })),
             )
             // Under long-lived runtimes, process crashes can leave orphans
             // after the first cleanup. Retry a backlog slowly; check idle
             // stores infrequently. A busy/failed pass never tight-loops.
             yield* Effect.sleep(outcome.ok && outcome.hasMore ? Duration.minutes(5) : Duration.hours(6))
           }
         }).pipe(Effect.forkScoped)
       }

      const locatedKey = (type: string, location: Location.Ref) =>
        `${type}\0${location.directory}\0${location.workspaceID ?? ""}`
      const directoryTypeKey = (type: string, directory: string) => `${type}\0${directory}`
      const sessionTypeKey = (type: string, sessionID: string) => `${type}\0${sessionID}`

      const getOrCreate = (definition: Definition) =>
        Effect.gen(function* () {
          const existing = pubsub.typed.get(definition.type)
          if (existing) return existing
          const created = yield* PubSub.unbounded<Payload>()
          pubsub.typed.set(definition.type, created)
          return created
        })

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* PubSub.shutdown(pubsub.all)
          yield* Effect.forEach(
            pubsub.durable.values(),
            (pubsubs) => Effect.forEach(pubsubs, PubSub.shutdown, { discard: true }),
            { discard: true },
          )
          yield* Effect.forEach(pubsub.typed.values(), PubSub.shutdown, { discard: true })
        }),
      )

      function commitDurableEvent(
        definition: Definition,
        event: Payload,
        input?: {
          readonly seq: number
          readonly aggregateID: string
          readonly ownerID?: string
          readonly strictOwner?: boolean
        },
        commit?: (seq: number) => Effect.Effect<void>,
        admit?: (seq: number, database: DatabaseShape) => Effect.Effect<void>,
        writer?: DatabaseShape,
        admission?: {
          readonly ownerID?: string
          readonly duplicate?: "compare"
          readonly rejectStaged?: boolean
        },
        deferDelivery = false,
      ) {
        return Effect.gen(function* () {
          const txDb = writer ?? db
          const durable = definition?.durable
          if (durable) {
            const aggregateID = (event.data as Record<string, unknown>)[durable.aggregate]
            if (typeof aggregateID !== "string") {
              yield* Effect.die(
                new InvalidDurableEventError({
                  type: event.type,
                  message: `Expected string aggregate field ${durable.aggregate}`,
                }),
              )
            } else {
              if (input && input.aggregateID !== aggregateID) {
                yield* Effect.die(
                  new InvalidDurableEventError({
                    type: event.type,
                    message: `Aggregate mismatch: expected ${input.aggregateID}, got ${aggregateID}`,
                  }),
                )
              }
              const list = projectors.get(event.type) ?? []
              // Schema encoding can walk/allocate multi-megabyte tool outputs.
              // It depends only on the immutable event payload, not transaction
              // state, so doing it after acquiring SQLite's single-connection
              // semaphore needlessly stalls every unrelated session. Prepare the
              // canonical row before entering the immediate transaction; keep
              // projectors + sequence advancement + inserts atomic below.
              // Measure synchronous encoding separately from SQLite admission:
              // worker SQL timing cannot attribute event-loop stalls here.
              // The trace is opt-in and stores only durations and byte-free
              // size buckets, never event contents or aggregate identities.
              const tracing = EventTrace.active()
              const schemaStarted = tracing ? performance.now() : 0
              const encoded = Schema.encodeUnknownSync(definition.data)(event.data) as Record<string, unknown>
              if (tracing) EventTrace.timing("durable.payload.schemaEncode", performance.now() - schemaStarted)
              const stringifyStarted = tracing ? performance.now() : 0
              const encodedText = JSON.stringify(encoded)
              if (encodedText === undefined) return yield* Effect.die("Durable event data could not be JSON encoded")
              if (tracing) {
                EventTrace.timing("durable.payload.stringify", performance.now() - stringifyStarted)
                EventTrace.sum("durable.payload.encodedChars", encodedText.length)
                EventTrace.histogram("durable.payload.size", encodedText.length >= 1024 * 1024
                  ? "1MiB+ chars" : encodedText.length >= 64 * 1024
                    ? "64KiB-1MiB chars" : encodedText.length >= 4 * 1024
                      ? "4KiB-64KiB chars" : "under 4KiB chars")
              }
              // Jumbo canonical bodies are staged as independently committed,
              // content-addressed chunks with scheduler yields between writes.
              // The semantic transaction below then inserts only a tiny ref.
              // Small events stay inline, but their JSON is still pre-encoded so
              // Drizzle does not stringify under the global writer permit.
              // The admission path never stages: it must compare an existing
              // jumbo identity inside the immediate transaction before deciding
              // whether a new jumbo is unsupported. The generation-fenced path is
              // opt-in through the S1 contract gate; gate 0 keeps the historical
              // normal-publish bytes and staging path unchanged.
              const useV3 =
                !admission?.rejectStaged
                && encodedText.length > EVENT_PAYLOAD_CHUNK_CHARS
                && (yield* eventPayloadContractEnabled(txDb))
              const staged: EventPayloadRef | StagedEventPayload | undefined = admission?.rejectStaged
                ? undefined
                : useV3
                  ? yield* stageEventPayloadV3(txDb, encodedText)
                  : yield* stageEventPayload(txDb, encodedText)
              const stagedRef = staged && "ref" in staged ? staged.ref : staged
              const storedData = stagedRef ? preencodeJson(stagedRef) : preencodedJsonText(encodedText)
               const sparseCheckpoint = definition.type === Event.Compacted.type
               const storedType = versionedType(definition.type, durable.version)
               let transactionStarted = 0
               // The existing transaction trace starts inside the callback,
               // after BEGIN IMMEDIATE and connection-permit admission. It
               // therefore cannot identify the writer-wait stalls seen under
               // competing Sessions. Capture the boundary separately without
               // recording aggregate or Session identity.
                let beginWaitMs = 0
               let writerStarted = 0
               return yield* Effect.uninterruptible(
                 Effect.gen(function* () {
                   if (tracing) writerStarted = performance.now()
                     // The native SQLite adapter already retries ONLY a
                     // failed BEGIN while no user statement has executed.
                     // Never wrap the entire transaction in a BUSY retry:
                     // admission/projector/commit effects may already have
                     // run, and a failed COMMIT must remain outcome-unknown.
                     const committed = yield* txDb.transaction(
                       () =>
                         Effect.gen(function* () {
                           if (tracing) {
                             transactionStarted = performance.now()
                              // Include all failed BEGIN attempts, permit
                              // admission and jitter sleeps, not just the last
                              // successful retry. Otherwise diagnostic data
                              // systematically hides the worst contention.
                              beginWaitMs = transactionStarted - writerStarted
                           }
                          const row = yield* txDb
                            .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
                            .from(EventSequenceTable)
                            .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                            .get()
                            .pipe(Effect.orDie)
                          const latest = row?.seq ?? -1
                          if (input?.strictOwner && row?.ownerID && row.ownerID !== input.ownerID) {
                            yield* Effect.die(
                              new InvalidDurableEventError({
                                type: event.type,
                                message: `Replay owner mismatch for aggregate ${aggregateID}: expected ${row.ownerID}, got ${input.ownerID ?? "none"}`,
                              }),
                            )
                          }
                          if (input && input.seq <= latest) {
                            if (sparseCheckpoint) {
                              const compaction = yield* loadCompaction(txDb, aggregateID)
                              if (isCompactedSequence(compaction?.bitmap, input.seq)) {
                                if (input.ownerID && row?.ownerID == null) {
                                  yield* txDb
                                    .update(EventSequenceTable)
                                    .set({ owner_id: input.ownerID })
                                    .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                                    .run()
                                    .pipe(Effect.orDie)
                                }
                                return
                              }
                            }
                            const stored = yield* txDb
                              .select()
                              .from(EventTable)
                              .where(and(eq(EventTable.aggregate_id, aggregateID), eq(EventTable.seq, input.seq)))
                              .get()
                              .pipe(Effect.orDie)
                            const canonicalStored = stored
                              ? (yield* rehydrateEvents(txDb, aggregateID, [stored]))[0]
                              : undefined
                            if (
                              canonicalStored?.id === event.id &&
                              canonicalStored.type === storedType &&
                              isDeepStrictEqual(canonicalStored.data, encoded)
                            ) {
                              if (input.ownerID && row?.ownerID == null) {
                                yield* txDb
                                  .update(EventSequenceTable)
                                  .set({ owner_id: input.ownerID })
                                  .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                                  .run()
                                  .pipe(Effect.orDie)
                              }
                              return
                            }
                            yield* Effect.die(
                              new InvalidDurableEventError({
                                type: event.type,
                                message: `Replay diverged at aggregate ${aggregateID} sequence ${input.seq}`,
                              }),
                            )
                          }
                          if (input && row?.ownerID && row.ownerID !== input.ownerID) {
                            return
                          }
                          const seq = input?.seq ?? latest + 1
                          if (input && seq !== latest + 1) {
                            yield* Effect.die(
                              new InvalidDurableEventError({
                                type: event.type,
                                message: `Sequence mismatch for aggregate ${aggregateID}: expected ${latest + 1}, got ${seq}`,
                              }),
                            )
                          }
                          const stored = yield* txDb
                            .select({ aggregateID: EventTable.aggregate_id, seq: EventTable.seq })
                            .from(EventTable)
                            .where(eq(EventTable.id, event.id))
                            .get()
                            .pipe(Effect.orDie)
                          if (stored) {
                            if (admission?.duplicate === "compare") {
                              if (!row) {
                                return yield* Effect.die(
                                  new AtomicSeamConflict({
                                    eventID: event.id,
                                    reason: "partial sequence row missing",
                                  }),
                                )
                              }
                              if (row.seq < stored.seq) {
                                return yield* Effect.die(
                                  new AtomicSeamConflict({
                                    eventID: event.id,
                                    reason: "partial sequence frontier behind event",
                                  }),
                                )
                              }
                              if (stored.aggregateID !== aggregateID) {
                                return yield* Effect.die(
                                  new AtomicSeamConflict({
                                    eventID: event.id,
                                    reason: "cross-aggregate identity mismatch",
                                  }),
                                )
                              }
                              const full = yield* txDb
                                .select()
                                .from(EventTable)
                                .where(eq(EventTable.id, event.id))
                                .get()
                                .pipe(Effect.orDie)
                              const canonical = full
                                ? (yield* rehydrateEvents(txDb, aggregateID, [full]))[0]
                                : undefined
                              if (
                                canonical?.id === event.id &&
                                canonical.type === storedType &&
                                canonical.aggregate_id === aggregateID &&
                                isDeepStrictEqual(canonical.data, encoded) &&
                                (row.ownerID ?? undefined) === admission.ownerID
                              ) {
                                return { aggregateID, seq: stored.seq, existing: true }
                              }
                              return yield* Effect.die(
                                new AtomicSeamConflict({
                                  eventID: event.id,
                                  reason: "existing event content or owner diverged",
                                }),
                              )
                            }
                            yield* Effect.die(
                              new InvalidDurableEventError({
                                type: event.type,
                                message: `Event ${event.id} already exists at aggregate ${stored.aggregateID} sequence ${stored.seq}`,
                              }),
                            )
                          }
                          if (admission?.rejectStaged && encodedText.length > EVENT_PAYLOAD_CHUNK_CHARS) {
                            return yield* Effect.die(
                              new AtomicSeamStagedPayloadOpen({ codeUnits: encodedText.length }),
                            )
                          }
                          const committed = {
                            ...event,
                            durable: { aggregateID, seq, version: durable.version },
                          } as Payload
                          // Admission must see authoritative writer-transaction
                          // state, not an earlier WAL reader snapshot. A refusal
                          // leaves zero durable events/projector writes/notifies.
                           if (admit) yield* admit(seq, txDb)
                          const projectorStarted = tracing ? performance.now() : 0
                          for (const projector of list) {
                            yield* projector.run(committed, txDb)
                          }
                          if (tracing) {
                            const elapsed = performance.now() - projectorStarted
                            EventTrace.timing("durable.projectors", elapsed)
                            EventTrace.timing(`durable.projectors.${definition.type}`, elapsed)
                          }
                          if (commit) yield* commit(seq)
                          yield* txDb
                            .insert(EventSequenceTable)
                            .values([{ aggregate_id: aggregateID, seq, owner_id: admission?.ownerID ?? input?.ownerID }])
                            .onConflictDoUpdate({
                              target: EventSequenceTable.aggregate_id,
                              set: {
                                seq,
                                ...((admission?.ownerID ?? input?.ownerID) && row?.ownerID == null
                                  ? { owner_id: admission?.ownerID ?? input?.ownerID }
                                  : {}),
                              },
                            })
                            .run()
                            .pipe(Effect.orDie)
                          if (sparseCheckpoint) {
                            // `event.compacted.1` is a wire-level no-op in epoch
                            // 4. Advance the durable frontier, but persist only a
                            // single bit for this sequence instead of inserting a
                            // physical event row. Replays remain idempotent via
                            // the bitmap check above.
                            yield* recordCompactedSequences(txDb, aggregateID, [seq])
                            return { aggregateID, seq }
                          }
                          yield* txDb
                            .insert(EventTable)
                            .values([
                              {
                                id: event.id,
                                aggregate_id: aggregateID,
                                  seq,
                                  type: storedType,
                                  data: storedData as never,
                                },
                            ])
                            .run()
                            .pipe(Effect.orDie)
                          if (staged) {
                            if ("claim" in staged) {
                              yield* claimEventPayloadRef(txDb, staged.claim)
                            } else {
                              yield* incrementEventPayloadRef(txDb, staged[EVENT_PAYLOAD_REF].id)
                            }
                          }
                          if (Flag.OPENCODE_SEAL_PRUNE) {
                            yield* indexSemanticEvent(txDb, {
                              aggregateID,
                              seq,
                              type: definition.type,
                              data: encoded,
                            })
                          }
                          return { aggregateID, seq }
                        }),
                      { behavior: "immediate" },
                       ).pipe(Effect.orDie)
                   if (tracing && transactionStarted > 0) {
                     EventTrace.timing("durable.begin.wait", beginWaitMs)
                     EventTrace.timing(`durable.begin.wait.${definition.type}`, beginWaitMs)
                     EventTrace.timing("durable.writer.total", performance.now() - writerStarted)
                     const elapsed = performance.now() - transactionStarted
                     EventTrace.timing("durable.transaction", elapsed)
                     EventTrace.timing(`durable.transaction.${definition.type}`, elapsed)
                  }
                   if (committed && !deferDelivery) {
                     yield* Effect.forEach(
                       pubsub.durable.get(committed.aggregateID) ?? [],
                      (wake) => PubSub.publish(wake, undefined),
                      { discard: true },
                    )
                  }
                  return committed
                }),
              )
            }
          }
        })
      }

      function publishEvent<D extends Definition>(
        definition: D, event: Payload<D>,
        commit?: PublishOptions["commit"], admit?: PublishOptions["admit"], writer?: DatabaseShape,
        deferDelivery = false,
      ) {
        return Effect.gen(function* () {
          if (!definition?.durable && (commit || admit))
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: event.type,
                message: "Local commit hooks require a durable event",
              }),
            )
          if (definition?.durable) {
             const committed = yield* commitDurableEvent(
               definition, event as Payload, undefined, commit, admit, writer, undefined, deferDelivery,
             )
            if (committed) {
              event = {
                ...event,
                durable: {
                  aggregateID: committed.aggregateID,
                  seq: committed.seq,
                  version: definition.durable.version,
                },
              }
               if (!deferDelivery) yield* notify(event as Payload, true)
              return event
            }
          }
           if (!deferDelivery) yield* notify(event as Payload, false)
          return event
        })
      }

      const removeFrom = (registry: Map<string, Subscriber[]>, key: string, observer: Subscriber) => {
        const current = registry.get(key)
        if (!current) return
        const index = current.indexOf(observer)
        if (index >= 0) current.splice(index, 1)
        if (current.length === 0) registry.delete(key)
      }

      const observe = (
        event: Payload,
        observer: (event: Payload) => Effect.Effect<void>,
        detach: () => void,
      ) =>
        Effect.suspend(() => observer(event)).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) =>
              Effect.sync(() => {
                // A defective listener would otherwise be invoked and logged
                // for every subsequent token. Detach it after the first
                // failure; interruption remains observable and is not treated
                // as a subscriber defect.
                detach()
              }).pipe(
                Effect.andThen(
                  Effect.logError("Event listener failed", { eventID: event.id, eventType: event.type, cause }),
                ),
              ),
          ),
        )

      function notify(event: Payload, isolateListeners: boolean) {
        return Effect.gen(function* () {
          // The common streaming case has zero or one listener. Avoid a
          // per-event slice/allocation there while retaining a snapshot for
          // the multi-listener case, where a callback may unsubscribe itself.
          if (listeners.length === 1) {
            const listener = listeners[0]!
            // A live subscriber is outside the transaction boundary. Keep the
            // hot path inline, but still contain defects so a renderer/socket
            // listener can never make the producer's publish fail.
            yield* observe(event, listener, () => {
              const index = listeners.indexOf(listener)
              if (index >= 0) listeners.splice(index, 1)
            })
          } else if (listeners.length > 1) {
            const snapshot = listeners.slice()
            if (!isolateListeners) {
              // Hot path (streaming deltas): listeners are cheap synchronous
              // filter + Queue.offerUnsafe fan-out. Running them sequentially
              // preserves publish order and avoids spawning fibers per event;
              // `observe` contains a bad subscriber without forking a fiber.
              for (const listener of snapshot)
                yield* observe(event, listener, () => {
                  const index = listeners.indexOf(listener)
                  if (index >= 0) listeners.splice(index, 1)
                })
            } else {
              // Durable path: isolate listener failures so one bad subscriber
              // cannot fail the publish, with bounded parallelism.
              yield* Effect.forEach(
                snapshot,
                (listener) =>
                  observe(event, listener, () => {
                    const index = listeners.indexOf(listener)
                    if (index >= 0) listeners.splice(index, 1)
                  }),
                {
                  concurrency: 8,
                  discard: true,
                },
              )
            }
          }
          const typedListeners = typeListeners.get(event.type)
          if (typedListeners?.length === 1) {
            const listener = typedListeners[0]!
            yield* observe(event, listener, () => removeFrom(typeListeners, event.type, listener))
          } else if (typedListeners && typedListeners.length > 1) {
            const snapshot = typedListeners.slice()
            if (!isolateListeners) {
              for (const listener of snapshot)
                yield* observe(event, listener, () => removeFrom(typeListeners, event.type, listener))
            } else {
              yield* Effect.forEach(
                snapshot,
                (listener) => observe(event, listener, () => removeFrom(typeListeners, event.type, listener)),
                { concurrency: 8, discard: true },
              )
            }
          }
          // Session-indexed listeners keep the publication cost proportional
          // to observers of the actual Session rather than every active waiter
          // sharing this event type. No database, allocation, or fanout work
          // is needed when there is no registered listener for this Session.
          const sessionID = (event.data as { sessionID?: unknown } | null)?.sessionID
          if (typeof sessionID === "string") {
            const key = sessionTypeKey(event.type, sessionID)
            const specific = sessionTypeListeners.get(key)
            if (specific?.length === 1) {
              const listener = specific[0]!
              yield* observe(event, listener, () => removeFrom(sessionTypeListeners, key, listener))
            } else if (specific && specific.length > 1) {
              // Preserve per-session event order and the synchronous listener
              // lifecycle. This merely eliminates nonmatching callbacks.
              for (const listener of specific.slice()) {
                yield* observe(event, listener, () => removeFrom(sessionTypeListeners, key, listener))
              }
            }
          }
          if (event.location) {
            const key = locatedKey(event.type, event.location)
            const located = locatedListeners.get(key)
            if (located?.length === 1) {
              const listener = located[0]!
              yield* observe(event, listener, () => removeFrom(locatedListeners, key, listener))
            } else if (located && located.length > 1) {
              // Location-local callbacks are already a narrow set (normally
              // the filesystem index/search services for one project). Retain
              // ordering for live watcher traffic and isolate durable defects
              // consistently with process-global listeners.
              const snapshot = located.slice()
              if (!isolateListeners) {
                for (const listener of snapshot)
                  yield* observe(event, listener, () => removeFrom(locatedListeners, key, listener))
              } else {
                yield* Effect.forEach(
                  snapshot,
                  (listener) => observe(event, listener, () => removeFrom(locatedListeners, key, listener)),
                  { concurrency: 8, discard: true },
                )
              }
            }
            const directory = event.location.directory
            const typedDirectory = directoryTypeListeners.get(directoryTypeKey(event.type, directory))
            if (typedDirectory?.length === 1) {
              const listener = typedDirectory[0]!
              yield* observe(event, listener, () =>
                removeFrom(directoryTypeListeners, directoryTypeKey(event.type, directory), listener),
              )
            } else if (typedDirectory && typedDirectory.length > 1) {
              for (const listener of typedDirectory.slice())
                yield* observe(event, listener, () =>
                  removeFrom(directoryTypeListeners, directoryTypeKey(event.type, directory), listener),
                )
            }
            const directoryAll = directoryListeners.get(directory)
            if (directoryAll?.length === 1) {
              const listener = directoryAll[0]!
              yield* observe(event, listener, () => removeFrom(directoryListeners, directory, listener))
            } else if (directoryAll && directoryAll.length > 1) {
              for (const listener of directoryAll.slice())
                yield* observe(event, listener, () => removeFrom(directoryListeners, directory, listener))
            }
          }
          if (event.durable) {
            const key = event.durable.aggregateID
            const aggregate = aggregateListeners.get(key)
            if (aggregate?.length === 1) {
              const listener = aggregate[0]!
              yield* observe(event, listener, () => removeFrom(aggregateListeners, key, listener))
            } else if (aggregate && aggregate.length > 1) {
              const snapshot = aggregate.slice()
              yield* Effect.forEach(
                snapshot,
                (listener) => observe(event, listener, () => removeFrom(aggregateListeners, key, listener)),
                { concurrency: 8, discard: true },
              )
            }
          }
          const typed = pubsub.typed.get(event.type)
          if (typed) yield* PubSub.publish(typed, event)
          yield* PubSub.publish(pubsub.all, event)
        })
      }

      function publish<D extends Definition>(definition: D, data: Data<D>, options?: PublishOptions) {
        return Effect.gen(function* () {
          const serviceLocation = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
          const location =
            options?.location ??
            (serviceLocation
              ? { directory: serviceLocation.directory, workspaceID: serviceLocation.workspaceID }
              : undefined)
          return yield* publishEvent(
            definition,
            {
              id: options?.id ?? ID.create(),
              ...(options?.metadata ? { metadata: options.metadata } : {}),
              type: definition.type,
              ...(location ? { location } : {}),
              data,
            } as Payload<D>,
            options?.commit,
            options?.admit,
            undefined,
          )
        })
      }

      /**
       * Opt-in Core-domain publication inside a caller-owned outer
       * transaction. No notification or durable-stream wake escapes the
       * uncommitted savepoint; the outer owner explicitly flushes AFTER its
       * own acknowledged COMMIT. Default publish semantics remain unchanged.
       */
      function publishDeferred<D extends Definition>(
        definition: D,
        data: Data<D>,
        options?: PublishOptions,
      ): Effect.Effect<DeferredDurablePublication<D>> {
        return Effect.gen(function* () {
          if (!definition.durable) {
            return yield* Effect.die(new InvalidDurableEventError({
              type: definition.type,
              message: "Deferred publication requires a durable event definition",
            }))
          }
          const event = yield* publishEvent(
            definition,
            {
              id: options?.id ?? ID.create(),
              ...(options?.metadata ? { metadata: options.metadata } : {}),
              type: definition.type,
              ...(options?.location ? { location: options.location } : {}),
              data,
            } as Payload<D>,
            options?.commit,
            options?.admit,
            undefined,
            true,
          )
          if (!event.durable) {
            return yield* Effect.die(new InvalidDurableEventError({
              type: definition.type,
              message: "Deferred admission did not commit a durable event",
            }))
          }
          let delivered = false
          const deliverAfterCommit: Effect.Effect<void> = Effect.suspend(() => {
            if (delivered) return Effect.void
            delivered = true
            return Effect.gen(function* () {
              yield* Effect.forEach(
                pubsub.durable.get(event.durable!.aggregateID) ?? [],
                (wake) => PubSub.publish(wake, undefined),
                { discard: true },
              )
              yield* notify(event as Payload, true)
            })
          })
          return { event, deliverAfterCommit }
        })
      }

      function publishOutbox<D extends Definition>(
        definition: D,
        data: Data<D>,
        options: {
          readonly id: ID
          readonly writer: DatabaseShape
          readonly admit?: (seq: number, database: DatabaseShape) => Effect.Effect<void>
        },
      ): Effect.Effect<Payload<D>, OutboxWriterRejected> {
        return Effect.gen(function* () {
          if (!definition.durable) {
            return yield* new OutboxWriterRejected({ reason: "definition is not durable" })
          }
          if (!options.admit) {
            return yield* new OutboxWriterRejected({ reason: "admit mark is required" })
          }
          const history = historyDb
            ? yield* historyDb().pipe(
                Effect.mapError(() => new OutboxWriterRejected({ reason: "history connection unavailable" })),
              )
            : undefined
          if (!history || options.writer !== history || !isHistoryConnection(options.writer)) {
            return yield* new OutboxWriterRejected({ reason: "writer is not the cached history connection" })
          }
          const journal = yield* options.writer
            .get<{ journal_mode: string }>("PRAGMA journal_mode")
            .pipe(Effect.mapError(() => new OutboxWriterRejected({ reason: "writer journal_mode unavailable" })))
          if (journal?.journal_mode?.toLowerCase() !== "wal") {
            return yield* new OutboxWriterRejected({ reason: "writer is not WAL" })
          }
          const list = projectors.get(definition.type) ?? []
          if (list.some((entry) => !entry.writerAware)) {
            return yield* new OutboxWriterRejected({ reason: "non-writer-aware projector" })
          }
          return yield* publishEvent(
            definition,
            { id: options.id, type: definition.type, data } as Payload<D>,
            undefined,
            options.admit,
            options.writer,
          )
        })
      }

      function admissionExisting<D extends Definition>(
        definition: D,
        encoded: Record<string, unknown>,
        options: PublishWithAdmissionOptions,
      ) {
        return Effect.gen(function* () {
          const durable = definition.durable
          if (!durable) {
            return yield* Effect.die(
              new InvalidDurableEventError({ type: definition.type, message: "Atomic admission requires a durable event" }),
            )
          }
          const expectedAggregate = encoded[durable.aggregate]
          if (typeof expectedAggregate !== "string") {
            return yield* Effect.fail(
              new AtomicSeamConflict({ eventID: options.id, reason: "requested aggregate is not a string" }),
            )
          }
          const stored = yield* db
            .select()
            .from(EventTable)
            .where(eq(EventTable.id, options.id))
            .get()
            .pipe(Effect.orDie)
          if (!stored) return undefined
          const sequence = yield* db
            .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
            .from(EventSequenceTable)
            .where(eq(EventSequenceTable.aggregate_id, stored.aggregate_id))
            .get()
            .pipe(Effect.orDie)
          if (!sequence) {
            return yield* Effect.fail(
              new AtomicSeamConflict({ eventID: options.id, reason: "partial sequence row missing" }),
            )
          }
          if (sequence.seq < stored.seq) {
            return yield* Effect.fail(
              new AtomicSeamConflict({ eventID: options.id, reason: "partial sequence frontier behind event" }),
            )
          }
          if (stored.aggregate_id !== expectedAggregate) {
            return yield* Effect.fail(
              new AtomicSeamConflict({ eventID: options.id, reason: "cross-aggregate identity mismatch" }),
            )
          }
          const canonical = (yield* rehydrateEvents(db, stored.aggregate_id, [stored]))[0]
          if (
            canonical?.id === options.id &&
            canonical.type === versionedType(definition.type, durable.version) &&
            canonical.aggregate_id === expectedAggregate &&
            isDeepStrictEqual(canonical.data, encoded) &&
            (sequence.ownerID ?? undefined) === options.ownerID
          ) {
            return {
              admission: "existing" as const,
              event: {
                id: options.id,
                type: definition.type,
                data: canonical.data,
                durable: { aggregateID: stored.aggregate_id, seq: stored.seq, version: durable.version },
              } as Payload<D>,
              seq: stored.seq,
            }
          }
          return yield* Effect.fail(
            new AtomicSeamConflict({ eventID: options.id, reason: "existing event content or owner diverged" }),
          )
        })
      }

      function publishWithAdmission<D extends Definition>(
        definition: D,
        data: Data<D>,
        options: PublishWithAdmissionOptions,
      ): Effect.Effect<PublishWithAdmissionResult<D>, AtomicSeamConflict | AtomicSeamStagedPayloadOpen | AtomicSeamUnknown> {
        return Effect.gen(function* () {
          const durable = definition.durable
          if (!durable) {
            return yield* Effect.die(
              new InvalidDurableEventError({ type: definition.type, message: "Atomic admission requires a durable event" }),
            )
          }
          if (definition.type === Event.Compacted.type) {
            return yield* Effect.fail(
              new AtomicSeamConflict({
                eventID: options.id,
                reason: "sparse checkpoint definitions are unsupported",
              }),
            )
          }
          const encoded = Schema.encodeUnknownSync(definition.data)(data) as Record<string, unknown>
          const existing = yield* admissionExisting(definition, encoded, options)
          if (existing) return existing
          const committed: { aggregateID: string; seq: number; existing?: boolean } | { suppressed: "already_settled" } | undefined =
            yield* commitDurableEvent(
              definition,
              { id: options.id, type: definition.type, data } as Payload<D>,
              undefined,
              undefined,
              options.admit,
              undefined,
              { ownerID: options.ownerID, duplicate: "compare", rejectStaged: true },
            ).pipe(
              Effect.catchCause((cause): Effect.Effect<{ aggregateID: string; seq: number; existing?: boolean } | { suppressed: "already_settled" }, AtomicSeamConflict | AtomicSeamStagedPayloadOpen | AtomicSeamUnknown> => {
                const defect = Cause.findDefect(cause)
                if (Result.isSuccess(defect)) {
                  const value = defect.success as { _tag?: string; reason?: "already_settled" }
                  if (value._tag === "EventV2.AtomicSeamConflict") return Effect.fail(value as AtomicSeamConflict)
                  if (value._tag === "EventV2.AtomicSeamStagedPayloadOpen") {
                    return Effect.fail(value as AtomicSeamStagedPayloadOpen)
                  }
                  if (value._tag === "EventV2.AtomicSeamSuppressed") {
                    return Effect.succeed({ suppressed: value.reason ?? "already_settled" } as const)
                  }
                  return Effect.fail(
                    new AtomicSeamUnknown({
                      eventID: options.id,
                      reason: "unknown commit outcome; reconcile by event id",
                      cause: value,
                    }),
                  )
                }
                return Effect.fail(
                  new AtomicSeamUnknown({
                    eventID: options.id,
                    reason: "unknown commit outcome; reconcile by event id",
                    cause,
                  }),
                )
              }),
            )
          if (!committed) return yield* Effect.die("Durable event did not commit")
          if ("suppressed" in committed) return { admission: "suppressed" as const, reason: committed.suppressed }
          const event = {
            id: options.id,
            type: definition.type,
            data,
            durable: { aggregateID: committed.aggregateID, seq: committed.seq, version: durable.version },
          } as Payload<D>
          if (!committed.existing) yield* notify(event, true)
          return committed.existing
            ? { admission: "existing" as const, event, seq: committed.seq }
            : { admission: "inserted" as const, event, seq: committed.seq }
        })
      }

      function replay(
        event: SerializedEvent,
        options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
      ) {
        return Effect.gen(function* () {
          const definition = Durable.get(event.type)
          if (!definition?.durable) {
            yield* Effect.die(
              new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` }),
            )
          } else {
            const payload = {
              id: event.id,
              type: definition.type,
              data: Schema.decodeUnknownSync(definition.data)(event.data),
            } as Payload
            const committed = yield* commitDurableEvent(definition, payload, {
              seq: event.seq,
              aggregateID: event.aggregateID,
              ownerID: options?.ownerID,
              strictOwner: options?.strictOwner,
            })
            if (committed && options?.publish) {
              yield* notify(
                {
                  ...payload,
                  durable: {
                    aggregateID: committed.aggregateID,
                    seq: committed.seq,
                    version: definition.durable.version,
                  },
                },
                true,
              )
            }
          }
        })
      }

      function replayAll(
        events: SerializedEvent[],
        options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
      ) {
        return Effect.gen(function* () {
          const source = events[0]?.aggregateID
          if (!source) return undefined
          if (events.some((event) => event.aggregateID !== source)) {
            yield* Effect.die(
              new InvalidDurableEventError({
                type: events[0]?.type ?? "unknown",
                message: "Replay events must belong to the same aggregate",
              }),
            )
          }
          const start = events[0]?.seq ?? 0
          for (const [index, event] of events.entries()) {
            const seq = start + index
            if (event.seq !== seq) {
              yield* Effect.die(
                new InvalidDurableEventError({
                  type: event.type,
                  message: `Replay sequence mismatch at index ${index}: expected ${seq}, got ${event.seq}`,
                }),
              )
            }
          }
          for (const event of events) {
            yield* replay(event, options)
          }
          return source
        })
      }

      /**
       * EventV2 owns the deletion lifecycle; the caller owns only its domain
       * predicate. Both use the same transaction-bound SQLite writer so a
       * failed parent or event/payload statement leaves NEITHER half committed.
       */
      function removeWithDomain(
        aggregateID: string,
        removeDomain: (writer: DatabaseShape) => Effect.Effect<boolean>,
        options?: {
          readonly purgeCanonicalValues?: boolean
          readonly verifyOrphan?: (writer: DatabaseShape) => Effect.Effect<boolean>
        },
      ) {
        return db
          .transaction(
            () =>
              Effect.gen(function* () {
                const deleted = yield* removeDomain(db)
                if (!deleted && !(options?.verifyOrphan && (yield* options.verifyOrphan(db)))) return false
                // A verified orphan is reclaimed without pretending that a
                // parent row was deleted on this retry. The same transaction
                // fences competing writers and all subsequent ref decrements.
                // Event histories can be multi-GiB. Never decode the entire
                // aggregate into memory (nor construct one unbounded VALUES
                // statement) merely to decrement staged ownership. Seek by
                // indexed (aggregate_id, seq) in small pages; every decrement
                // remains in THIS transaction and rolls back on any later
                // delete failure, including a failed COMMIT.
                let afterSeq = -1
                while (true) {
                  const page = yield* db
                    .select({ seq: EventTable.seq, data: EventTable.data })
                    .from(EventTable)
                    .where(and(eq(EventTable.aggregate_id, aggregateID), gt(EventTable.seq, afterSeq)))
                    .orderBy(EventTable.seq)
                    .limit(32)
                    .all()
                    .pipe(Effect.orDie)
                  if (page.length === 0) break
                  const pageRefs = new Map<string, number>()
                  for (const row of page) {
                    if (!isEventPayloadRef(row.data)) continue
                    const payloadID = row.data[EVENT_PAYLOAD_REF].id
                    pageRefs.set(payloadID, (pageRefs.get(payloadID) ?? 0) + 1)
                  }
                  yield* decrementEventPayloadRefs(
                    db,
                    Array.from(pageRefs, ([payloadID, count]) => ({ payloadID, count })),
                  )
                  afterSeq = page[page.length - 1]!.seq
                }
                if (options?.purgeCanonicalValues === true) {
                  // Explicit domain deletion means no projection may retain this
                  // aggregate. Some older DB schemas have event_value WITHOUT
                  // the event_sequence cascade FK; relying on cascade alone
                  // leaves canonical OXP transcript bytes permanently reachable.
                  // Clear delta dependencies before their bases, all inside
                  // this same writer transaction so any later failure restores
                  // both domain and canonical value state.
                  const dependencyTable = yield* db.get<{ name: string }>(
                    sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_value_dependency'`,
                  ).pipe(Effect.orDie)
                  if (dependencyTable) {
                    yield* db.run(sql`DELETE FROM event_value_dependency WHERE aggregate_id = ${aggregateID}`).pipe(Effect.orDie)
                  }
                  yield* db.delete(EventValueTable).where(eq(EventValueTable.aggregate_id, aggregateID)).run().pipe(Effect.orDie)
                }
                yield* db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).run()
                yield* db.delete(EventTable).where(eq(EventTable.aggregate_id, aggregateID)).run()
                return deleted
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.orDie)
      }

      function remove(aggregateID: string) {
        return removeWithDomain(aggregateID, () => Effect.succeed(true)).pipe(Effect.asVoid)
      }

      function claim(aggregateID: string, ownerID: string) {
        return db
          .update(EventSequenceTable)
          .set({ owner_id: ownerID })
          .where(eq(EventSequenceTable.aggregate_id, aggregateID))
          .run()
          .pipe(Effect.orDie)
      }

      const subscribe = <D extends Definition>(definition: D): Stream.Stream<Payload<D>> =>
        Stream.unwrap(getOrCreate(definition).pipe(Effect.map((pubsub) => Stream.fromPubSub(pubsub)))).pipe(
          Stream.map((event) => event as Payload<D>),
        )

      const streamAll = (): Stream.Stream<Payload> => Stream.fromPubSub(pubsub.all)

      const replayPageSize = 256
      const readAfter = (aggregateID: string, after: number) =>
        (options?.beforeAggregateRead?.(aggregateID) ?? Effect.void).pipe(
          Effect.andThen(
            readDb
              .select()
              .from(EventTable)
              .where(and(eq(EventTable.aggregate_id, aggregateID), gt(EventTable.seq, after)))
              .orderBy(asc(EventTable.seq))
              .limit(replayPageSize)
              .all(),
          ),
          Effect.orDie,
          Effect.flatMap((rows) => rehydrateEvents(readDb, aggregateID, rows)),
          Effect.map((rows) =>
            rows.map((event) =>
              decodeSerializedEvent({
                id: event.id,
                aggregateID: event.aggregate_id,
                seq: event.seq,
                type: event.type,
                data: event.data,
              }),
            ),
          ),
        )

      const subscribeDurable = (aggregateID: string) =>
        Effect.gen(function* () {
          const wake = yield* PubSub.sliding<void>(1)
          const subscription = yield* PubSub.subscribe(wake)
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const wakes = pubsub.durable.get(aggregateID) ?? new Set()
              wakes.add(wake)
              pubsub.durable.set(aggregateID, wakes)
            }),
            () =>
              Effect.sync(() => {
                const wakes = pubsub.durable.get(aggregateID)
                wakes?.delete(wake)
                if (wakes?.size === 0) pubsub.durable.delete(aggregateID)
              }).pipe(Effect.andThen(PubSub.shutdown(wake))),
          )
          return subscription
        })

      const durable = (input: { readonly aggregateID: string; readonly after?: number }): Stream.Stream<Payload> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const wakes = yield* subscribeDurable(input.aggregateID)
            let sequence = input.after ?? -1
            const read = Effect.suspend(() => readAfter(input.aggregateID, sequence)).pipe(
              Effect.tap((events) =>
                Effect.sync(() => {
                  sequence = events.at(-1)?.durable?.seq ?? sequence
                }),
              ),
            )
            // A wake represents "there is work", not one page. Drain until a
            // short page so coalesced wakes cannot strand historical events.
            // Subscription precedes every read, preserving the replay/live handoff.
            const drain = Stream.fromEffectRepeat(read).pipe(
              Stream.takeUntil((events) => events.length < replayPageSize),
              Stream.flattenIterable,
            )
            const live = Stream.fromSubscription(wakes).pipe(Stream.flatMap(() => drain))
            return Stream.concat(drain, live)
          }),
        )

      const listen = (listener: Subscriber): Effect.Effect<Unsubscribe> =>
        Effect.sync(() => {
          listeners.push(listener)
          if (listeners.length > 0 && listeners.length % 50 === 0) {
            void Effect.runFork(
              Effect.logWarning("Event listener count is unusually high", { count: listeners.length }),
            )
          }
          return Effect.sync(() => {
            const index = listeners.indexOf(listener)
            if (index >= 0) listeners.splice(index, 1)
          })
        })

      const listenType = <D extends Definition>(
        definition: D,
        listener: Subscriber<D>,
      ): Effect.Effect<Unsubscribe> =>
        Effect.sync(() => {
          const key = definition.type
          const list = typeListeners.get(key) ?? []
          const subscriber = listener as Subscriber
          list.push(subscriber)
          typeListeners.set(key, list)
          return Effect.sync(() => removeFrom(typeListeners, key, subscriber))
        })

      const listenSessionType = <D extends Definition>(
        definition: D,
        sessionID: string,
        listener: Subscriber<D>,
      ): Effect.Effect<Unsubscribe> =>
        Effect.sync(() => {
          const key = sessionTypeKey(definition.type, sessionID)
          const list = sessionTypeListeners.get(key) ?? []
          const subscriber = listener as Subscriber
          list.push(subscriber)
          sessionTypeListeners.set(key, list)
          return Effect.sync(() => removeFrom(sessionTypeListeners, key, subscriber))
        })

      const listenSessionTypes: Interface["listenSessionTypes"] = (definitions, sessionIDs, listener) =>
        Effect.sync(() => {
          const keys: string[] = []
          const types = [...new Set(definitions.map((definition) => definition.type))]
          const sessions = [...new Set(sessionIDs)]
          for (const sessionID of sessions) {
            for (const type of types) {
              const key = sessionTypeKey(type, sessionID)
              const list = sessionTypeListeners.get(key) ?? []
              list.push(listener)
              sessionTypeListeners.set(key, list)
              keys.push(key)
            }
          }
          return Effect.sync(() => {
            for (const key of keys) removeFrom(sessionTypeListeners, key, listener)
          })
        })

      const listenLocation = <D extends Definition>(
        definition: D,
        location: Location.Ref,
        listener: Subscriber<D>,
      ): Effect.Effect<Unsubscribe> =>
        Effect.sync(() => {
          const key = locatedKey(definition.type, location)
          const list = locatedListeners.get(key) ?? []
          const subscriber = listener as Subscriber
          list.push(subscriber)
          locatedListeners.set(key, list)
          return Effect.sync(() => {
            const current = locatedListeners.get(key)
            if (!current) return
            const index = current.indexOf(subscriber)
            if (index >= 0) current.splice(index, 1)
            if (current.length === 0) locatedListeners.delete(key)
          })
        })

      const listenDirectory = <D extends Definition>(
        definition: D,
        directory: string,
        listener: Subscriber<D>,
      ): Effect.Effect<Unsubscribe> =>
        Effect.sync(() => {
          const key = directoryTypeKey(definition.type, directory)
          const list = directoryTypeListeners.get(key) ?? []
          const subscriber = listener as Subscriber
          list.push(subscriber)
          directoryTypeListeners.set(key, list)
          return Effect.sync(() => removeFrom(directoryTypeListeners, key, subscriber))
        })

      const listenDirectoryAll = (
        directory: string,
        listener: Subscriber,
      ): Effect.Effect<Unsubscribe> =>
        Effect.sync(() => {
          const list = directoryListeners.get(directory) ?? []
          list.push(listener)
          directoryListeners.set(directory, list)
          return Effect.sync(() => removeFrom(directoryListeners, directory, listener))
        })

      const listenAggregate = (aggregateID: string, listener: Subscriber): Effect.Effect<Unsubscribe> =>
        Effect.sync(() => {
          const list = aggregateListeners.get(aggregateID) ?? []
          list.push(listener)
          aggregateListeners.set(aggregateID, list)
          return Effect.sync(() => removeFrom(aggregateListeners, aggregateID, listener))
        })

      const project = <D extends Definition>(
        definition: D,
        projector: Subscriber<D>,
        options?: { readonly writerAware?: boolean },
      ): Effect.Effect<void> =>
        Effect.sync(() => {
          const list = projectors.get(definition.type) ?? []
          list.push({
            run: (event, writer) => projector(event as Payload<D>, writer),
            writerAware: options?.writerAware === true,
          })
          projectors.set(definition.type, list)
        })

      return Service.of({
        publish,
        publishDeferred,
        publishOutbox,
        publishWithAdmission,
        subscribe,
        all: streamAll,
        durable,
        listen,
        listenType,
        listenSessionType,
      listenSessionTypes,
        listenLocation,
        listenDirectory,
        listenDirectoryAll,
        listenAggregate,
        project,
        replay,
        replayAll,
        removeWithDomain,
        remove,
        claim,
      })
    }),
  )

const layer = layerWith()
export const node = makeGlobalNode({ service: Service, layer: layer, deps: [Database.node] })
