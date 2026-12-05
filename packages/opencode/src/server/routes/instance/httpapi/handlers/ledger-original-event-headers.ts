/**
 * P6 SOURCE-ONLY original OXP EventV2 transport invalidation cursor.
 *
 * A future *authenticated* HTTP/ACP/Desktop event bridge may adapt these
 * headers to its own connected replay protocol. This is NOT an SSE endpoint
 * and deliberately does not emit original EventV2 request/outcome bodies.
 * All readers MUST share the exact same ACTIVE private-ledger generation as
 * the original producer and the detail/delete/inspection consumers.
 *
 * The supplied authorize callback is MANDATORY. It is executed before the
 * reader and again at response egress. It must prove caller visibility of
 * this specific parent activity. A private ledger lease alone is NOT ACL.
 * Cursor is per-ACTIVITY and not a global Last-Event-ID/SSE cursor.
 */
export * as OxpLedgerOriginalEventHeaders from "./ledger-original-event-headers"

import { Effect } from "effect"
import { and, asc, eq, gt } from "drizzle-orm"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import type { Database } from "@opencode-ai/core/database/database"
import { OxpActivity as OxpHistoryContract } from "@opencode-ai/schema/oxp-activity"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import type { OxpActivitySchema } from "@opencode-ai/core/oxp-activity/schema"

function durableType(definition: { readonly type: string; readonly durable?: { readonly version: number } }) {
  if (!definition.durable) throw new Error("OXP original history event lacks its durable contract")
  return EventV2.versionedType(definition.type, definition.durable.version)
}

const KINDS = new Map([
  [durableType(OxpHistoryContract.HistoryEvent.InvocationAdmitted), "admitted"],
  [durableType(OxpHistoryContract.HistoryEvent.InvocationProgress), "progress"],
  [durableType(OxpHistoryContract.HistoryEvent.InvocationSettled), "settled"],
] as const)

const MAX_LIMIT = 100

export interface CursorInput {
  /** Per original parent-aggregate EventV2 sequence, -1 means start. */
  readonly after?: number
  readonly limit?: number
}

export interface Header {
  readonly id: EventV2.ID
  readonly seq: number
  readonly kind: "admitted" | "progress" | "settled"
}

export interface Page {
  readonly activityID: OxpActivitySchema.ActivityID
  readonly events: readonly Header[]
  readonly more: boolean
  readonly nextAfter: number
  /** Never treat header-only notifications as verified original payloads. */
  readonly proof: "private-event-v2-headers-only"
}

/** Typed consumer primitive: caller must supply its OWN visibility check.
 * The Core SQL projection intentionally selects NO event.data, so private
 * tool args/results/credentials never enter this response or response heap.
 */
export function page<E>(
  domain: OxpLedgerDomain.Interface,
  activityID: OxpActivitySchema.ActivityID,
  input: CursorInput,
  authorize: () => Effect.Effect<void, E>,
) {
  return Effect.gen(function* () {
    OxpLedgerDomain.requireLiveOwner(domain)
    if (
      domain.status !== "source-candidate-not-installed" ||
      domain.database.filename !== OxpLedger.filename(domain.expected.canonicalMainFilename)
    ) throw new Error("OXP original EventV2 header consumer has no pinned physical private owner")
    const after = input.after ?? -1
    const limit = input.limit ?? 50
    if (!Number.isSafeInteger(after) || after < -1 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT ||
        !String(activityID).startsWith("oxpa_") || String(activityID).length > 128) {
      throw new Error("Invalid private OXP original EventV2 cursor or activity ID")
    }
    yield* authorize()
    const inspect = (connection: Database.DatabaseShape) =>
      connection.transaction((tx) => Effect.gen(function* () {
        OxpLedgerDomain.requireLiveOwner(domain)
        yield* OxpLedgerGeneration.requireActive(tx, domain.expected)
        // Scalar indexed columns only; never decode or deserialize event.data.
        // Every cursor is aggregate-scoped, not the native/global SSE cursor.
        const selected = yield* tx.select({
          id: EventTable.id, seq: EventTable.seq, type: EventTable.type,
        }).from(EventTable)
          .where(and(eq(EventTable.aggregate_id, activityID), gt(EventTable.seq, after)))
          .orderBy(asc(EventTable.seq))
          .limit(limit + 1)
          .all().pipe(Effect.orDie)
        const more = selected.length > limit
        const headers = (more ? selected.slice(0, limit) : selected).map((row): Header => {
          const kind = KINDS.get(row.type)
          if (!kind) {
            // An unexpected event in an OXP-only original aggregate cannot
            // be silently dropped or misrepresented as a known OXP phase.
            throw new Error("OXP original aggregate has an unsupported durable event type")
          }
          return { id: row.id, seq: row.seq, kind }
        })
        yield* authorize()
        OxpLedgerDomain.requireLiveOwner(domain)
        return {
          activityID,
          events: headers,
          more,
          nextAfter: headers.at(-1)?.seq ?? after,
          proof: "private-event-v2-headers-only" as const,
        } satisfies Page
      }), { behavior: "deferred" })
    return yield* (domain.database.withScanDb
      ? domain.database.withScanDb(inspect)
      : inspect(domain.database.readDb))
  })
}
