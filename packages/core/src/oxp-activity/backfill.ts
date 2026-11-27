export * as OxpHistoryBackfill from "./backfill"

import { Effect, Exit } from "effect"
import { and, eq, gt, inArray, like } from "drizzle-orm"
import { OxpActivity } from "@opencode-ai/schema/oxp-activity"
import { EventV2 } from "../event"
import { EventTable } from "../event/sql"
import type { DatabaseShape } from "../database/database"
import { OxpHistoryPayloadTable, OxpInvocationDetailTable, OxpInvocationTable } from "./sql"
import { phaseEventID } from "./history-event-id"

export type Provenance = "legacy_transcript_v1" | "legacy_sqlite_detail" | "summary_only"

/** Minimal gzip-transcript shape backfill consumes. Structural so core does not depend on tool-transcript types. */
export interface GzipTranscriptRecord {
  readonly projection?: unknown
  readonly args?: unknown
  readonly output?: unknown
  readonly structuredContent?: unknown
  readonly content?: unknown
  readonly capture?: { truncated?: boolean; redacted?: boolean; mediaOmitted?: number }
  readonly [key: string]: unknown
}

export interface BackfillOptions {
  readonly hasGzip?: (invocationID: string) => boolean
  readonly readGzipTranscript?: (
    invocationID: string,
    part: "request" | "outcome",
  ) => Promise<GzipTranscriptRecord | null> | GzipTranscriptRecord | null
  readonly limit?: number
}

export interface BackfillResult {
  readonly migrated: number
  readonly skipped: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Lossless JSON round-trip copy: never stringify the caller's object, never carry getters/cycles into event data. */
function losslesslySanitized(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  try {
    const roundTripped = JSON.parse(JSON.stringify(value)) as unknown
    return isRecord(roundTripped) ? roundTripped : undefined
  } catch {
    return undefined
  }
}

function captureFlags(transcript: GzipTranscriptRecord | null | undefined) {
  const capture = transcript?.capture
  const truncated = capture?.truncated === true
  const redacted = capture?.redacted === true
  const mediaOmitted = typeof capture?.mediaOmitted === "number" && capture.mediaOmitted > 0
    ? capture.mediaOmitted
    : undefined
  return { truncated, redacted, mediaOmitted }
}

// Deterministic source order for the SQL join select: sqlite's left join would
// otherwise emit an implementation-chosen column order; pick explicitly.
const IGNORED_DETAIL_COLUMNS = { request: true, outcome: true } as const
void IGNORED_DETAIL_COLUMNS

/**
 * Temporary no-schema release guard. EventV2's admit callback executes under
 * the same BEGIN IMMEDIATE writer reservation as event/sequence/projector
 * insertion. A prior history event for this invocation+phase must cause
 * atomic refusal, even when the old projector pointer row is absent or the
 * older event was written under a foreign aggregate.
 *
 * A capped cross-aggregate scan checks at most 128 phase-type candidates
 * using indexed event-ID lookups for payload pages. More candidates,
 * unknown/staged/corrupt data or an unreadable identity are a refusal,
 * NOT permission to publish another event. A future
 * durable (invocation_id, phase) index and pointer-only replay will remove
 * this intentionally restrictive compatibility scan.
 */
export class BackfillPhaseUncertain extends Error {
  readonly _tag = "OXP_BACKFILL_PHASE_UNCERTAIN"
  constructor(
    readonly activityID: string,
    readonly invocationID: string,
    readonly phase: "admitted" | "settled",
    readonly reason: string,
  ) {
    super("OXP history backfill refused: " + reason)
    this.name = "BackfillPhaseUncertain"
  }
}

const assertPhaseVacant = (
  activityID: string,
  invocationID: string,
  phase: "admitted" | "settled",
) => (_seq: number, writer: DatabaseShape) =>
  Effect.gen(function* () {
    const definition = phase === "admitted"
      ? OxpActivity.HistoryEvent.InvocationAdmitted
      : OxpActivity.HistoryEvent.InvocationSettled
    const durable = definition.durable
    if (!durable) {
      return yield* Effect.die(new BackfillPhaseUncertain(activityID, invocationID, phase, "definition is not durable"))
    }
    const typePrefix = definition.type
    // Old pre-projector events may have random IDs under a *different*
    // aggregate. An aggregate-local scan would miss a global phase conflict.
    // First select IDs only, then fail closed if the candidate cap is hit.
    const keys = yield* writer
      .select({ id: EventTable.id })
      .from(EventTable)
      .where(like(EventTable.type, `${typePrefix}%`))
      .orderBy(EventTable.id)
      .limit(129)
      .all()
      .pipe(Effect.orDie)
    if (keys.length > 128) {
      return yield* Effect.die(new BackfillPhaseUncertain(activityID, invocationID, phase, "bounded identity scan exceeded"))
    }
    // The publication check runs under the EventV2 writer reservation.
    // Payload reads remain bounded to eight ID-indexed rows per page.
    let decodedCodeUnits = 0
    for (let index = 0; index < keys.length; index += 8) {
      const ids = keys.slice(index, index + 8).map((entry) => entry.id)
      const candidates = yield* writer
        .select({ id: EventTable.id, aggregateID: EventTable.aggregate_id, type: EventTable.type, data: EventTable.data })
        .from(EventTable)
        .where(inArray(EventTable.id, ids))
        .all()
        .pipe(Effect.orDie)
      if (candidates.length !== ids.length) {
        return yield* Effect.die(new BackfillPhaseUncertain(activityID, invocationID, phase, "phase candidate disappeared"))
      }
      for (const candidate of candidates) {
        if (!candidate.type.startsWith(typePrefix)) {
          return yield* Effect.die(new BackfillPhaseUncertain(activityID, invocationID, phase, "unexpected candidate event type"))
        }
        const data = candidate.data
        // Driver decoding is bounded by the 8-row page. A conservative
        // UTF-16 estimate prevents a long writer reservation under large
        // unrelated inline payloads. Opaque external refs are never hydrated.
        try { decodedCodeUnits += JSON.stringify(data).length } catch {
          return yield* Effect.die(new BackfillPhaseUncertain(activityID, invocationID, phase, "unserializable historical identity"))
        }
        if (decodedCodeUnits > 1_048_576) {
          return yield* Effect.die(new BackfillPhaseUncertain(activityID, invocationID, phase, "writer-side identity byte budget exceeded"))
        }
        if (!isRecord(data) || typeof data.invocationID !== "string" ||
          typeof data.activityID !== "string" || data.activityID !== candidate.aggregateID) {
          return yield* Effect.die(new BackfillPhaseUncertain(activityID, invocationID, phase, "unverifiable preexisting history event"))
        }
        if (data.invocationID === invocationID) {
          return yield* Effect.die(new BackfillPhaseUncertain(activityID, invocationID, phase, "durable phase already exists without a safe replay contract"))
        }
      }
    }
  })

/**
 * Conservative, nondestructive backfill for invocations without a history
 * pointer. Its pre-publish identity guard runs in the EventV2 writer
 * transaction: an existing same-phase event or an unverifiable candidate
 * REFUSES migration rather than generating a second durable event.
 *
 * Source order is readable gzip transcript, SQLite invocation-detail, then
 * explicitly labeled summary-only. Gzip presence without readable bytes
 * skips migration. Source gzip files are never deleted; the projector
 * stamps migrated_from atomically with admission. Pointer-only repair and
 * cross-database arbitration remain future release-gating work.
 */
export const backfillLegacyHistory = Effect.fn("OxpHistoryBackfill.backfill")(function* (
  db: DatabaseShape,
  events: EventV2.Interface,
  options: BackfillOptions = {},
) {
  // Migration budget must apply BEFORE materialization. This is a keyset scan
  // on the invocation primary key, not an all-row historical join followed by
  // an application-side slice. Memory and per-page read latency are bounded.
  const PAGE_ROWS = 128
  const page = (after: string | undefined) =>
    db
      .select({
        id: OxpInvocationTable.id,
        activity_id: OxpInvocationTable.activity_id,
        host_run_id: OxpInvocationTable.host_run_id,
        observed_epoch: OxpInvocationTable.observed_epoch,
        plane: OxpInvocationTable.plane,
        tool: OxpInvocationTable.tool,
        action: OxpInvocationTable.action,
        root_id: OxpInvocationTable.root_id,
        root_alias: OxpInvocationTable.root_alias,
        status: OxpInvocationTable.status,
        error_code: OxpInvocationTable.error_code,
        time_started: OxpInvocationTable.time_started,
        time_completed: OxpInvocationTable.time_completed,
        detail_request: OxpInvocationDetailTable.request,
        detail_outcome: OxpInvocationDetailTable.outcome,
      })
      .from(OxpInvocationTable)
      .leftJoin(OxpInvocationDetailTable, eq(OxpInvocationDetailTable.invocation_id, OxpInvocationTable.id))
      .where(after === undefined ? undefined : gt(OxpInvocationTable.id, after as never))
      .orderBy(OxpInvocationTable.id)
      .limit(PAGE_ROWS)
      .all()
      .pipe(Effect.orDie)

  // The canonical event ID is authoritative even if an optional projector
  // did not materialize an invocation pointer in an older process.
  const admitted = OxpActivity.HistoryEvent.InvocationAdmitted
  if (!admitted.durable) return yield* Effect.die(new Error("OXP admission definition must be durable"))
  const admittedType = EventV2.versionedType(admitted.type, admitted.durable.version)

  let migrated = 0
  let skipped = 0
  const limit = options.limit ?? Number.POSITIVE_INFINITY
  const readGzip = options.readGzipTranscript
  let cursor: string | undefined

  while (migrated < limit) {
    const rows = yield* page(cursor)
    if (rows.length === 0) break
    for (const row of rows) {
      if (migrated >= limit) break
      cursor = row.id
      const existing = yield* db
        .select({ invocation_id: OxpHistoryPayloadTable.invocation_id })
        .from(OxpHistoryPayloadTable)
        .where(eq(OxpHistoryPayloadTable.invocation_id, row.id))
        .get()
        .pipe(Effect.orDie)
      if (existing) {
        skipped++
        continue
      }

      // The immutable EventV2 row can predate projector installation. A
      // missing pointer must never license a second claim of the stable ID.
      const stored = yield* db.select().from(EventTable)
        .where(eq(EventTable.id, phaseEventID(row.id, "admitted")))
        .get().pipe(Effect.orDie)
      if (stored) {
        const conflict = (reason: string) =>
          Effect.die(new BackfillPhaseUncertain(row.activity_id, row.id, "admitted", reason))
        if (stored.aggregate_id !== row.activity_id || stored.type !== admittedType) {
          return yield* conflict("stable admission ID belongs to a different owner or type")
        }
        const hydrated = yield* Effect.exit(EventV2.rehydrateEvents(db, row.activity_id, [stored]))
        if (Exit.isFailure(hydrated)) return yield* conflict("existing admission cannot be verified")
        const data = hydrated.value[0]?.data
        if (!isRecord(data) || data.activityID !== row.activity_id ||
          data.invocationID !== row.id || data.hostRunID !== row.host_run_id ||
          data.plane !== row.plane || data.tool !== row.tool ||
          data.startedAt !== row.time_started) {
          return yield* conflict("stable admission ID has inconsistent invocation identity")
        }
        // Terminal settlement/pointer-only repair requires a separate audited
        // procedure. Skipping may preserve a live row, but must not certify a
        // terminal invocation whose history pointer is still missing.
        if (row.status !== "running") {
          return yield* conflict("terminal admission exists without an authoritative pointer")
        }
        skipped++
        continue
      }

      // (a) gzip transcript, lossless: request = transcript.args, outcome = full transcript object.
      let requestPayload: Record<string, unknown> | undefined
      let outcomePayload: Record<string, unknown> | undefined
      let gzipFlags: { truncated: boolean; redacted: boolean; mediaOmitted?: number; captureAtLeastOne: boolean } = {
        truncated: false,
        redacted: false,
        captureAtLeastOne: false,
      }
      let gzipSeen = false

      if (readGzip) {
        const [requestTranscript, outcomeTranscript] = yield* Effect.promise(() =>
          Promise.all([
            Promise.resolve(readGzip(row.id, "request")),
            Promise.resolve(readGzip(row.id, "outcome")),
          ]),
        ).pipe(Effect.orDie)
        if (requestTranscript || outcomeTranscript) {
          gzipSeen = true
          // request = transcript.args (lossless JSON round-trip); preserve capture flags.
          const reqArgs = requestTranscript?.args
          requestPayload = (isRecord(reqArgs) ? losslesslySanitized(reqArgs) : undefined) ??
            (reqArgs === undefined
              ? (losslesslySanitized(requestTranscript ?? undefined) ?? undefined)
              : { args: losslesslySanitized(reqArgs) ?? reqArgs })
          // Some transcripts wrap args under a record; fall back to full-object copy.
          if (!requestPayload && requestTranscript) {
            requestPayload = losslesslySanitized(requestTranscript) ?? undefined
          }
          // outcome = full transcript object (content/structuredContent/output etc.).
          if (outcomeTranscript) {
            outcomePayload = losslesslySanitized(outcomeTranscript) ?? undefined
          }
          const rf = captureFlags(requestTranscript)
          const of = captureFlags(outcomeTranscript)
          gzipFlags = {
            truncated: rf.truncated || of.truncated,
            redacted: rf.redacted || of.redacted,
            mediaOmitted: (rf.mediaOmitted ?? 0) + (of.mediaOmitted ?? 0) > 0 ? ((rf.mediaOmitted ?? 0) + (of.mediaOmitted ?? 0)) : undefined,
            captureAtLeastOne: true,
          }
        }
      }
      // A presence hint is not the source bytes. Never publish a summary-only
      // placeholder with transcript provenance: the detail reader would prefer
      // that fabricated "migrated" event over the actual legacy gzip. Keep the
      // original source intact and leave this invocation for a future readable
      // source/repair pass.
      if (!gzipSeen && options.hasGzip?.(row.id) === true) {
        skipped++
        continue
      }
      // Running invocations may still have an authoritative normal recorder.
      // Neither synthesized summaries nor live SQLite detail proves a
      // historical owner. Only independently readable archived transcript
      // bytes justify a provisional legacy admission while still running.
      if (row.status === "running" && !gzipSeen) {
        // A skipped active row still must refuse a pre-projector *foreign*
        // phase; a later publication rechecks under BEGIN IMMEDIATE.
        yield* assertPhaseVacant(row.activity_id, row.id, "admitted")(0, db)
        skipped++
        continue
      }

      // (b) SQLite detail: publish row.detail.request / row.detail.outcome verbatim.
      const detailRequest = isRecord(row.detail_request) ? losslesslySanitized(row.detail_request) : undefined
      const detailOutcome = isRecord(row.detail_outcome) ? losslesslySanitized(row.detail_outcome) : undefined

      let provenance: Provenance = "summary_only"
      let migratedFrom = "summary-only"
      let request = requestPayload
      let outcome = outcomePayload

      if (gzipSeen) {
        provenance = "legacy_transcript_v1"
        migratedFrom = "transcript-v1"
      } else if (detailRequest !== undefined || detailOutcome !== undefined) {
        provenance = "legacy_sqlite_detail"
        migratedFrom = "sqlite-detail"
        request = detailRequest ?? request
        outcome = detailOutcome ?? outcome
      }

      // (c) summary only.
      const summary: Record<string, unknown> = {
        migrated_from: migratedFrom,
        tool: row.tool,
        ...(row.action ? { action: row.action } : {}),
        ...(row.error_code ? { errorCode: row.error_code } : {}),
      }
      // Keep partial gzip capture honest: a request is not an outcome,
      // and a summary is not missing transcript content. For legacy SQLite
      // detail or summary-only sources, retain explicitly labeled summaries.
      const requestProvenance: Provenance = request === undefined && !gzipSeen ? "summary_only" : provenance
      const outcomeProvenance: Provenance = outcome === undefined && !gzipSeen ? "summary_only" : provenance
      if (!gzipSeen) {
        if (request === undefined) request = summary
        if (outcome === undefined) outcome = summary
      }

      yield* events.publish(OxpActivity.HistoryEvent.InvocationAdmitted, {
        activityID: row.activity_id,
        invocationID: row.id,
        hostRunID: row.host_run_id,
        ...(row.observed_epoch === undefined || row.observed_epoch === null
          ? {}
          : { observedEpoch: row.observed_epoch }),
        plane: row.plane as never,
        tool: row.tool,
        ...(row.action ? { action: row.action } : {}),
        ...(row.root_id ? { rootID: row.root_id } : {}),
        ...(row.root_alias ? { rootAlias: row.root_alias } : {}),
        ...(request === undefined ? {} : { request }),
        requestProvenance,
        requestPayloadState: request === undefined ? "unavailable" : "inline",
        ...(gzipFlags.truncated ? { truncated: true } : {}),
        ...(gzipFlags.redacted ? { redacted: true } : {}),
        ...(gzipFlags.mediaOmitted !== undefined ? { mediaOmitted: true } : {}),
        startedAt: row.time_started,
        turnKind: "attributed",
      }, { id: phaseEventID(row.id, "admitted"), admit: assertPhaseVacant(row.activity_id, row.id, "admitted") })

      if (row.status !== "running" && row.status !== undefined) {
        yield* events.publish(OxpActivity.HistoryEvent.InvocationSettled, {
          activityID: row.activity_id,
          invocationID: row.id,
          status: row.status as never,
          ...(row.error_code ? { errorCode: row.error_code } : {}),
          ...(outcome === undefined ? {} : { outcome }),
          outcomeProvenance,
          outcomePayloadState: outcome === undefined ? "unavailable" : "inline",
          ...(gzipFlags.truncated ? { truncated: true } : {}),
          ...(gzipFlags.redacted ? { redacted: true } : {}),
          ...(gzipFlags.mediaOmitted !== undefined ? { mediaOmitted: true } : {}),
          completedAt: row.time_completed ?? row.time_started,
        }, { id: phaseEventID(row.id, "settled"), admit: assertPhaseVacant(row.activity_id, row.id, "settled") })
      }

      // The writer-aware admission projector records migrated_from in the
      // EventV2 transaction with admitted_seq. Do not issue a separate UPDATE:
      // it would add writer contention and could be lost after the event COMMIT.
      migrated++
    }
  }

  return { migrated, skipped } satisfies BackfillResult
})

/**
 * Verify exact durable phases, not merely a pointer row or some same-activity
 * history event. Every read is bounded: invocation ID keyset pages and direct
 * (aggregate_id, seq) event lookups. Full decoded identity must match; raw
 * compressed/staged EventTable.data is not an identity oracle.
 *
 * This reports one missing/inconsistent invocation per row, without repairing
 * any source or fabricating events. A separate audited repair process owns that.
 */
export const verifyBackfill = Effect.fn("OxpHistoryBackfill.verify")(function* (db: DatabaseShape, events?: EventV2.Interface) {
  const { EventTable } = yield* Effect.promise(() => import("../event/sql"))
  const admitted = OxpActivity.HistoryEvent.InvocationAdmitted
  const settled = OxpActivity.HistoryEvent.InvocationSettled
  if (!admitted.durable || !settled.durable) {
    return yield* Effect.die(new Error("OXP history definitions must be durable"))
  }
  const admittedType = EventV2.versionedType(admitted.type, admitted.durable.version)
  const settledType = EventV2.versionedType(settled.type, settled.durable.version)
  const pageSize = 128
  let cursor: string | undefined
  let total = 0
  let missing = 0
  void events

  const validPhase = (activityID: string, invocationID: string, seq: number | null, type: string) =>
    Effect.gen(function* () {
      if (seq === null || !Number.isSafeInteger(seq) || seq < 0) return false
      const row = yield* db
        .select()
        .from(EventTable)
        .where(and(eq(EventTable.aggregate_id, activityID), eq(EventTable.seq, seq)))
        .get()
        .pipe(Effect.orDie)
      if (!row || row.type !== type) return false
      // A durable reference may be staged or compressed. Resolve it through
      // the actual EventV2 reader, never by treating raw data as a JS object.
      const decoded = yield* Effect.exit(EventV2.rehydrateEvents(db, activityID, [row]))
      if (Exit.isFailure(decoded)) return false
      const value = decoded.value[0]?.data
      return isRecord(value) && value.activityID === activityID && value.invocationID === invocationID
    })

  while (true) {
    const page = yield* db
      .select({
        id: OxpInvocationTable.id,
        activityID: OxpInvocationTable.activity_id,
        status: OxpInvocationTable.status,
        pointerActivityID: OxpHistoryPayloadTable.activity_id,
        admittedSeq: OxpHistoryPayloadTable.admitted_seq,
        settledSeq: OxpHistoryPayloadTable.settled_seq,
      })
      .from(OxpInvocationTable)
      .leftJoin(OxpHistoryPayloadTable, eq(OxpHistoryPayloadTable.invocation_id, OxpInvocationTable.id))
      .where(cursor === undefined ? undefined : gt(OxpInvocationTable.id, cursor as never))
      .orderBy(OxpInvocationTable.id)
      .limit(pageSize)
      .all()
      .pipe(Effect.orDie)
    if (page.length === 0) break
    for (const row of page) {
      cursor = row.id
      total++
      if (row.pointerActivityID !== row.activityID ||
        !(yield* validPhase(row.activityID, row.id, row.admittedSeq, admittedType))) {
        missing++
        continue
      }
      const terminal = row.status !== "running"
      if (terminal) {
        if (!(yield* validPhase(row.activityID, row.id, row.settledSeq, settledType))) missing++
      } else if (row.settledSeq !== null) {
        // Settlement pointer for a still-running authoritative invocation
        // requires reconciliation; it cannot certify a valid migration.
        missing++
      }
    }
  }
  return { total, missing }
})
