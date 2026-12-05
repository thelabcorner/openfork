import { sql } from "drizzle-orm"
import { check, sqliteTable, text, integer, index, uniqueIndex, blob, primaryKey } from "drizzle-orm/sqlite-core"
import type { EventV2 } from "../event"
import { compressedJson } from "../database/json-codec"

export const EventSequenceTable = sqliteTable("event_sequence", {
  aggregate_id: text().notNull().primaryKey(),
  seq: integer().notNull(),
  owner_id: text(),
})

export const EventTable = sqliteTable(
  "event",
  {
    id: text().$type<EventV2.ID>().primaryKey(),
    aggregate_id: text()
      .notNull()
      .references(() => EventSequenceTable.aggregate_id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    type: text().notNull(),
    data: compressedJson().$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    uniqueIndex("event_aggregate_seq_idx").on(table.aggregate_id, table.seq),
    index("event_aggregate_type_seq_idx").on(table.aggregate_id, table.type, table.seq),
  ],
)

/**
 * Single-row opt-in fence for the generation-fenced staging contract.
 *
 * The S1 migration installs this disabled. The v3 triggers are inert until the
 * S2 runtime completes the migration/writer barrier and performs the one-shot
 * activation; a missing/unknown row is fail-closed.
 */
export const EventPayloadContractTable = sqliteTable(
  "event_payload_contract",
  {
    id: integer().notNull().primaryKey(),
    enabled: integer().notNull().default(0),
    contract_version: integer().notNull().default(3),
    activated_at: integer(),
  },
  (table) => [
    check("event_payload_contract_id_check", sql`${table.id} = 1`),
    check("event_payload_contract_enabled_check", sql`${table.enabled} in (0, 1)`),
    check("event_payload_contract_version_check", sql`${table.contract_version} = 3`),
    check(
      "event_payload_contract_activation_check",
      sql`(${table.enabled} = 0 and ${table.activated_at} is null) or (${table.enabled} = 1 and ${table.activated_at} is not null)`,
    ),
  ],
)

/**
 * One tiny lifecycle row per content-addressed jumbo event payload.
 *
 * `refs` counts committed semantic event rows, while `time_touched` protects a
 * payload that is currently being (re)staged by another process. Chunk rows
 * stay separate so the final semantic transaction only updates this small row.
 */
export const EventPayloadMetaTable = sqliteTable(
  "event_payload_meta",
  {
    payload_id: text().notNull().primaryKey(),
    chunk_count: integer().notNull(),
    refs: integer().notNull().default(0),
    time_touched: integer().notNull(),
    state: text().notNull().default("legacy"),
    stage_token: text(),
    stage_generation: integer().notNull().default(0),
    stage_expires_at: integer(),
    pin_token: text(),
    pin_generation: integer(),
    pin_expires_at: integer(),
    reclaim_token: text(),
    reclaim_expires_at: integer(),
    content_sha256: text(),
    content_bytes: integer(),
    ready_at: integer(),
    ready_origin: text(),
    last_claim_token: text(),
    last_decrement_token: text(),
  },
  (table) => [
    index("event_payload_meta_orphan_idx").on(table.refs, table.time_touched),
    index("event_payload_meta_state_refs_touched_idx").on(table.state, table.refs, table.time_touched),
    index("event_payload_meta_state_reclaim_expires_idx").on(table.state, table.reclaim_expires_at),
    index("event_payload_meta_state_refs_pin_expires_idx").on(table.state, table.refs, table.pin_expires_at),
    index("event_payload_meta_state_stage_expires_idx").on(table.state, table.stage_expires_at),
  ],
)

/**
 * Pre-committed storage for jumbo durable-event payloads.
 *
 * Chunks intentionally do not FK to `event`: they are staged cooperatively
 * before the semantic event transaction exists. The final event row stores a
 * content-addressed payload reference. A crash between staging and commit can
 * therefore leave an unreachable chunk set, but can never expose a partial
 * durable event. Content addressing also makes concurrent/idempotent staging
 * safe across hosts.
 */
export const EventPayloadChunkTable = sqliteTable(
  "event_payload_chunk",
  {
    payload_id: text().notNull(),
    chunk_index: integer().notNull(),
    text: text().notNull(),
    time_created: integer().notNull(),
    stage_token: text(),
    reclaim_token: text(),
    utf16_units: integer(),
    utf8_bytes: integer(),
  },
  (table) => [
    primaryKey({ columns: [table.payload_id, table.chunk_index] }),
    index("event_payload_chunk_time_created_idx").on(table.time_created),
  ],
)

/**
 * Epoch-2 ChunkDB externalized payload table (schema owned by schema-v2; this
 * drizzle definition is the read-side handle used by the rehydration path).
 * `bytes` is a BLOB holding either a raw JSON UTF-8 payload or an OCDB v2 frame
 * (see json-codec.decodeValueBytes). `value_id` is the promoting event's
 * `(aggregate_id, seq)`-derived key; `sha256` dedups identical payloads within
 * an aggregate so repeats collapse to one row.
 */
export const EventValueTable = sqliteTable(
  "event_value",
  {
    aggregate_id: text().notNull(),
    value_id: text().notNull(),
    sha256: text().notNull(),
    raw_len: integer().notNull(),
    bytes: blob().notNull(),
    refs: integer().notNull().default(1),
    time_promoted: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.aggregate_id, table.value_id] }),
    uniqueIndex("event_value_agg_sha_idx").on(table.aggregate_id, table.sha256),
  ],
)
