/**
 * Offline, source-authoritative proof for legacy OXP EventV2 history.
 *
 * Historical EventV2 producers minted evt_<random> phase IDs before the
 * deterministic phaseEventID owner existed. A random ID alone is neither
 * proof of forgery nor proof of ownership. Retain it byte-for-byte only when
 * the original EventV2 body, version, aggregate, invocation row and exactly
 * one canonical phase pointer agree. This verifier NEVER repairs history.
 *
 * It supports the same three source representations as EventV2: JSON,
 * content-addressed staged event chunks, and sealed $cdbRef event_value.
 * Byte/SHA verification uses existing Core value and payload authorities;
 * missing/corrupt/unreviewed records refuse migration, not silent fallback.
 */
export * as OxpLedgerHistoryProof from "./ledger-history-proof"

import { Database as Sqlite } from "bun:sqlite"
import { createHash } from "node:crypto"
import { Schema } from "effect"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"
import { decodeValueBytes, decodeValueBytesObject } from "../database/json-codec"
import { EVENT_PAYLOAD_REF, isEventPayloadRef, prepareEventPayload } from "../event-payload"
import { EventV2 } from "../event"
import { OxpLedgerMigrationPlan as Plan } from "./ledger-migration-plan"
import { phaseEventID } from "./history-event-id"

const MAX_SOURCE_BYTES = 64 * 1024 * 1024
const MAX_CHUNKS = 512
const verified = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)
const same = (a: unknown, b: unknown) => (a ?? undefined) === (b ?? undefined)

export class HistoricalPhaseRejected extends Error {
  readonly _tag = "OXP_LEDGER_HISTORICAL_PHASE_REJECTED"
  constructor(readonly reason: string) {
    super("legacy OXP history event rejected: " + reason)
    this.name = "HistoricalPhaseRejected"
  }
}
function refuse(reason: string): never {
  throw new HistoricalPhaseRejected(reason)
}
type EventRow = { id: string; aggregate_id: string; seq: number; type: string; data: string | Uint8Array }
type Invocation = {
  id: string
  activity_id: string
  host_run_id: string
  observed_epoch: number | null
  plane: string
  tool: string
  action: string | null
  root_id: string | null
  root_alias: string | null
  status: string
  error_code: string | null
  time_started: number
}
type Pointer = { invocation_id: string; activity_id: string; admitted_seq: number | null; settled_seq: number | null }
type Phase = "admitted" | "settled" | "progress"

function decodeOriginal(db: Sqlite, row: EventRow): Record<string, unknown> {
  let body: unknown
  try {
    if (row.data.length > MAX_SOURCE_BYTES) return refuse("original EventV2 frame exceeds offline verification budget")
    const decoded = typeof row.data === "string" ? row.data : decodeValueBytes(row.data)
    if (Buffer.byteLength(decoded, "utf8") > MAX_SOURCE_BYTES) {
      return refuse("original EventV2 body exceeds offline verification budget")
    }
    body = JSON.parse(decoded)
  } catch (error) {
    if (error instanceof HistoricalPhaseRejected) throw error
    return refuse("original EventV2 data cannot be decoded")
  }
  if (!verified(body)) return refuse("original EventV2 data is not a JSON record")
  if (isEventPayloadRef(body)) {
    const { id, count } = body[EVENT_PAYLOAD_REF]
    if (!/^[a-f0-9]{64}$/.test(id) || count < 1 || count > MAX_CHUNKS) {
      return refuse("invalid staged original EventV2 payload reference")
    }
    const meta = db
      .query<
        {
          chunk_count: number
          refs: number
          state: string
          content_sha256: string | null
          content_bytes: number | null
        },
        [string]
      >("SELECT chunk_count,refs,state,content_sha256,content_bytes FROM event_payload_meta WHERE payload_id=?")
      .get(id)
    if (
      !meta ||
      meta.chunk_count !== count ||
      meta.refs <= 0 ||
      !["legacy", "ready"].includes(meta.state) ||
      (meta.content_sha256 != null && meta.content_sha256 !== id)
    ) {
      return refuse("unavailable or unowned staged original EventV2 payload")
    }
    const chunks = db
      .query<
        { chunk_index: number; text: string },
        [string]
      >("SELECT chunk_index,text FROM event_payload_chunk WHERE payload_id=? ORDER BY chunk_index")
      .all(id)
    if (chunks.length !== count) return refuse("missing original EventV2 payload chunks")
    let bytes = 0
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!
      if (chunk.chunk_index !== index) return refuse("out-of-order original EventV2 chunk")
      bytes += Buffer.byteLength(chunk.text, "utf8")
      if (bytes > MAX_SOURCE_BYTES) return refuse("original EventV2 payload exceeds offline verification budget")
    }
    const original = chunks.map((chunk) => chunk.text).join("")
    const prepared = prepareEventPayload(original)
    if (
      !prepared ||
      prepared.payloadID !== id ||
      prepared.chunks.length !== count ||
      prepared.contentBytes !== bytes ||
      (meta.content_bytes != null && meta.content_bytes !== bytes) ||
      chunks.some((chunk, index) => chunk.text !== prepared.chunks[index])
    ) {
      return refuse("original EventV2 payload digest or canonical chunk boundaries mismatch")
    }
    try {
      body = JSON.parse(original)
    } catch {
      return refuse("original staged EventV2 data is invalid JSON")
    }
  }
  // Sealed event payloads are bound to (aggregate_id,value_id), not a global
  // value ID. The Core decoder verifies frame CRC; we also verify raw SHA/len.
  if (verified(body) && Object.keys(body).length === 1 && typeof body.$cdbRef === "string") {
    const stored = db
      .query<
        { bytes: Uint8Array; sha256: string; raw_len: number },
        [string, string]
      >("SELECT bytes,sha256,raw_len FROM event_value WHERE aggregate_id=? AND value_id=?")
      .get(row.aggregate_id, body.$cdbRef)
    if (!stored || stored.raw_len <= 0 || stored.raw_len > MAX_SOURCE_BYTES) {
      return refuse("missing or oversized sealed original EventV2 payload")
    }
    try {
      const decoded = decodeValueBytesObject(stored.bytes)
      if (
        decoded.raw.byteLength !== stored.raw_len ||
        createHash("sha256").update(decoded.raw).digest("hex") !== stored.sha256
      ) {
        return refuse("sealed original EventV2 payload SHA or raw length mismatch")
      }
      body = decoded.value
    } catch (error) {
      if (error instanceof HistoricalPhaseRejected) throw error
      return refuse("sealed original EventV2 payload cannot be rehydrated")
    }
  }
  if (!verified(body) || isEventPayloadRef(body) || (Object.keys(body).length === 1 && "$cdbRef" in body)) {
    return refuse("unresolved original EventV2 data reference")
  }
  return body
}

function phaseOf(type: string): Phase {
  if (Plan.PHASE_TYPES.admitted.includes(type)) return "admitted"
  if (Plan.PHASE_TYPES.settled.includes(type)) return "settled"
  if (Plan.HISTORY_TYPES.includes(type)) return "progress"
  return refuse("unknown original EventV2 phase/type")
}
function decodeTyped(phase: Phase, data: Record<string, unknown>): Record<string, unknown> {
  const def =
    phase === "admitted"
      ? Contract.HistoryEvent.InvocationAdmitted
      : phase === "settled"
        ? Contract.HistoryEvent.InvocationSettled
        : Contract.HistoryEvent.InvocationProgress
  try {
    return Schema.decodeUnknownSync(def.data)(data) as Record<string, unknown>
  } catch {
    return refuse("original EventV2 phase data is not valid against the reviewed schema")
  }
}

/** Call only after establishing source writer exclusion and checking unknown,
 * foreign and orphan aggregate types. This is read-only, no data repair. */
export function verify(db: Sqlite) {
  const owner = db.query<Invocation, [string]>(
    "SELECT id,activity_id,host_run_id,observed_epoch,plane,tool,action,root_id,root_alias,status,error_code,time_started FROM oxp_invocation WHERE id=?",
  )
  const pointer = db.query<Pointer, [string]>(
    "SELECT invocation_id,activity_id,admitted_seq,settled_seq FROM oxp_history_payload WHERE invocation_id=?",
  )
  const seen = new Set<string>()
  let historicalRandomPhases = 0
  let admitted = 0
  let settled = 0
  let progress = 0
  const sourceEvents = db.query<EventRow, []>(
    "SELECT e.id,e.aggregate_id,e.seq,e.type,e.data FROM event e INNER JOIN oxp_parent_activity a ON a.id=e.aggregate_id WHERE e.type LIKE 'oxpHistory.%' ORDER BY e.aggregate_id,e.seq",
  )
  for (const event of sourceEvents.iterate()) {
    try {
      Schema.decodeUnknownSync(EventV2.ID)(event.id)
    } catch {
      refuse("invalid original EventV2 event ID")
    }
    const phase = phaseOf(event.type)
    const data = decodeTyped(phase, decodeOriginal(db, event))
    if (typeof data.invocationID !== "string") refuse("original event has no invocation identity")
    const invocation = owner.get(data.invocationID)
    if (
      !invocation ||
      invocation.activity_id !== event.aggregate_id ||
      data.activityID !== event.aggregate_id ||
      data.invocationID !== invocation.id
    ) {
      refuse("original event body does not belong to the claimed invocation and activity")
    }
    if (phase === "admitted") {
      if (
        data.hostRunID !== invocation.host_run_id ||
        !same(data.observedEpoch, invocation.observed_epoch) ||
        data.plane !== invocation.plane ||
        data.tool !== invocation.tool ||
        !same(data.action, invocation.action) ||
        !same(data.rootID, invocation.root_id) ||
        !same(data.rootAlias, invocation.root_alias) ||
        !Number.isSafeInteger(data.startedAt) ||
        Number(data.startedAt) <= 0
      ) {
        refuse("original admitted EventV2 metadata disagrees with invocation identity")
      }
    } else if (phase === "settled") {
      if (
        data.status !== invocation.status ||
        (data.errorCode !== undefined && !same(data.errorCode, invocation.error_code))
      ) {
        refuse("original settled EventV2 disagrees with durable invocation outcome")
      }
    }
    if (phase !== "progress") {
      const key = invocation.id + ":" + phase
      if (seen.has(key)) refuse("duplicate original OXP phase event for one invocation")
      seen.add(key)
      const p = pointer.get(invocation.id)
      if (
        !p ||
        p.activity_id !== event.aggregate_id ||
        (phase === "admitted" ? p.admitted_seq : p.settled_seq) !== event.seq
      ) {
        refuse("original phase event does not match the invocation history pointer")
      }
      if (event.id !== String(phaseEventID(invocation.id, phase))) historicalRandomPhases++
      if (phase === "admitted") admitted++
      else settled++
    } else progress++
  }
  for (const p of db
    .query<Pointer, []>("SELECT invocation_id,activity_id,admitted_seq,settled_seq FROM oxp_history_payload")
    .iterate()) {
    const invocation = owner.get(p.invocation_id)
    if (
      !invocation ||
      invocation.activity_id !== p.activity_id ||
      p.admitted_seq === null ||
      !seen.has(invocation.id + ":admitted") ||
      (p.settled_seq !== null && !seen.has(invocation.id + ":settled"))
    ) {
      refuse("original OXP pointer lacks a unique, verified phase event")
    }
  }
  return { admitted, settled, progress, historicalRandomPhases }
}
