/**
 * P6.4 SOURCE-ONLY, NOT MOUNTED: private original OXP live invalidation
 * transport for a future unified /global/event, ACP and Desktop cutover.
 *
 * This does NOT replace the global Session stream, mint native EventV2 IDs,
 * route history consumers, or authorize any actual HTTP principal. It merely
 * projects the EXACT original private EventV2 bus into tiny ID-only notices
 * using a bounded, volatile replay ring. The caller MUST hydrate the P6.1
 * authenticated private activity snapshot when there is no resumable cursor
 * or the ring detects a gap; this is not a substitute for durable history.
 *
 * No request/outcome/detail/correlation/root/secret/media payload is retained,
 * read from native Session, decoded, or broadcast by this source.
 */
export * as OxpLedgerOriginalEventFeed from "./ledger-original-event-feed"

import { Effect } from "effect"
import { OxpActivity as Contract } from "@opencode-ai/schema/oxp-activity"
import { OxpLedgerDomain } from "@opencode-ai/core/oxp-activity/ledger-domain"
import { OxpLedgerGeneration } from "@opencode-ai/core/oxp-activity/ledger-generation"
import { OxpLedgerChangeSequence } from "@opencode-ai/core/oxp-activity/ledger-change-sequence"
import { OxpLedger } from "@opencode-ai/core/oxp-activity/ledger"
import { EventReplayBuffer, parseEventSequence } from "@opencode-ai/core/event-replay"
import type { EventV2 } from "@opencode-ai/core/event"
import type { OxpLedgerHttpAuthorized } from "./ledger-http-authorized"

const CAPACITY = 512
const BYTES = 64 * 1024
export const REPLAY_CAPACITY = CAPACITY
export const REPLAY_MAX_BYTES = BYTES

export type Kind =
  | "admitted" | "progress" | "settled"
  | "activity_created" | "activity_updated" | "activity_removed"
  | "invocation_started" | "invocation_settled" | "link_added"

export interface Notice {
  readonly activityID: Contract.ActivityID
  readonly eventID: EventV2.ID
  readonly kind: Kind
  /** Durable original aggregate sequence, if this is an EventV2 phase. */
  readonly durableSeq?: number
}

export type FeedFrame = {
  /** Unique volatile transport cursor; NOT a durable original EventV2 seq. */
  readonly cursor: string
  readonly notice: Notice
}

export type Replay =
  | {
      readonly kind: "snapshot_required"
      readonly cursor: string
      readonly reason: "fresh_connection" | "replay_gap"
      readonly proof: "private-original-headers-only"
    }
  | {
      readonly kind: "ok"
      readonly frames: readonly FeedFrame[]
      readonly cursor: string
      readonly proof: "private-original-headers-only"
    }

const DEFINITIONS = [
  [Contract.HistoryEvent.InvocationAdmitted, "admitted"],
  [Contract.HistoryEvent.InvocationProgress, "progress"],
  [Contract.HistoryEvent.InvocationSettled, "settled"],
  [Contract.Event.Created, "activity_created"],
  [Contract.Event.Updated, "activity_updated"],
  [Contract.Event.Removed, "activity_removed"],
  [Contract.Event.InvocationStarted, "invocation_started"],
  [Contract.Event.InvocationSettled, "invocation_settled"],
  [Contract.Event.LinkAdded, "link_added"],
] as const

/**
 * Acquired in the SAME scoped graph as P6.2's real original OXP producer.
 * Effect.scoped releases every EventV2 subscription; there is no process-
 * global EventV2 bridge registration or implicit native fallback.
 *
 * One feed per *physical* private original ledger owner, NOT one feed per
 * HTTP subscriber. Caller-specific permissions are checked at every replay.
 */
export const open = (domain: OxpLedgerDomain.Interface) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      OxpLedgerDomain.requireLiveOwner(domain)
      if (
        domain.status !== "source-candidate-not-installed" ||
        domain.database.filename !== OxpLedger.filename(domain.expected.canonicalMainFilename)
      ) throw new Error("Private original OXP event feed has no physical ledger owner")
      yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)

      const newBuffer = () => new EventReplayBuffer<Notice>(CAPACITY, {
        maxBytes: BYTES,
        // A fixed conservative bound prevents a single oversized ID (even
        // if imported from malformed history) from bypassing the byte cap.
        sizeOf: (item) => 80 + item.activityID.length + item.eventID.length,
      })
      let buffer = newBuffer()
      // P6.5: the durable change sequence increments INSIDE the same private
      // SQLite transaction that edits original EventV2 or any canonical OXP
      // projection. Count-neutral insert/delete or a PATCH with no EventV2
      // event can never masquerade as an unchanged original source.
      //
      // This is a conservative invalidation protocol, NOT yet a durable
      // per-change outbox. We cannot prove that every structural SQL change
      // has one corresponding typed in-process EventV2 listener wake, so ANY
      // structural revision drift requires authoritative snapshot hydration.
      let sourceRevision = yield* OxpLedgerChangeSequence.read(domain)
      let durableNotified = 0
      let closed = false
      // Every listener is independently scoped at acquisition time. A
      // failure while registering listener 4/9 must still release listeners
      // 1-3: registration is NOT an all-or-nothing Effect until this scope
      // owns each individual unsubscribe finalizer.
      // Typed listeners observe only the original private publisher; never
      // hold raw EventV2.data in a ring, output object or async callback.
      for (const [definition, kind] of DEFINITIONS) {
        yield* Effect.acquireRelease(domain.events.listenType(definition, (event) =>
          Effect.sync(() => {
            if (closed) return
            const activityID = event.data.activityID
            if (typeof activityID !== "string" || !activityID.startsWith("oxpa_") ||
                activityID.length > 128) return
            const durableSeq = event.durable?.seq
            // Unexpected or missing durable metadata must not fabricate a
            // replayable committed original phase.
            if (kind === "admitted" || kind === "progress" || kind === "settled") {
              if (event.durable?.aggregateID !== activityID ||
                  !Number.isSafeInteger(durableSeq) || durableSeq! < 0) return
            }
            const notice: Notice = {
              activityID,
              eventID: event.id,
              kind,
              ...((kind === "admitted" || kind === "progress" || kind === "settled")
                ? { durableSeq: durableSeq! } : {}),
            }
            buffer.append(notice)
            if (notice.durableSeq !== undefined) durableNotified++
          }),
        ), (unsubscribe) => unsubscribe)
      }

      const checkOwner = () => {
        if (closed) throw new Error("Private original OXP event feed is closed")
        OxpLedgerDomain.requireLiveOwner(domain)
      }
      const replay = (
        principal: OxpLedgerHttpAuthorized.PrincipalAuthorization,
        lastEventID?: string,
      ) => Effect.gen(function* () {
        checkOwner()
        // A global history grant is mandatory: a single activity's privilege
        // cannot authorize a global SSE channel containing other activities.
        // The host must construct this verifier from a REAL actor/session.
        yield* principal.preflight("eventStream")
        checkOwner()
        yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)
        const result = buffer.since(lastEventID === undefined
          ? undefined
          : parseEventSequence(lastEventID, buffer.epoch))
        // Authorization at egress is independent of the source's lease and
        // must never run inside an OXP private SQL writer transaction.
        const permit = principal.snapshotRevalidate("eventStream")
        if (permit !== undefined) throw new Error("Private OXP SSE authorization must be synchronous")
        yield* principal.revalidate("eventStream")
        checkOwner()
        yield* OxpLedgerGeneration.requireActive(domain.database.readDb, domain.expected)
        const revision = yield* OxpLedgerChangeSequence.read(domain)
        // A phase event is exactly one original EVENT INSERT. Missing typed
        // observer wakeups, EventV2 DELETE/UPDATE, and rollback interference
        // cannot be hidden by another opposite change with the same COUNT(*).
        // Original parent/invocation/PATCH/DELETE mutation counters cannot be
        // matched to typed notifications without a durable per-change log;
        // conservatively force snapshot on ANY structural change.
        const mismatch =
          revision.eventRevision !== sourceRevision.eventRevision + durableNotified ||
          revision.projectionRevision !== sourceRevision.projectionRevision
        // This final fast local grant also covers revocation during the
        // generation-fenced private change-sequence read itself.
        checkOwner()
        const finalPermission: unknown = principal.snapshotRevalidate("eventStream")
        if (finalPermission !== undefined) {
          throw new Error("Private OXP SSE egress authorization must be synchronous")
        }
        if (mismatch) {
          // Rotate epoch ONLY on observed source mismatch. Do not expose
          // already buffered events from an activity that was just erased.
          buffer = newBuffer()
          sourceRevision = revision
          durableNotified = 0
          return {
            kind: "snapshot_required" as const,
            reason: "replay_gap" as const,
            cursor: buffer.epoch + ":0",
            proof: "private-original-headers-only" as const,
          }
        }
        const cursor = buffer.epoch + ":" + result.latest
        if (lastEventID === undefined || result.kind === "gap") {
          // Fresh clients hydrate an authoritative private activity snapshot
          // AFTER retaining this cursor; events committed during hydration
          // are replayed on the next poll. Wrong epoch, future seq, evicted
          // ring and malformed cursor all become explicit snapshot repair.
          return {
            kind: "snapshot_required" as const,
            reason: lastEventID === undefined ? "fresh_connection" as const : "replay_gap" as const,
            cursor,
            proof: "private-original-headers-only" as const,
          }
        }
        return {
          kind: "ok" as const,
          frames: result.frames.map(({ sequence, event }) => ({
            cursor: buffer.epoch + ":" + sequence,
            notice: event,
          })),
          cursor,
          proof: "private-original-headers-only" as const,
        }
      })

      return {
        replay,
        get closed() { return closed },
        shutdown: () => { closed = true },
      }
    }),
    (source) => Effect.sync(source.shutdown),
  )
