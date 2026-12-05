/**
 * Deterministic, read-only selection policy for OFFLINE OXP history migration.
 *
 * This is a pure query plan over an externally quiesced source DB. Source
 * OXP owners include durable parent activities and orphan canonical OXP
 * history aggregates, not Session-like string prefix guesses.
 *
 * A migration copies only rows selected here; any unexpected event type
 * under an OXP aggregate is a hard conflict, never silently dropped.
 */
export * as OxpLedgerMigrationPlan from "./ledger-migration-plan"

import { EventV2 } from "../event"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"

const types = [
  Contract.HistoryEvent.InvocationAdmitted,
  Contract.HistoryEvent.InvocationSettled,
  Contract.HistoryEvent.InvocationProgress,
] as const

const variants = (definition: (typeof types)[number]) =>
  definition.durable ? [definition.type, EventV2.versionedType(definition.type, definition.durable.version)] : []

/** An admitted identity with a settled (or progress) type is not authentic,
 * even when the deterministic event ID and event sequence look plausible. */
export const PHASE_TYPES = Object.freeze({
  admitted: Object.freeze(variants(Contract.HistoryEvent.InvocationAdmitted)),
  settled: Object.freeze(variants(Contract.HistoryEvent.InvocationSettled)),
})

export const HISTORY_TYPES = Object.freeze([...new Set(types.flatMap(variants))])

const sqlQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
const accepted = HISTORY_TYPES.map(sqlQuote).join(",")

export const OWNERS = `(
  SELECT id FROM oxp_parent_activity
  UNION
  SELECT aggregate_id FROM event WHERE type IN (${accepted})
)`

const owned = (column: string) => `${column} IN ${OWNERS}`
const payload = `payload_id IN (
  SELECT DISTINCT json_extract(data, '$."$eventPayload".id')
  FROM event WHERE ${owned("aggregate_id")}
  AND json_valid(data)
)`
const semantics = `aggregate_key IN (
  SELECT aggregate_key FROM semantic_aggregate WHERE ${owned("aggregate_id")}
)`

export const ROW_FILTERS = Object.freeze({
  event_sequence: owned("aggregate_id"),
  event_compaction: owned("aggregate_id"),
  event: owned("aggregate_id"),
  event_semantic: semantics,
  semantic_aggregate: owned("aggregate_id"),
  semantic_entity: semantics,
  event_value: owned("aggregate_id"),
  event_value_dependency: owned("aggregate_id"),
  event_payload_meta: payload,
  event_payload_chunk: payload,
  oxp_parent_activity: "1=1",
  oxp_correlation_ref: "1=1",
  oxp_invocation: "1=1",
  oxp_invocation_detail: "1=1",
  oxp_invocation_link: "1=1",
  oxp_history_payload: "1=1",
  oxp_history_payload_snapshot: "1=1",
  oxp_history_outbox: "1=1",
} as const)

export type Table = keyof typeof ROW_FILTERS

export const INSERT_ORDER = Object.freeze([
  "oxp_parent_activity",
  "oxp_correlation_ref",
  "oxp_invocation",
  "oxp_invocation_detail",
  "oxp_invocation_link",
  "oxp_history_payload",
  "oxp_history_payload_snapshot",
  "oxp_history_outbox",
  "event_sequence",
  "event_compaction",
  "event_value",
  "event_value_dependency",
  "semantic_aggregate",
  "semantic_entity",
  "event",
  "event_semantic",
  "event_payload_meta",
  "event_payload_chunk",
] satisfies readonly Table[])

export const UNREVIEWED_OXP_EVENTS = `
  SELECT id,type,aggregate_id FROM event
  WHERE type LIKE 'oxpHistory.%' AND type NOT IN (${accepted})
  LIMIT 1
`

/** A genuine durable OXP activity must still have a canonical parent row.
 * A history-shaped event on an unrelated Session aggregate is NOT authority
 * to copy that Session's EventV2 sequence into the external ledger. Fail
 * closed and investigate legacy orphaning rather than trusting a type prefix.
 */
export const UNOWNED_OXP_HISTORY = `
  SELECT e.id,e.aggregate_id FROM event e
  WHERE e.type IN (${accepted})
    AND NOT EXISTS (SELECT 1 FROM oxp_parent_activity a WHERE a.id=e.aggregate_id)
  LIMIT 1
`

export const FOREIGN_OWNED_EVENT = `
  SELECT id,type,aggregate_id FROM event
  WHERE ${owned("aggregate_id")} AND type NOT IN (${accepted})
  LIMIT 1
`

export const BROKEN_PAYLOAD_REF = `
  SELECT id FROM event
  WHERE ${owned("aggregate_id")}
    AND (
      NOT json_valid(data)
      OR (
        json_type(data, '$."$eventPayload"') IS NOT NULL
        AND (
          json_type(data, '$."$eventPayload".id') != 'text'
          OR json_extract(data, '$."$eventPayload".id') NOT IN
             (SELECT payload_id FROM event_payload_meta)
        )
      )
    )
  LIMIT 1
`

export const OUTBOX_UNSETTLED = `
  SELECT COUNT(*) AS count FROM oxp_history_outbox
  WHERE status IN ('pending','quarantined')
`
