export * as ContextInspection from "./inspection"

import { Effect } from "effect"
import { and, eq, inArray, sql } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { SessionContextStateTable } from "@opencode-ai/core/session/sql"
import { MessageV2 } from "@/session/message-v2"
import { SessionLedger } from "./ledger"
import { EffectiveContextCompiler } from "./compiler"
import { projectContextPreview } from "./preview"

// At most 150 newest messages / three small SQL pages use the low-latency
// shared WAL reader. Larger histories belong to the lazily opened, independent
// analytical scan lane so unrelated provider/UI reads do not queue behind a
// long-running context inspector. Even deeply compacted 5k+ physical histories
// usually resolve within these three pages without opening the scan lane.
export const INTERACTIVE_HISTORY_PAGE_BUDGET = 3

// Overlay rows are only ever consulted for messages present in the returned
// compacted tail (SessionLedger.buildWithRows / EffectiveContextCompiler.compile
// look up by returned message id). A confirmed compaction tail therefore never
// needs historical overlays *for the ledger/preview projection*. The probe keeps
// the sparse common case on the legacy single indexed SELECT: if the bounded
// probe returns at most MAX_LEGACY_OVERLAY_PROBE rows, that result is already the
// complete overlay set. Only a larger Session re-queries the composite primary
// key for the returned tail ids. This is query-strategy selection, not
// ledger/preview truncation. For a dense compacted Session the raw internal
// `Snapshot.overlays` payload is intentionally a tail-scoped subset (its shape
// changes); only the derived ledger/preview are authoritative, and they stay
// exact because SessionLedger.buildWithRows / EffectiveContextCompiler.compile
// consult overlays solely by returned message id. No HTTP route or other caller
// returns raw `snapshot.overlays`: session/context/page.ts and the session-context
// handlers project ledger/preview only.
//
// Legacy `text({ mode: "json" })` decoding throws on malformed `override_data`
// for any row, including off-tail rows. Skipping those rows would turn a
// fail-closed inspection into a silent success, so a dense Session first proves
// every overlay JSON value is valid with native `json_valid()` (bounded scan,
// no JS decode). If any row is malformed, the legacy all-overlay SELECT runs and
// reproduces the original failure.
const MAX_LEGACY_OVERLAY_PROBE = 256
const MAX_SCOPED_OVERLAY_MESSAGES = 512

const overlaySelection = {
  message_id: SessionContextStateTable.message_id,
  excluded: SessionContextStateTable.excluded,
  pinned: SessionContextStateTable.pinned,
  override_data: SessionContextStateTable.override_data,
}

/**
 * Durable producer marker *shape* only: a non-pending compaction part carrying
 * a tail anchor and promoted checkpoint id. This is deliberately NOT an admission
 * proof; admission stays owned by CompactionAdmission and readCompactedFrom.
 * Exactness does not depend on this predicate: scoped selection can only omit
 * overlays that the derived ledger/preview never consult. The predicate merely
 * avoids the scoped rewrite for histories that are not obviously a bounded tail.
 */
function hasCompactionTailMarker(messages: readonly { info: { role: string }; parts: readonly { type: string }[] }[]) {
  return messages.some((message) =>
    message.info.role === "user" &&
    message.parts.some((part) => {
      const marker = part as {
        type?: string
        pending?: boolean
        tail_start_id?: unknown
        checkpoint_message_id?: unknown
      }
      return (
        marker.type === "compaction" &&
        marker.pending !== true &&
        typeof marker.tail_start_id === "string" &&
        Boolean(marker.checkpoint_message_id)
      )
    }),
  )
}

/**
 * One committed read-only WAL snapshot of the canonical effective V1 history,
 * compaction-tail ordering, and conversation-control overlay state.
 *
 * This is a domain inspection surface, NOT the Usage/occupancy scalar snapshot,
 * and never loads or acquires a workspace Instance. A deferred transaction
 * guarantees that separate cursor pages and overlays cannot refer to different
 * committed versions during a single request.
 */
export const read = Effect.fn("ContextInspection.read")(function* (sessionID: string) {
  const { readDb, scanDb } = yield* Database.Service
  const from = (reader: Database.DatabaseShape, maxPages?: number) => reader.transaction((tx) =>
    Effect.gen(function* () {
      const messages = yield* MessageV2.readCompactedFrom(sessionID as any, tx, { maxPages })
      const legacy = () =>
        tx
          .select(overlaySelection)
          .from(SessionContextStateTable)
          .where(eq(SessionContextStateTable.session_id, sessionID as any))
          .all()
          .pipe(Effect.orDie)

      const ids = [...new Set(messages.map((message) => String(message.info.id)))]
      const canScope =
        ids.length > 0 &&
        ids.length <= MAX_SCOPED_OVERLAY_MESSAGES &&
        hasCompactionTailMarker(messages)

      let overlays
      if (!canScope) {
        // No compaction-tail marker, an oversized visible tail (> MAX_SCOPED
        // message ids), or un-compacted history keeps the legacy overlay shape.
        // The scan retry is NOT automatically legacy: if it re-reads a compacted
        // tail whose visible ids still fit the cap (for example >150 but <=512),
        // scoped selection applies there too.
        overlays = yield* legacy()
      } else {
        const probe = yield* tx
          .select(overlaySelection)
          .from(SessionContextStateTable)
          .where(eq(SessionContextStateTable.session_id, sessionID as any))
          .limit(MAX_LEGACY_OVERLAY_PROBE + 1)
          .all()
          .pipe(Effect.orDie)
        if (probe.length <= MAX_LEGACY_OVERLAY_PROBE) {
          overlays = probe
        } else {
          const malformed = yield* tx
            .select({ message_id: SessionContextStateTable.message_id })
            .from(SessionContextStateTable)
            .where(
              and(
                eq(SessionContextStateTable.session_id, sessionID as any),
                sql`json_valid(${SessionContextStateTable.override_data}) = 0`,
              ),
            )
            .limit(1)
            .all()
            .pipe(Effect.orDie)
          overlays =
            malformed.length > 0
              ? yield* legacy()
              : yield* tx
                  .select(overlaySelection)
                  .from(SessionContextStateTable)
                  .where(
                    and(
                      eq(SessionContextStateTable.session_id, sessionID as any),
                      inArray(SessionContextStateTable.message_id, ids as any),
                    ),
                  )
                  .all()
                  .pipe(Effect.orDie)
        }
      }
      return { messages, overlays }
    }),
    { behavior: "deferred" },
  )
  // The bounded first attempt is a full committed WAL snapshot. When its page
  // budget is exceeded, the transaction is rolled back before acquiring the
  // scan connection. Retry *all* history+overlays as one fresh snapshot; never
  // stitch rows from two commits or return a plausible incomplete ledger.
  return yield* from(readDb, INTERACTIVE_HISTORY_PAGE_BUDGET).pipe(
    Effect.catchIf(
      (error): error is MessageV2.ContextHistoryScanRequired => error instanceof MessageV2.ContextHistoryScanRequired,
      () => Effect.flatMap(scanDb(), (reader) => from(reader)),
    ),
  )
})

export type Snapshot = Effect.Success<ReturnType<typeof read>>

export function ledger(sessionID: string, snapshot: Snapshot) {
  return SessionLedger.buildWithRows(
    { sessionID, messages: snapshot.messages },
    snapshot.overlays,
  )
}

export function preview(sessionID: string, snapshot: Snapshot) {
  const totals = ledger(sessionID, snapshot)
  const state = new Map(snapshot.overlays.map((row) => [
    row.message_id,
    {
      excluded: row.excluded,
      pinned: row.pinned,
      overrideData: (row.override_data as Record<string, unknown> | null) ?? undefined,
    },
  ] as const))
  const compiled = EffectiveContextCompiler.compile({ messages: snapshot.messages, state })
  return projectContextPreview({ messages: snapshot.messages, ledger: totals, compiled })
}
