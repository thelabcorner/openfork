import { Config } from "@/config/config"
import { GlobalBus, type GlobalEvent as GlobalBusEvent } from "@/bus/global"
import { registerLegacyTransport } from "@/event-v2-bridge"
import { EffectBridge } from "@/effect/bridge"
import { EventV2 } from "@opencode-ai/core/event"
import { isEventPayloadRef, rehydrateStagedEventPayloads } from "@opencode-ai/core/event-payload"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { PRODUCT_RELEASES_URL } from "@opencode-ai/core/brand"
import { EventReplayBuffer, estimateEventBytes, parseEventSequence } from "@opencode-ai/core/event-replay"
import {
  coalesceEventBatch,
  createEventCoalescer,
  eventDeltaKey,
  mergeEventDeltas,
} from "@opencode-ai/core/event-coalescer"
import { EventTrace } from "@opencode-ai/core/event-trace"
import {
  STREAM_PROGRESS_EVENT,
  STREAM_SESSION_STALE_EVENT,
  isSessionStreamContentEvent,
  sessionStreamContentSessionID,
} from "@opencode-ai/core/session-stream-content"
import {
  eventStreamAllowsSession,
  eventStreamInterestFromHeaders,
  markEventStreamSessionSuppressed,
  registerEventStreamInterest,
  unregisterEventStreamInterest,
  updateEventStreamInterest,
  eventStreamInterestGeneration,
  type EventStreamInterest,
} from "@opencode-ai/server/event-interest"
import { Installation } from "@/installation"
import { disposeAllInstancesAndEmitGlobalDisposed, emitGlobalDisposed } from "@/server/global-lifecycle"
import { InstanceStore } from "@/project/instance-store"
import { resetLocalData } from "@/storage/reset-local-data"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { Database, type DatabaseShape } from "@opencode-ai/core/database/database"
import { decodedValueByteLength, isV5Frame, parseV5Header } from "@opencode-ai/core/database/json-codec"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { OxpHistoryPayloadTable, OxpInvocationTable } from "@opencode-ai/core/oxp-activity/sql"
import { phaseEventID } from "@opencode-ai/core/oxp-activity/history-event-id"
import { EventPayloadMetaTable, EventValueTable } from "@opencode-ai/core/event/sql"
import { OxpActivity as OxpActivitySchema } from "@opencode-ai/schema/oxp-activity"
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm"
import { Effect, Exit, Schema } from "effect"
import * as Stream from "effect/Stream"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import * as Sse from "effect/unstable/encoding/Sse"
import { ModelPreferences } from "@/preference/model-preferences"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { NotFoundError } from "@/storage/storage"
import { SessionTelemetry } from "@opencode-ai/core/session/telemetry"
import { SessionExecutionOwner } from "@opencode-ai/core/session/execution-owner"
import { SessionStatus } from "@/session/status"
import { projectSessionStatus } from "./session-status-projection"
import { OxpActivity } from "@opencode-ai/core/oxp-activity/activity"
import { OxpActivityInspection } from "@opencode-ai/core/oxp-activity/inspection"
import { OxpToolTranscript } from "@/oxp/tool-transcript"
import { OxpAttribution } from "@opencode-ai/core/oxp-attribution/attribution"
import { OxpWorkload } from "@opencode-ai/core/oxp-attribution/workload"
import { Project } from "@/project/project"
import { bumpUsageCache } from "@/fork/usage-cache"
import { resetUsageSummaryCache } from "@/usage/usage"
import { serializeLegacyEvent } from "@/server/event-serialization"
import { isT3CodeCompatibilityProfile, localClientReportedVersion } from "@/compat/t3code"
import { RootHttpApi } from "../api"
import {
  GlobalArchivedSessionRootsInput,
  GlobalSessionRootsQuery,
  GlobalSessionMetadataInput,
  GlobalSessionStatusQuery,
  GlobalSessionTelemetryInput,
  GlobalOxpActivityListQuery,
  GlobalOxpActivityPatch,
  GlobalOxpAttributionQuery,
  GlobalOxpInvocationQuery,
  GlobalOxpResourceQuery,
  GlobalUpgradeInput,
  ModelPreferencesPatch,
} from "../groups/global"
import { SemanticCompactionFeature } from "../groups/sync"

/** Shared OXP transport projection. Does not select a SQL database or
 * grant HTTP authorization; private-ledger candidate consumers must use
 * this exact original projection instead of inventing a parallel schema. */
export function projectOxpActivity(row: OxpActivityInspection.ParentSummary) {
  return {
    id: row.id,
    ...(row.title ? { title: row.title } : {}),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    callCount: row.call_count,
    failureCount: row.failure_count,
    augmentationCalls: row.augmentation_calls,
    supervisionCalls: row.supervision_calls,
    delegationCalls: row.delegation_calls,
    observedEpochCount: row.observed_epoch_count,
    ...(row.last_tool ? { lastTool: row.last_tool } : {}),
    ...(row.last_root_alias ? { lastRootAlias: row.last_root_alias } : {}),
    ...(row.time_archived === null || row.time_archived === undefined ? {} : { archivedAt: row.time_archived }),
  }
}

export function projectOxpInvocation(
  row: OxpActivityInspection.Invocation,
  links: readonly OxpActivityInspection.InvocationLink[],
) {
  return {
    id: row.id,
    activityID: row.activity_id,
    hostRunID: row.host_run_id,
    ...(row.observed_epoch === null || row.observed_epoch === undefined ? {} : { observedEpoch: row.observed_epoch }),
    plane: row.plane,
    tool: row.tool,
    ...(row.action ? { action: row.action } : {}),
    ...(row.root_id ? { rootID: row.root_id } : {}),
    ...(row.root_alias ? { rootAlias: row.root_alias } : {}),
    status: row.status,
    ...(row.safe_summary?.continuityMarker === "handoff_advisory"
      ? { continuityMarker: "handoff_advisory" as const }
      : {}),
    ...(row.safe_summary ? { safeSummary: row.safe_summary } : {}),
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    mutationAttempted: row.mutation_attempted,
    mutationCommitted: row.mutation_committed,
    startedAt: row.time_started,
    ...(row.time_completed === null || row.time_completed === undefined ? {} : { completedAt: row.time_completed }),
    links: links.map((link) => ({
      kind: link.kind,
      ref: link.ref,
      relation: link.relation,
      ...(link.label ? { label: link.label } : {}),
    })),
  }
}

// `sequence` is optional because control frames (heartbeat, gap) are not
// replayable domain state: they must not mint or reuse a Last-Event-ID cursor.
// Only frames carrying a sequence get an `id:` on the wire.
type SequencedGlobalEvent = { sequence?: number; event: GlobalBusEvent }

const streamStaleGlobalEvent = (sessionID: string): SequencedGlobalEvent => ({
  event: {
    directory: "global",
    payload: { id: EventV2.ID.create(), type: STREAM_SESSION_STALE_EVENT, properties: { sessionID } },
  },
})

const streamProgressGlobalEvent = (sequence: number): SequencedGlobalEvent => ({
  sequence,
  event: {
    directory: "global",
    payload: { id: EventV2.ID.create(), type: STREAM_PROGRESS_EVENT, properties: { latest: sequence } },
  },
})

function suppressedGlobalSession(state: EventStreamInterest | undefined, event: GlobalBusEvent) {
  const type = event.payload?.type
  if (!state || typeof type !== "string" || !isSessionStreamContentEvent(type)) return
  const sessionID = sessionStreamContentSessionID({ type, properties: event.payload.properties })
  if (!sessionID || eventStreamAllowsSession(state, sessionID)) return
  return sessionID
}

// The desktop interest protocol is also a capability signal. Interest-aware
// renderers consume the ordinary compatibility event and explicitly discard the
// parallel durable `sync` envelope. Keep `sync` for legacy/control-plane/CLI
// subscribers that do not advertise interest support, but do not serialize and
// transmit it to a desktop that can never consume it.
function suppressGlobalSync(state: EventStreamInterest | undefined, event: GlobalBusEvent) {
  return state?.sessions !== undefined && event.payload?.type === "sync"
}

// Exported so tests can assert replay policy against the real ring constants.
export const RING_CAPACITY = 4096
export const RING_MAX_BYTES = 8 * 1024 * 1024
// A replay is only refused when it is genuinely too expensive to resend. The
// ring already bounds retention by count (RING_CAPACITY) and by bytes (8 MiB),
// so a second 128-frame ceiling made ~97% of the retained window unusable and
// forced a full hydration on any reconnect longer than a fraction of a second
// of streaming. Reuse the ring's own capacity and trust its byte budget — this
// matches the native route (packages/server/src/handlers/event.ts).
export const MAX_REPLAY_FRAMES = RING_CAPACITY
export const MAX_REPLAY_BYTES = RING_MAX_BYTES
// Conservative LIVE-event item headroom. Replay bypasses the subscriber queue.
export const SUBSCRIBER_HEADROOM = 256
const SUBSCRIBER_ENVELOPE_BYTES = 48
export const SUBSCRIBER_FRAME_MAX_BYTES = RING_MAX_BYTES + SUBSCRIBER_ENVELOPE_BYTES

/**
 * One connected range's replay state. A fresh generation starts a new epoch
 * and a new ring, so a cursor from a previous connected range cannot be
 * replayed against an unrelated window.
 */
type ReplayGeneration = {
  readonly replay: EventReplayBuffer<GlobalBusEvent>
  readonly sequences: WeakMap<object, number>
}

function newReplayGeneration(): ReplayGeneration {
  return {
    replay: new EventReplayBuffer<GlobalBusEvent>(RING_CAPACITY, {
      maxBytes: RING_MAX_BYTES,
      sizeOf: estimateEventBytes,
    }),
    sequences: new WeakMap<object, number>(),
  }
}

/**
 * Controls when the legacy ring captures, and how much of it is retained.
 *
 * Two independent consumers:
 *
 * 1. The bridge allocation gate. A registered `event.replay` listener is NOT
 *    evidence of a client, so it must not keep the legacy bridge allocating an
 *    envelope per publish.
 * 2. The capture itself. Capturing only while a subscriber is connected also
 *    removes the per-publish ring append from the zero-client path.
 *
 * Completeness argument: `connect()` runs BEFORE the caller reads
 * `replay.since(...)`, and `release()` runs only in scope release, so the
 * whole window a connected client's cursor covers is captured. The generation
 * is replaced only while `subscribers === 0`, i.e. when no client can hold a
 * cursor in it; overlapping connects therefore share one ring and one
 * monotonic sequence space, and a reconnect within a connected range resumes
 * normally instead of seeing a spurious gap.
 */
class GlobalReplayGate {
  private subscribers = 0
  private listeners = 0
  // Once a sync-capable subscriber participates in one replay generation, keep
  // generating sync until the whole generation retires. Otherwise an old client
  // could disconnect briefly while an interest-aware desktop keeps the epoch
  // alive, then reconnect with a cursor whose missing interval never contained
  // the sync envelopes it expects.
  private syncRequiredForGeneration = false
  private generation = newReplayGeneration()

  get active() {
    return this.subscribers > 0
  }

  get listenerCount() {
    return this.listeners
  }

  get syncRequired() {
    return this.syncRequiredForGeneration
  }

  /** Current generation. Only meaningful while a subscriber is connected. */
  get current() {
    return this.generation
  }

  /**
   * Begin a connected range. Returns the generation to read plus the release
   * function, which is idempotent and must run exactly once per connect.
   */
  connect(): { generation: ReplayGeneration; release: () => void } {
    if (this.subscribers === 0) {
      // No subscriber was connected, so no client can hold a cursor in the
      // outgoing generation. Start a fresh one (new ring, new epoch) BEFORE
      // the caller reads `replay.since(...)`. A client reconnecting into the
      // new range carries a cursor stamped with the previous epoch, which
      // `parseEventSequence(cursor, epoch)` rejects as -1, so it is reported
      // as a gap and the client hydrates from a snapshot rather than
      // silently replaying an unrelated window. Nothing is discarded from a
      // window a live client could still resume: while `subscribers > 0` the
      // generation is never replaced, so an overlapping reconnect shares the
      // same ring and the same monotonic sequence space.
      this.generation = newReplayGeneration()
      this.syncRequiredForGeneration = false
    }
    this.subscribers += 1
    const generation = this.generation
    let released = false
    return {
      generation,
      release: () => {
        if (released) return
        released = true
        this.subscribers = Math.max(0, this.subscribers - 1)
      },
    }
  }

  /**
   * Track the actual GlobalBus listener owned by a response body. This is
   * intentionally separate from `subscribers`: the response scope can be alive
   * before its stream listener is installed, and subtracting subscriber count
   * from GlobalBus.listenerCount would then hide unrelated direct consumers.
   */
  listenerConnected(needsSync: boolean) {
    this.listeners += 1
    if (needsSync) this.syncRequiredForGeneration = true
    let released = false
    return () => {
      if (released) return
      released = true
      this.listeners = Math.max(0, this.listeners - 1)
    }
  }
}

function eventData(data: object, sequence?: string): Sse.Event {
  const tracing = EventTrace.active()
  const started = tracing ? performance.now() : 0
  const frame = serializeLegacyEvent(data)
  if (tracing) {
    EventTrace.timing("global.serializeMs", performance.now() - started)
    EventTrace.sum("global.serializeBytes", frame.length)
  }
  return {
    _tag: "Event",
    event: "message",
    id: sequence === undefined ? undefined : String(sequence),
    data: frame,
  }
}

function eventResponse(gate: GlobalReplayGate) {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const initialInterest = eventStreamInterestFromHeaders(request.headers)
    // Opening a connected range must happen BEFORE the replay read below so
    // capture is live for the whole window this client's cursor covers.
    const { generation, release } = gate.connect()
    yield* Effect.addFinalizer(() => Effect.sync(release))
    const replay = generation.replay
    const sequences = generation.sequences
    yield* Effect.logInfo("global event connected", { subscriber: initialInterest?.subscriber })
    // Request-derived context must be read here, not inside the stream: the
    // body stream runs after this effect returns and no longer has access to
    // per-request services.
    const cursor = parseEventSequence(request.headers["last-event-id"], replay.epoch)

    // Every resource below is created inside `Stream.unwrap`, so its lifetime
    // is bound to the response body stream instead of the request scope. The
    // subscription must survive until the body completes, not merely until the
    // response value is handed back to the server. Registration still happens
    // before `server.connected` is observable, because the whole effect runs
    // before the returned stream emits its first frame.
    const output = Stream.unwrap(
      Effect.gen(function* () {
        const interest = registerEventStreamInterest(
          initialInterest?.subscriber,
          initialInterest?.sessions,
          initialInterest?.generation,
        )
        yield* Effect.addFinalizer(() => Effect.sync(() => unregisterEventStreamInterest(interest)))
        const subscriber = yield* EventV2.makeByteBoundedSubscriberQueue<SequencedGlobalEvent>({
          // Replay bypasses this queue and is pulled directly by the response
          // stream. This capacity is therefore a live-backlog bound only. Keep
          // the existing count conservatively large while byte accounting is
          // the primary memory guard.
          capacity: MAX_REPLAY_FRAMES + SUBSCRIBER_HEADROOM,
          maxBytes: RING_MAX_BYTES,
          maxSingleFrameBytes: SUBSCRIBER_FRAME_MAX_BYTES,
          // The replay ring measures the GlobalBus envelope itself before the
          // subscriber listener sees it. For normal live events this is an O(1)
          // WeakMap hit instead of recursively rescanning a jumbo payload through
          // the fresh `{ sequence, event }` wrapper once per subscriber.
          sizeOf: (item) => SUBSCRIBER_ENVELOPE_BYTES + estimateEventBytes(item.event),
          typeOf: (item) => (typeof item.event.payload?.type === "string" ? item.event.payload.type : "unknown"),
        })
        let pendingProgress: number | undefined
        let progressTimer: ReturnType<typeof setTimeout> | undefined
        let closed = false
        const flushProgress = () => {
          const sequence = pendingProgress
          if (sequence === undefined || closed) return
          pendingProgress = undefined
          const accepted = subscriber.offer(streamProgressGlobalEvent(sequence))
          EventTrace.count(accepted ? "global.interestProgressOffered" : "global.interestProgressFailed")
        }
        const scheduleProgress = () => {
          if (progressTimer !== undefined || closed) return
          progressTimer = setTimeout(() => {
            progressTimer = undefined
            flushProgress()
          }, 100)
        }
        const recordProgress = (sequence: number) => {
          pendingProgress = pendingProgress === undefined ? sequence : Math.max(pendingProgress, sequence)
          scheduleProgress()
        }
        const recordSuppressed = (sessionID: string, sequence: number) => {
          recordProgress(sequence)
          EventTrace.count("global.interestSuppressed")
          if (markEventStreamSessionSuppressed(interest, sessionID)) {
            const accepted = subscriber.offer(streamStaleGlobalEvent(sessionID))
            EventTrace.count(accepted ? "global.interestStaleOffered" : "global.interestStaleFailed")
          }
        }
        const recordSyncSuppressed = (sequence: number) => {
          recordProgress(sequence)
          EventTrace.count("global.interestSyncSuppressed")
        }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true
            if (progressTimer !== undefined) clearTimeout(progressTimer)
            progressTimer = undefined
          }),
        )
        const coalescer = createEventCoalescer<SequencedGlobalEvent>(
          (item) => {
            if (suppressGlobalSync(interest, item.event) && item.sequence !== undefined) {
              recordSyncSuppressed(item.sequence)
              return
            }
            const sessionID = suppressedGlobalSession(interest, item.event)
            if (sessionID && item.sequence !== undefined) {
              recordSuppressed(sessionID, item.sequence)
              return
            }
            flushProgress()
            const accepted = subscriber.offer(item)
            EventTrace.count(accepted ? "global.subscriberOffered" : "global.subscriberFailed")
          },
          {
            keyOf: (item) => eventDeltaKey(item.event.payload),
            orderBy: (item) => item.sequence ?? 0,
            merge: (previous, next) => {
              const payload = mergeEventDeltas(previous.event.payload, next.event.payload)
              return payload ? { sequence: next.sequence, event: { ...next.event, payload } } : undefined
            },
          },
        )
        const offerCoalescer = (item: SequencedGlobalEvent) => {
          if (suppressGlobalSync(interest, item.event) && item.sequence !== undefined) {
            coalescer.flush()
            recordSyncSuppressed(item.sequence)
            return
          }
          const sessionID = suppressedGlobalSession(interest, item.event)
          if (sessionID && item.sequence !== undefined) {
            coalescer.flush()
            recordSuppressed(sessionID, item.sequence)
            return
          }
          flushProgress()
          EventTrace.count("global.coalescerIn")
          coalescer.offer(item)
        }
        let replaying = true
        const pendingLive: SequencedGlobalEvent[] = []
        const listener = (event: GlobalBusEvent) => {
          const sequence = sequences.get(event)
          if (sequence === undefined) return
          const item = { sequence, event }
          if (replaying) pendingLive.push(item)
          else offerCoalescer(item)
        }
        // Register before server.connected is observable, not when concat starts
        // pulling its second stream. Scope cleanup also covers an unread response.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            // Header absence means an older/pass-through subscriber. It consumes
            // durable `sync` frames and therefore permanently marks this replay
            // generation sync-complete for reconnect safety.
            const releaseListener = gate.listenerConnected(initialInterest?.sessions === undefined)
            GlobalBus.on("event", listener)
            return releaseListener
          }),
          (releaseListener) =>
            Effect.sync(() => {
              GlobalBus.off("event", listener)
              releaseListener()
              coalescer.dispose()
            }),
        )
        const replayResult = replay.since(cursor)
        const replayLatest = replayResult.latest
        // `replayResult.bytes` is the sum of the sizes the ring already recorded
        // at append time, so this costs no traversal, no per-frame wrapper
        // allocation and no re-estimate. Shared with the native route rather
        // than open-coded here.
        EventTrace.event({
          phase: "sse.reconnect",
          route: "global",
          fresh: cursor === undefined,
          kind: replayResult.kind,
          frames: replayResult.kind === "gap" ? 0 : replayResult.frames.length,
          bytes: replayResult.kind === "gap" ? 0 : replayResult.bytes,
        })
        if (replayResult.kind === "gap") EventTrace.count("global.gap")
        let replayPrefix: SequencedGlobalEvent[]
        if (
          replayResult.kind === "gap" ||
          replayResult.frames.length > MAX_REPLAY_FRAMES ||
          replayResult.bytes > MAX_REPLAY_BYTES
        ) {
          // Deliberately sequence-free. `replayResult.latest` is the last
          // sequence already assigned to a real event, so using it here emitted a
          // duplicate, non-monotonic SSE id. A gap is a repair signal, not
          // replayable domain state, so it needs no cursor.
          replayPrefix = [
            {
              event: {
                directory: "global",
                payload: {
                  id: EventV2.ID.create(),
                  type: "server.stream.gap",
                  properties: {
                    requested: replayResult.kind === "gap" ? replayResult.requested : (cursor ?? 0),
                    oldest: replayResult.kind === "gap" ? replayResult.oldest : undefined,
                    latest: replayResult.latest,
                  },
                },
              },
            },
          ]
        } else {
          replayPrefix = []
          let segment: SequencedGlobalEvent[] = []
          let replayProgress: number | undefined
          const coalesceSegment = () => {
            if (segment.length === 0) return
            replayPrefix.push(
              ...coalesceEventBatch<SequencedGlobalEvent>(segment, {
                keyOf: (item) => eventDeltaKey(item.event.payload),
                orderBy: (item) => item.sequence ?? 0,
                merge: (previous, next) => {
                  const payload = mergeEventDeltas(previous.event.payload, next.event.payload)
                  return payload ? { sequence: next.sequence, event: { ...next.event, payload } } : undefined
                },
              }),
            )
            segment = []
          }
          const flushReplayProgress = () => {
            if (replayProgress === undefined) return
            replayPrefix.push(streamProgressGlobalEvent(replayProgress))
            replayProgress = undefined
          }
          for (const frame of replayResult.frames) {
            const item: SequencedGlobalEvent = { sequence: frame.sequence, event: frame.event }
            if (suppressGlobalSync(interest, item.event)) {
              coalesceSegment()
              EventTrace.count("global.interestReplaySyncSuppressed")
              replayProgress = item.sequence
              continue
            }
            const sessionID = suppressedGlobalSession(interest, item.event)
            if (!sessionID) {
              flushReplayProgress()
              segment.push(item)
              continue
            }
            coalesceSegment()
            EventTrace.count("global.interestReplaySuppressed")
            if (markEventStreamSessionSuppressed(interest, sessionID))
              replayPrefix.push(streamStaleGlobalEvent(sessionID))
            replayProgress = item.sequence
          }
          coalesceSegment()
          flushReplayProgress()
        }
        // Replay is historical state and is streamed directly below. Keeping it
        // out of the live subscriber queue removes the reconnect failure mode
        // where replay consumed most of the 8 MiB byte budget before the body
        // could drain and a legal large live frame tipped the queue over.
        for (const item of pendingLive) {
          if ((item.sequence ?? 0) > replayLatest) offerCoalescer(item)
        }
        replaying = false
        coalescer.flush()
        flushProgress()

        const events = subscriber.stream.pipe(
          Stream.map(({ event, sequence }) =>
            eventData(event, sequence === undefined ? undefined : `${replay.epoch}:${sequence}`),
          ),
        )
        // A real `server.heartbeat` frame, never an SSE comment: the SDK parser
        // treats `: heartbeat` as an unknown field, so it produces a frame with
        // `hasData: false` that the generated client does not yield — a comment
        // therefore never refreshes the app's stream liveness. Emitting no id
        // keeps heartbeats from advancing Last-Event-ID.
        const heartbeat = Stream.tick("10 seconds").pipe(
          Stream.drop(1),
          Stream.map(() =>
            eventData({ payload: { id: EventV2.ID.create(), type: "server.heartbeat", properties: {} } }),
          ),
        )

        const replayEvents = Stream.fromIterable(replayPrefix).pipe(
          Stream.map(({ event, sequence }) =>
            eventData(event, sequence === undefined ? undefined : `${replay.epoch}:${sequence}`),
          ),
        )
        const domain = replayEvents.pipe(Stream.concat(events))

        return Stream.make(
          eventData(
            { payload: { id: EventV2.ID.create(), type: "server.connected", properties: { epoch: replay.epoch } } },
            cursor === undefined ? `${replay.epoch}:${replayLatest}` : undefined,
          ),
        ).pipe(Stream.concat(domain.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }))))
      }),
    )

    return HttpServerResponse.stream(
      output.pipe(
        Stream.pipeThroughChannel(Sse.encode()),
        Stream.encodeText,
        Stream.ensuring(Effect.logInfo("global event disconnected", { subscriber: initialInterest?.subscriber })),
      ),
      {
        contentType: "text/event-stream",
        headers: {
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
        },
      },
    )
  })
}

const isCdbRefValue = (value: unknown): value is { readonly $cdbRef: string } => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return Object.keys(record).length === 1 && typeof record["$cdbRef"] === "string"
}

const asHistoryRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

const historyEventType = (definition: {
  readonly type: string
  readonly durable?: { readonly version: number }
}) => {
  if (!definition.durable) throw new Error(`OXP history event ${definition.type} is not durable`)
  return EventV2.versionedType(definition.type, definition.durable.version)
}

const OXP_HISTORY_LOOKUP_MAX = 4096
// Decoded-byte safety bound. Candidate keys are selected without decoding
// `data`; inline rows are decoded in bounded pages and staged payloads are only
// materialized after the cumulative estimate passes. Each staged chunk holds at
// most 256Ki UTF-16 code units, i.e. at most 768KiB as UTF-8, so the chunk-count
// sum is a true upper bound. The budget admits one exact 16MiB request plus
// 16MiB outcome pair (~98MiB by that bound) while rejecting three or more jumbo
// candidates and any oversized pointerless set.
const OXP_HISTORY_LOOKUP_MAX_BYTES = 128 * 1024 * 1024
const OXP_HISTORY_CHUNK_BYTES = 768 * 1024

const historyRefs = (value: unknown) => {
  const payloadCounts = new Map<string, number>()
  const valueIDs = new Set<string>()
  const stack = [value]
  let visited = 0
  while (stack.length > 0) {
    if (visited >= 20_000) return { payloadCounts, valueIDs, truncated: true as const }
    const item = stack.pop()
    if (item === null || typeof item !== "object") continue
    visited++
    if (isEventPayloadRef(item)) {
      const count = item.$eventPayload.count
      if (count > (payloadCounts.get(item.$eventPayload.id) ?? 0)) {
        payloadCounts.set(item.$eventPayload.id, count)
      }
      continue
    }
    if (isCdbRefValue(item)) {
      valueIDs.add(item.$cdbRef)
      continue
    }
    if (Array.isArray(item)) {
      for (const entry of item) stack.push(entry)
    } else {
      for (const entry of Object.values(item)) stack.push(entry)
    }
  }
  return { payloadCounts, valueIDs, truncated: false as const }
}

/**
 * The durable invocation is authoritative even if its optional legacy detail
 * row was never written or has been pruned. Do not return a false 404/null
 * before reading exact EventV2 history merely because the projection is absent.
 * The presence check is one indexed invocation-PK read, not instance bootstrap.
 */
/**
 * Capture cleanup cannot precede database deletion: a failed or rolled-back
 * database transaction must not destroy the legacy transcript source.
 *
 * The paginated snapshot is deliberately capped before the destructive SQL
 * action. It never silently treats the first 200 invocations as the full
 * activity. A later filesystem failure is reported separately from the
 * already-committed SQL deletion; this is NOT a durable recovery journal.
 */
const OXP_DELETE_PAGE_SIZE = 200
const OXP_DELETE_MAX_INVOCATIONS = 10_000

export const collectOxpHistoryDeletionBatches = Effect.fn("GlobalHttpApi.collectOxpHistoryDeletionBatches")(function* (
  inspection: Pick<OxpActivityInspection.Interface, "invocations">,
  activityID: Parameters<OxpActivityInspection.Interface["invocations"]>[0]["activityID"],
) {
  const batches: string[][] = []
  const seen = new Set<string>()
  let before: Parameters<OxpActivityInspection.Interface["invocations"]>[0]["before"]
  while (true) {
    const page = yield* inspection.invocations({
      activityID,
      limit: OXP_DELETE_PAGE_SIZE,
      ...(before ? { before } : {}),
    })
    if (seen.size + page.items.length > OXP_DELETE_MAX_INVOCATIONS) {
      throw new Error("OXP deletion exceeds the bounded transcript cleanup manifest")
    }
    const ids: string[] = []
    for (const item of page.items) {
      const id = String(item.id)
      if (seen.has(id)) throw new Error("OXP deletion pagination returned a duplicate invocation")
      seen.add(id)
      ids.push(id)
    }
    batches.push(ids)
    if (!page.more) return batches
    if (ids.length === 0 || !page.before ||
      (before && page.before.id === before.id && page.before.startedAt === before.startedAt)) {
      throw new Error("OXP deletion pagination did not advance")
    }
    before = page.before
  }
})

export const deleteOxpActivityAndTranscripts = Effect.fn("GlobalHttpApi.deleteOxpActivityAndTranscripts")(function* (input: {
  readonly activityID: Parameters<OxpActivityInspection.Interface["invocations"]>[0]["activityID"]
  readonly inspection: Pick<OxpActivityInspection.Interface, "invocations">
  readonly activity: Pick<OxpActivity.Interface, "deleteHistory">
  readonly deleteCaptured: (ids: readonly string[]) => Promise<void>
}) {
  const batches = yield* collectOxpHistoryDeletionBatches(input.inspection, input.activityID)
  const deleted = yield* input.activity.deleteHistory(input.activityID)
  if (!deleted) return { deleted: false } as const
  let cleanupFailed = false
  for (const ids of batches) {
    if (ids.length === 0) continue
    const cleanup = yield* Effect.exit(Effect.promise(() => input.deleteCaptured(ids)))
    if (Exit.isFailure(cleanup)) {
      cleanupFailed = true
      yield* Effect.logWarning("OXP transcript cleanup failed after the durable activity delete")
    }
  }
  return { deleted: true, captureCleanup: cleanupFailed ? "failed" : "complete" } as const
})

export const resolveOxpInvocationDetailRow = Effect.fn("GlobalHttpApi.resolveOxpInvocationDetailRow")(function* (
  readDb: Pick<DatabaseShape, "select">,
  invocationID: Parameters<OxpActivityInspection.Interface["invocationDetail"]>[0],
  legacy?: OxpActivityInspection.InvocationDetail,
) {
  if (legacy) return legacy
  const invocation = yield* readDb
    .select({ id: OxpInvocationTable.id })
    .from(OxpInvocationTable)
    .where(eq(OxpInvocationTable.id, invocationID))
    .get()
    .pipe(Effect.orDie)
  if (!invocation) return undefined
  return {
    invocation_id: invocation.id,
    request: null,
    outcome: null,
  } satisfies OxpActivityInspection.InvocationDetail
})

export const projectInvocationDetail = (input: {
  readonly row: OxpActivityInspection.InvocationDetail
  readonly history?: {
    readonly request?: unknown
    readonly outcome?: unknown
    readonly requestCapture?: { readonly truncated?: boolean; readonly redacted?: boolean }
  }
  readonly legacyRequest?: unknown
  readonly legacyOutcome?: unknown
}) => {
  const rawHistoryRequest = asHistoryRecord(input.history?.request)
  // Permanent history stores the submitted argument object, whereas older
  // transcript/detail viewers consume a capture envelope. Keep stored events
  // unchanged and adapt original grouped/brokered requests at the detail API.
  const capturedRequest = rawHistoryRequest && input.history?.requestCapture &&
    rawHistoryRequest.projection !== "captured-request/v1" && rawHistoryRequest.projection !== "safe-request/v1"
    ? { projection: "captured-request/v1", args: rawHistoryRequest, capture: input.history.requestCapture }
    :
    asHistoryRecord(input.history?.request) ?? asHistoryRecord(input.legacyRequest) ?? asHistoryRecord(input.row.request) ?? undefined
  const capturedOutcome =
    asHistoryRecord(input.history?.outcome) ?? asHistoryRecord(input.legacyOutcome) ?? asHistoryRecord(input.row.outcome) ?? undefined
  return {
    invocationID: input.row.invocation_id,
    ...(capturedRequest ? { request: capturedRequest as unknown as { readonly [x: string]: unknown } } : {}),
    ...(capturedOutcome ? { outcome: capturedOutcome as unknown as { readonly [x: string]: unknown } } : {}),
  }
}

/** Internal reusable original-history decoder. Keep the exact bounded,
 * pointer-aware EventV2 lookup shared by native and source-only P6 ledger
 * readers; a second decoder would silently diverge on jumbo/staged values.
 * This helper does not select a database or authorize a caller. */
export const readHistoryPayloadIn = Effect.fn("GlobalHttpApi.readHistoryPayloadIn")(function* (
  readDb: Pick<DatabaseShape, "select">,
  invocationID: Parameters<OxpActivityInspection.Interface["invocationDetail"]>[0],
) {
  const { OxpInvocationTable } = yield* Effect.promise(() => import("@opencode-ai/core/oxp-activity/sql"))
  const { EventTable } = yield* Effect.promise(() => import("@opencode-ai/core/event/sql"))
  // Locate the activity aggregate for this invocation via oxp_invocation.
  const invocations = yield* readDb
    .select({ activityID: OxpInvocationTable.activity_id })
    .from(OxpInvocationTable)
    .where(eq(OxpInvocationTable.id, invocationID))
    .get()
    .pipe(Effect.orDie)
  if (!invocations) return undefined
  const aggregateID = String((invocations as unknown as { activityID: unknown }).activityID)
  const admittedType = historyEventType(OxpActivitySchema.HistoryEvent.InvocationAdmitted)
  const settledType = historyEventType(OxpActivitySchema.HistoryEvent.InvocationSettled)

  // A producer that explicitly marks an outcome unavailable/corrupt is telling
  // the reader not to resolve or expose it; the route then uses the safe/legacy
  // projection. Exclude that field from ref traversal/budgeting so a dangling
  // ref in an explicitly unavailable outcome cannot fail an otherwise valid read.
  const refInspectionData = (type: string, data: Record<string, unknown>) => {
    if (type !== settledType) return data
    if (data.outcomePayloadState !== "unavailable" && data.outcomePayloadState !== "corrupt") return data
    const rest = { ...data }
    delete rest.outcome
    return rest
  }

  // Prefer the projector-owned sequence pointers. These are a bounded
  // (invocation primary key -> two indexed event seqs) lookup; they do not
  // hydrate unrelated activity events or duplicate the exact payload.
  const pointer = yield* readDb
    .select({
      activityID: OxpHistoryPayloadTable.activity_id,
      admittedSeq: OxpHistoryPayloadTable.admitted_seq,
      settledSeq: OxpHistoryPayloadTable.settled_seq,
    })
    .from(OxpHistoryPayloadTable)
    .where(eq(OxpHistoryPayloadTable.invocation_id, invocationID))
    .get()
    .pipe(Effect.orDie)
  // A verified pointer pair is authoritative: exactly those referenced durable
  // events are read, so duplicate historical rows cannot make the result
  // ambiguous. Only a pointerless fallback has to reject duplicates.
  if (pointer && String(pointer.activityID) !== aggregateID) {
    throw new Error("OXP history pointer belongs to a different activity")
  }

  const rows: Array<typeof EventTable.$inferSelect> = []
  const pointerTypes = new Map<number, string>()
  if (pointer?.admittedSeq !== null && pointer?.admittedSeq !== undefined) {
    pointerTypes.set(pointer.admittedSeq, admittedType)
  }
  if (pointer?.settledSeq !== null && pointer?.settledSeq !== undefined) {
    if (pointerTypes.has(pointer.settledSeq)) throw new Error("OXP history pointer reuses one event sequence")
    pointerTypes.set(pointer.settledSeq, settledType)
  }
  const pointerSeqs = [pointer?.admittedSeq, pointer?.settledSeq].filter(
    (seq): seq is number => seq !== null && seq !== undefined,
  )
  const missingTypes: string[] = []
  if (pointer?.admittedSeq === null || pointer?.admittedSeq === undefined) missingTypes.push(admittedType)
  if (pointer?.settledSeq === null || pointer?.settledSeq === undefined) missingTypes.push(settledType)
  // Budget the decoded bytes, not just the row count. Inline event data is
  // decoded by the driver during SELECT, so candidates are fetched through a
  // cheap (seq) covering-key query and then decoded in bounded pages. Staged
  // payloads use max(meta.chunk_count, ref.count) and external values use
  // max(raw_len, stored blob length) so partial metadata cannot undercharge.
  let estimatedBytes = 0
  const payloadCounts = new Map<string, number>()
  const chargedPayloadChunks = new Map<string, number>()
  const payloadMetaChunks = new Map<string, number>()
  const valueBytes = new Map<string, number>()
  const chargedValueIDs = new Set<string>()

  const accountRow = (row: typeof EventTable.$inferSelect) => {
    estimatedBytes += estimateEventBytes(row.data)
    const data = asHistoryRecord(row.data)
    const refs = historyRefs(data ? refInspectionData(row.type, data) : row.data)
    if (refs.truncated) throw new Error("OXP history payload exceeds the bounded reference traversal")
    for (const [id, count] of refs.payloadCounts) {
      const existing = payloadCounts.get(id)
      if (existing !== undefined && existing !== count) {
        throw new Error("OXP history payload has divergent reference counts")
      }
      payloadCounts.set(id, count)
    }
    for (const id of refs.valueIDs) {
      if (!valueBytes.has(id)) valueBytes.set(id, 0)
    }
  }

  const chargeNewRefs = Effect.gen(function* () {
    const newPayloadIDs = [...payloadCounts.keys()].filter((id) => !payloadMetaChunks.has(id))
    if (newPayloadIDs.length > 0) {
      const metas = yield* readDb
        .select({ id: EventPayloadMetaTable.payload_id, chunks: EventPayloadMetaTable.chunk_count })
        .from(EventPayloadMetaTable)
        .where(inArray(EventPayloadMetaTable.payload_id, newPayloadIDs))
        .all()
        .pipe(Effect.orDie)
      for (const meta of metas) payloadMetaChunks.set(meta.id, meta.chunks)
      for (const id of newPayloadIDs) if (!payloadMetaChunks.has(id)) payloadMetaChunks.set(id, 0)
    }
    // Re-evaluate every observed payload every page: a later row can reference
    // the same payload ID with a larger (corrupt/mixed) count. The delta is
    // charged instead of being ignored after the first-seen count.
    for (const [id, count] of payloadCounts) {
      const target = Math.max(count, payloadMetaChunks.get(id) ?? 0)
      const charged = chargedPayloadChunks.get(id) ?? 0
      if (target > charged) {
        estimatedBytes += (target - charged) * OXP_HISTORY_CHUNK_BYTES
        chargedPayloadChunks.set(id, target)
      }
    }
    const directValueIDs = [...valueBytes.keys()].filter((id) => !chargedValueIDs.has(id))
    const valueColumns = {
      id: EventValueTable.value_id,
      raw: EventValueTable.raw_len,
      stored: sql<number>`length(${EventValueTable.bytes})`,
      header: sql<Uint8Array>`substr(${EventValueTable.bytes}, 1, 1024)`,
    }
    const chargeValueRow = (value: {
      readonly id: string
      readonly raw: number
      readonly stored: number
      readonly header: Uint8Array
    }) => {
      // The canonical decoder reads only the frame header (or returns the
      // stored length for a raw JSON BLOB) and enforces the per-value 128MiB
      // pre-cap before any decompression. The history budget is cumulative, so
      // charge this canonical decoded length for every unique ref.
      const decoded = Math.max(value.stored, decodedValueByteLength(value.header))
      if (value.raw !== decoded) {
        throw new Error("OXP history $cdbRef metadata does not match the stored representation")
      }
      if (chargedValueIDs.has(value.id)) return
      valueBytes.set(value.id, decoded)
      estimatedBytes += decoded
      chargedValueIDs.add(value.id)
    }
    const chargeBase = (valueID: string, path: ReadonlySet<string>): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (path.has(valueID)) throw new Error("OXP history $cdbRef delta cycle")
        if (chargedValueIDs.has(valueID)) return
        const value = yield* readDb
          .select(valueColumns)
          .from(EventValueTable)
          .where(and(eq(EventValueTable.aggregate_id, aggregateID), eq(EventValueTable.value_id, valueID)))
          .get()
          .pipe(Effect.orDie)
        if (!value) {
          throw new Error("OXP history $cdbRef delta base value is missing")
        }
        chargeValueRow(value)
        if (!isV5Frame(value.header)) return
        const header = parseV5Header(value.header)
        if (path.size > 32) throw new Error("OXP history $cdbRef delta chain is too deep")
        yield* chargeBase(header.baseValueId, new Set([...path, valueID]))
      })
    if (directValueIDs.length > 0) {
      const values = yield* readDb
        .select(valueColumns)
        .from(EventValueTable)
        .where(and(eq(EventValueTable.aggregate_id, aggregateID), inArray(EventValueTable.value_id, directValueIDs)))
        .all()
        .pipe(Effect.orDie)
      const found = new Set<string>()
      for (const value of values) {
        found.add(value.id)
        chargeValueRow(value)
        // A v5 delta_ref decodes both the child and its base row. The base is
        // not present in the event JSON, so charge it recursively before any
        // resolveCdbRef allocation. Cycle/depth guards fail closed.
        if (isV5Frame(value.header)) {
          const header = parseV5Header(value.header)
          yield* chargeBase(header.baseValueId, new Set([value.id]))
        }
      }
      for (const id of directValueIDs) {
        if (!found.has(id)) throw new Error("OXP history $cdbRef value is missing")
      }
    }
  })

  const checkBudget = () => {
    if (estimatedBytes > OXP_HISTORY_LOOKUP_MAX_BYTES) {
      throw new Error("OXP history lookup exceeded the bounded byte budget")
    }
  }

  if (pointerSeqs.length > 0) {
    const bySeq = yield* readDb
      .select()
      .from(EventTable)
      .where(and(eq(EventTable.aggregate_id, aggregateID), inArray(EventTable.seq, pointerSeqs)))
      .all()
      .pipe(Effect.orDie)
    if (bySeq.length !== new Set(pointerSeqs).size) {
      throw new Error("OXP history pointer references a missing durable event")
    }
    rows.push(...bySeq)
    for (const row of bySeq) accountRow(row)
    yield* chargeNewRefs
    checkBudget()
  }

  // Partial pointers are authoritative for the phase they actually name.
  // A missing opposite phase can have a canonical event ID even if its
  // projector was not active. Resolve that indexed global ID first, without
  // hydrating unrelated events or relying on the historical candidate cap.
  // Do not use this shortcut for wholly pointerless legacy history: that path
  // still needs its ambiguity/duplicate checks and refuses oversized sets.
  const canonicalTypes = new Set<string>()
  if (pointerSeqs.length > 0) {
    for (const [phase, type] of [
      ["admitted", admittedType],
      ["settled", settledType],
    ] as const) {
      if (!missingTypes.includes(type)) continue
      const row = yield* readDb
        .select()
        .from(EventTable)
        .where(eq(EventTable.id, phaseEventID(String(invocationID), phase)))
        .get()
        .pipe(Effect.orDie)
      if (!row) continue
      if (row.aggregate_id !== aggregateID || row.type !== type ||
        pointerTypes.has(row.seq)) {
        throw new Error("OXP canonical history phase has a conflicting owner, type or sequence")
      }
      // The same identity/type tests used for projector pointers apply after
      // rehydration. Never trust a stable ID without verifying its payload.
      pointerTypes.set(row.seq, type)
      rows.push(row)
      canonicalTypes.add(type)
      accountRow(row)
    }
    yield* chargeNewRefs
    checkBudget()
  }

  const legacyMissingTypes = missingTypes.filter((type) => !canonicalTypes.has(type))
  if (legacyMissingTypes.length > 0) {
    // The covering (aggregate_id, type, seq) index keeps this key query on the
    // durable types only; no `data` column is selected or decoded here.
    const keys = yield* readDb
      .select({ seq: EventTable.seq })
      .from(EventTable)
      .where(and(eq(EventTable.aggregate_id, aggregateID), inArray(EventTable.type, legacyMissingTypes)))
      .limit(OXP_HISTORY_LOOKUP_MAX + 1)
      .all()
      .pipe(Effect.orDie)
    if (keys.length > OXP_HISTORY_LOOKUP_MAX && pointerSeqs.length === 0) {
      throw new Error("OXP history lookup exceeded the bounded candidate set")
    }
    // When a verified pointer exists, a huge unrelated legacy phase corpus
    // cannot erase the known request/outcome. The unindexed missing legacy
    // phase remains UNKNOWN and is omitted; only the pointer phase is returned.
    // Pointerless history still fails closed above its bounded candidate cap.
    const candidateSeqs = (keys.length > OXP_HISTORY_LOOKUP_MAX ? [] : keys)
      .map((key) => key.seq)
      .filter((seq) => !pointerSeqs.includes(seq))
      .sort((a, b) => a - b)
    // Decode at most one bounded page beyond the cumulative budget. A page of
    // 64 rows cannot exceed ~48MiB because inline event data is capped at 256Ki
    // UTF-16 code units by EventV2 staging.
    const pageSize = 64
    for (let index = 0; index < candidateSeqs.length; index += pageSize) {
      const pageSeqs = candidateSeqs.slice(index, index + pageSize)
      const page = yield* readDb
        .select()
        .from(EventTable)
        .where(and(eq(EventTable.aggregate_id, aggregateID), inArray(EventTable.seq, pageSeqs)))
        .all()
        .pipe(Effect.orDie)
      const bySeq = new Map(page.map((row) => [row.seq, row]))
      for (const seq of pageSeqs) {
        const row = bySeq.get(seq)
        if (!row) throw new Error("OXP history candidate disappeared during lookup")
        rows.push(row)
        accountRow(row)
      }
      yield* chargeNewRefs
      checkBudget()
    }
  }
  if (rows.length === 0) return undefined
  rows.sort((a, b) => a.seq - b.seq)

  // Materialize staged payloads under the already-charged chunk budget, then
  // charge any $cdbRef they contain before rehydrateEvents can resolve it. A
  // staged payload whose decoded data is itself a $cdbRef (or a matched event's
  // nested ref) must never bypass the cumulative budget.
  const staged = yield* rehydrateStagedEventPayloads(readDb, rows)
  for (const event of staged) {
    const data = asHistoryRecord(event.data)
    if (!data) continue
    if (isCdbRefValue(data)) {
      if (!valueBytes.has(data.$cdbRef)) valueBytes.set(data.$cdbRef, 0)
      // A whole-data cdb ref has no identity fields of its own; it is charged
      // here and resolved by rehydrateEvents before the effective-data pass.
      continue
    }
    if (data.activityID !== aggregateID || data.invocationID !== invocationID) continue
    const refs = historyRefs(refInspectionData(event.type, data))
    if (refs.truncated) throw new Error("OXP history payload exceeds the bounded reference traversal")
    for (const id of refs.valueIDs) {
      if (!valueBytes.has(id)) valueBytes.set(id, 0)
    }
  }
  yield* chargeNewRefs
  checkBudget()

  // rehydrateEvents resolves staged $eventPayload refs (already materialized
  // above) and top-level $cdbRef when dedup is enabled. A corrupt/missing
  // durable reference must remain a hard failure; only the genuinely absent
  // durable-event case may use legacy.
  const hydrated = yield* EventV2.rehydrateEvents(readDb, aggregateID, staged)
  // Resolve whole-data $cdbRef values before identity matching. Their canonical
  // decoded length was charged above, so resolution cannot exceed the budget.
  const resolveCdbValue = (input: { readonly $cdbRef: string }) =>
    EventV2.resolveCdbRef(readDb as never, aggregateID, input.$cdbRef)

  const effective: Array<{ seq: number; type: string; data: Record<string, unknown> }> = []
  for (const event of hydrated) {
    const pointerType = pointerTypes.get(event.seq)
    if (pointerType !== undefined && pointerType !== event.type) {
      throw new Error("OXP history pointer type mismatch")
    }
    let data = asHistoryRecord(event.data)
    if (!data) continue
    if (isCdbRefValue(data)) {
      data = asHistoryRecord(yield* resolveCdbValue(data))
      if (!data) throw new Error("OXP history $cdbRef did not resolve to an object")
    }
    effective.push({ seq: event.seq, type: event.type, data })
  }

  // Staged payloads are opaque to the pre-rehydration scan: their decoded
  // contents can carry nested $cdbRef values that resolveCdbRef would otherwise
  // materialize outside the budget. Account only for the requested invocation;
  // other invocations' nested values are never exposed or resolved.
  for (const entry of effective) {
    if (entry.data.activityID !== aggregateID || entry.data.invocationID !== invocationID) continue
    const refs = historyRefs(refInspectionData(entry.type, entry.data))
    if (refs.truncated) throw new Error("OXP history payload exceeds the bounded reference traversal")
    for (const id of refs.valueIDs) {
      if (!valueBytes.has(id)) valueBytes.set(id, 0)
    }
  }
  yield* chargeNewRefs
  checkBudget()

  let request: unknown
  let outcome: unknown
  let requestCapture: { truncated?: boolean; redacted?: boolean } | undefined
  let matched = false
  let admittedMatches = 0
  let settledMatches = 0
  for (const event of effective) {
    const data = event.data
    if (data.activityID !== aggregateID || data.invocationID !== invocationID) {
      if (pointerTypes.has(event.seq)) throw new Error("OXP history pointer identity mismatch")
      continue
    }
    matched = true
    if (event.type === admittedType) {
      admittedMatches++
      if (admittedMatches > 1) throw new Error("OXP history has ambiguous admitted events for one invocation")
      if (data.request !== undefined) {
        const req = data.request
        request = isCdbRefValue(req) ? yield* resolveCdbValue(req) : req
        if ((data.tool === "openfork_batch" || data.tool === "capability") && data.requestProvenance === "original") {
          requestCapture = {
            ...(typeof data.truncated === "boolean" ? { truncated: data.truncated } : {}),
            ...(typeof data.redacted === "boolean" ? { redacted: data.redacted } : {}),
          }
        }
      }
    }
    if (event.type === settledType) {
      settledMatches++
      if (settledMatches > 1) throw new Error("OXP history has ambiguous settled events for one invocation")
      if (data.outcome !== undefined) {
        if (data.outcomePayloadState === "unavailable" || data.outcomePayloadState === "corrupt") continue
        const out = data.outcome
        outcome = isCdbRefValue(out) ? yield* resolveCdbValue(out) : out
      }
    }
  }
  // Every chosen authoritative phase, whether from the projector pointer or
  // the indexed canonical ID, must have yielded exactly one valid identity.
  // An opaque, missing, or unrehydratable event is never a partial success.
  const verifiedSeqs = new Set(
    effective
      .filter((event) => event.data.activityID === aggregateID && event.data.invocationID === invocationID)
      .map((event) => event.seq),
  )
  for (const seq of pointerTypes.keys()) {
    if (!verifiedSeqs.has(seq)) throw new Error("OXP history authoritative phase identity is unavailable")
  }
  if (!matched) {
    if (pointerSeqs.length > 0) throw new Error("OXP history pointer did not match the requested invocation")
    return undefined
  }
  if (request === undefined && outcome === undefined) return undefined
  return { request, outcome, ...(requestCapture ? { requestCapture } : {}) }
})

export const readHistoryPayload = Effect.fn("GlobalHttpApi.readHistoryPayload")(function* (
  invocationID: Parameters<OxpActivityInspection.Interface["invocationDetail"]>[0],
) {
  const db = yield* Database.Service
  // One deferred read transaction gives budgeting, staged rehydration, identity
  // checks, and value resolution the same committed SQLite snapshot. Prefer the
  // leased scan reader for jumbo rehydration so the interactive readDb permit is
  // not held for a 16MiB+ page; injected fixtures without the optional API fall
  // back to readDb. The read does not hold a writer lock.
  const readTransaction = (connection: DatabaseShape) =>
    connection.transaction((tx) => readHistoryPayloadIn(tx, invocationID), { behavior: "deferred" })
  const run = db.withScanDb
    ? db.withScanDb((connection) => readTransaction(connection))
    : readTransaction(db.readDb)
  return yield* run.pipe(Effect.orDie)
})

export const globalHandlers = HttpApiBuilder.group(RootHttpApi, "global", (handlers) =>
  Effect.gen(function* () {
    const gate = new GlobalReplayGate()
    const oxpActivity = yield* OxpActivity.Service
    const oxpInspection = yield* OxpActivityInspection.Service
    const oxpAttribution = yield* OxpAttribution.Service
    // Resolve Tier-0 status dependencies when constructing the served graph.
    // Request-time lookup hid a missing owner until the first project opened.
    const execution = yield* SessionExecutionOwner.Service
    const statuses = yield* SessionStatus.Service
    // Capture is registered for the route's lifetime but only APPENDS while a
    // subscriber is connected. Registering unconditionally keeps the
    // documented invariant that replay capture must remain complete even if a
    // compatibility listener throws: the internal `event.replay` channel is
    // fanned out by `GlobalBus.emit` before `event`, and this listener
    // neither throws nor depends on any `event` listener having run.
    const capture = (event: GlobalBusEvent) => {
      if (!gate.active) return
      const generation = gate.current
      generation.sequences.set(event, generation.replay.append(event))
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => GlobalBus.on("event.replay", capture)),
      () => Effect.sync(() => GlobalBus.off("event.replay", capture)),
    )
    // Tell the bridge that a legacy consumer exists only while a /global/event
    // client is actually connected. Registration is not consumption, so the
    // capture listener above must not keep the bridge allocating.
    const unregisterTransport = registerLegacyTransport({
      isActive: () => gate.active,
      listenerCount: () => gate.listenerCount,
      needsSync: () => gate.syncRequired,
    })
    yield* Effect.addFinalizer(() => Effect.sync(unregisterTransport))

    const health = Effect.fn("GlobalHttpApi.health")(function* () {
      const version = localClientReportedVersion(InstallationVersion)
      if (isT3CodeCompatibilityProfile()) {
        return {
          healthy: true as const,
          version,
        }
      }
      const directory = FSUtil.resolve(process.cwd())
      return {
        healthy: true as const,
        version,
        path: {
          home: Global.Path.home,
          state: Global.Path.state,
          config: Global.Path.config,
          worktree: directory,
          directory,
        },
      }
    })

    const syncCapabilities = Effect.fn("SyncHttpApi.capabilities")(function* () {
      return { version: 1 as const, features: [SemanticCompactionFeature] }
    })

    const event = Effect.fn("GlobalHttpApi.event")(function* () {
      return yield* eventResponse(gate)
    })

    const eventInterest = Effect.fn("GlobalHttpApi.eventInterest")(function* (ctx: {
      payload: { readonly subscriber: string; readonly sessions: readonly string[]; readonly generation?: number }
    }) {
      const updated = updateEventStreamInterest(ctx.payload.subscriber, ctx.payload.sessions, ctx.payload.generation)
      const generation = eventStreamInterestGeneration(ctx.payload.subscriber)
      return { updated, ...(generation === undefined ? {} : { generation }) }
    })

    const sessionRoots = Effect.fn("GlobalHttpApi.sessionRoots")(function* (ctx: {
      query: typeof GlobalSessionRootsQuery.Type
    }) {
      const { readDb } = yield* Database.Service
      const rows = yield* readDb
        .select()
        .from(SessionTable)
        .where(
          and(
            ctx.query.projectID
              ? eq(SessionTable.project_id, ctx.query.projectID)
              : eq(SessionTable.directory, FSUtil.resolve(ctx.query.directory)),
            isNull(SessionTable.parent_id),
            isNull(SessionTable.time_archived),
            sql`json_extract(${SessionTable.metadata}, '$.workerDelegation.producer') IS NOT 'oxp' OR ${SessionTable.group_id} IS NULL`,
          ),
        )
        .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
        .limit(ctx.query.limit ?? 50)
        .all()
        .pipe(Effect.orDie)
      return rows.map(Session.fromRow)
    })

    const sessionMetadata = Effect.fn("GlobalHttpApi.sessionMetadata")(function* (ctx: {
      payload: typeof GlobalSessionMetadataInput.Type
    }) {
      const sessions = [...new Set(ctx.payload.sessions)]
      if (sessions.length === 0) return []
      const { readDb } = yield* Database.Service
      const rows = yield* readDb
        .select()
        .from(SessionTable)
        .where(inArray(SessionTable.id, sessions))
        .all()
        .pipe(Effect.orDie)
      const byID = new Map(rows.map((row) => [row.id, row]))
      // Preserve caller order while omitting IDs deleted between status
      // snapshot and metadata resolution.
      return sessions.flatMap((sessionID) => {
        const row = byID.get(sessionID)
        return row ? [Session.fromRow(row)] : []
      })
    })

    const archivedSessionRoots = Effect.fn("GlobalHttpApi.archivedSessionRoots")(function* (ctx: {
      payload: typeof GlobalArchivedSessionRootsInput.Type
    }) {
      const { readDb } = yield* Database.Service
      const directories = [...new Set(ctx.payload.directories.map((directory) => FSUtil.resolve(directory)))]
      const limit = ctx.payload.limit ?? 50
      const cursor = ctx.payload.before
      const cursorCondition = cursor
        ? or(
            lt(SessionTable.time_archived, cursor.archivedAt),
            and(eq(SessionTable.time_archived, cursor.archivedAt), lt(SessionTable.id, cursor.id)),
          )
        : undefined
      const rows = yield* readDb
        .select()
        .from(SessionTable)
        .where(
          and(
            inArray(SessionTable.directory, directories),
            isNull(SessionTable.parent_id),
            sql`${SessionTable.time_archived} IS NOT NULL`,
            // Archived navigation is explicitly expanded and keyset-paged.
            // Include grouped OXP roots here: unlike active Recent, this view
            // does not fold SessionGroups, so excluding them makes archived
            // delegated work impossible to discover or unarchive.
            cursorCondition,
          ),
        )
        .orderBy(desc(SessionTable.time_archived), desc(SessionTable.id))
        .limit(limit + 1)
        .all()
        .pipe(Effect.orDie)
      const more = rows.length > limit
      const page = more ? rows.slice(0, limit) : rows
      const last = page.at(-1)
      return {
        items: page.map(Session.fromRow),
        more,
        ...(more && last?.time_archived != null ? { before: { archivedAt: last.time_archived, id: last.id } } : {}),
      }
    })

    const sessionGet = Effect.fn("GlobalHttpApi.sessionGet")(function* (ctx: { params: { sessionID: SessionID } }) {
      const sessions = yield* Session.Service
      return yield* sessions
        .get(ctx.params.sessionID)
        .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(null)))
    })

    const sessionTelemetry = Effect.fn("GlobalHttpApi.sessionTelemetry")(function* (ctx: {
      payload: typeof GlobalSessionTelemetryInput.Type
    }) {
      const telemetry = yield* SessionTelemetry.Service
      const [snapshot, working] = yield* Effect.all([
        telemetry.snapshot(ctx.payload.sessions),
        execution.listWorkingForSessionIDs(ctx.payload.sessions.filter(Schema.is(SessionID))),
      ])
      // A same-process runner defect can leave a live telemetry overlay after
      // its exact local activation has disappeared. The owner projection is
      // authoritative for whether that phase is still live; keep settled
      // counters/context while removing stale turn/phase clocks.
      for (const [sessionID, state] of working) {
        const current = snapshot[sessionID]
        if (state.type !== "interrupted" || !current || current.phase === "idle") continue
        snapshot[sessionID] = {
          ...current,
          phase: "idle",
          phaseStartedAt: undefined,
          phaseElapsedMs: undefined,
          turnStartedAt: undefined,
          turnElapsedMs: undefined,
          isCompaction: undefined,
          step: undefined,
        }
      }
      return snapshot
    })

    const sessionStatus = Effect.fn("GlobalHttpApi.sessionStatus")(function* (ctx: {
      query: typeof GlobalSessionStatusQuery.Type
    }) {
      const directory = ctx.query.directory ?? ctx.query.workspace
      if (directory !== undefined) {
        const resolved = FSUtil.resolve(directory)
        const current = yield* statuses.list()
        const candidates = [...current.keys()]
        const sessionIDs = yield* execution.listSessionIDsByDirectory(resolved, candidates)
        const currentByDirectory = yield* statuses.listForSessionIDs(sessionIDs)
        const working = yield* execution.listWorkingByDirectory(resolved)
        return projectSessionStatus(Object.fromEntries(currentByDirectory), working)
      }
      const [current, working] = yield* Effect.all([statuses.list(), execution.listWorking()])
      return projectSessionStatus(Object.fromEntries(current), working)
    })

    const oxpActivities = Effect.fn("GlobalHttpApi.oxpActivities")(function* (ctx: {
      query: typeof GlobalOxpActivityListQuery.Type
    }) {
      const before =
        ctx.query.beforeLastSeenAt !== undefined && ctx.query.beforeID
          ? {
              lastSeenAt: ctx.query.beforeLastSeenAt,
              id: ctx.query.beforeID,
            }
          : undefined
      const rows = yield* oxpInspection.list({
        limit: ctx.query.limit,
        includeArchived: ctx.query.includeArchived === "true",
        ...(before ? { before } : {}),
      })
      return rows.map(projectOxpActivity)
    })

    const oxpActivityGet = Effect.fn("GlobalHttpApi.oxpActivityGet")(function* (ctx: {
      params: { activityID: Parameters<typeof oxpInspection.get>[0] }
    }) {
      const row = yield* oxpInspection.get(ctx.params.activityID)
      return row ? projectOxpActivity(row) : null
    })

    const oxpAttributionSnapshot = Effect.fn("GlobalHttpApi.oxpAttribution")(function* (ctx: {
      query: typeof GlobalOxpAttributionQuery.Type
    }) {
      if (ctx.query.includeWorkload && (
        ctx.query.since === undefined || ctx.query.until === undefined ||
        !Number.isSafeInteger(ctx.query.since) || !Number.isSafeInteger(ctx.query.until) ||
        ctx.query.since < 0 || ctx.query.until < ctx.query.since ||
        ctx.query.until - ctx.query.since > OxpWorkload.MAX_RANGE_MS
      )) return yield* new HttpApiError.BadRequest({})
      return yield* oxpAttribution.snapshot({ ...ctx.query, includeWorkload: ctx.query.includeWorkload === "true" })
    })

    const oxpInvocations = Effect.fn("GlobalHttpApi.oxpInvocations")(function* (ctx: {
      params: { activityID: Parameters<typeof oxpInspection.get>[0] }
      query: typeof GlobalOxpInvocationQuery.Type
    }) {
      const before =
        ctx.query.beforeStartedAt !== undefined && ctx.query.beforeID
          ? {
              startedAt: ctx.query.beforeStartedAt,
              id: ctx.query.beforeID,
            }
          : undefined
      const page = yield* oxpInspection.invocations({
        activityID: ctx.params.activityID,
        limit: ctx.query.limit,
        ...(before ? { before } : {}),
      })
      const links = new Map<string, OxpActivityInspection.InvocationLink[]>()
      for (const link of page.links) {
        const rows = links.get(link.invocation_id)
        if (rows) rows.push(link)
        else links.set(link.invocation_id, [link])
      }
      return {
        items: page.items.map((row) => projectOxpInvocation(row, links.get(row.id) ?? [])),
        more: page.more,
        ...(page.before ? { before: page.before } : {}),
      }
    })

    const oxpInvocationDetail = Effect.fn("GlobalHttpApi.oxpInvocationDetail")(function* (ctx: {
      params: { invocationID: Parameters<typeof oxpInspection.invocationDetail>[0] }
    }) {
      const legacyRow = yield* oxpInspection.invocationDetail(ctx.params.invocationID)
      const database = yield* Database.Service
      const row = yield* resolveOxpInvocationDetailRow(database.readDb, ctx.params.invocationID, legacyRow)
      if (!row) return null
      const global = yield* Global.Service
      // Prefer permanent ChunkDB-backed event history when durable rows exist;
      // fall back to legacy gzip then SQLite detail. $cdbRef resolution is
      // fail-closed: a corrupt/dangling ref throws (never substitute gzip).
      const historyPayload = yield* readHistoryPayload(ctx.params.invocationID)
      const dir = OxpToolTranscript.captureDirectory(global.state)
      const [legacyRequest, legacyOutcome] = yield* Effect.promise(() => Promise.all([
        OxpToolTranscript.readTranscript(dir, row.invocation_id, "request"),
        OxpToolTranscript.readTranscript(dir, row.invocation_id, "outcome"),
      ]))
      return projectInvocationDetail({ row, history: historyPayload, legacyRequest, legacyOutcome })
    })

    const oxpCaptureGet = Effect.fn("GlobalHttpApi.oxpCaptureGet")(function* () {
      const global = yield* Global.Service
      return yield* Effect.promise(() => OxpToolTranscript.captureState(OxpToolTranscript.captureDirectory(global.state)))
    })

    const oxpCaptureSet = Effect.fn("GlobalHttpApi.oxpCaptureSet")(function* () {
      const global = yield* Global.Service
      const dir = OxpToolTranscript.captureDirectory(global.state)
      // Compatibility-only PATCH { enabled: true }; schema rejects false.
      // The recorder is already always on, independent of page/UI state.
      return yield* Effect.promise(() => OxpToolTranscript.captureState(dir))
    })

    const oxpResource = Effect.fn("GlobalHttpApi.oxpResource")(function* (ctx: {
      query: typeof GlobalOxpResourceQuery.Type
    }) {
      return yield* oxpInspection.resource({
        kind: ctx.query.kind,
        ref: ctx.query.ref,
        limit: ctx.query.limit,
      })
    })

    const oxpActivityUpdate = Effect.fn("GlobalHttpApi.oxpActivityUpdate")(function* (ctx: {
      params: { activityID: Parameters<typeof oxpInspection.get>[0] }
      payload: typeof GlobalOxpActivityPatch.Type
    }) {
      let changed = false
      if (ctx.payload.regenerateTitle === true) {
        changed = (yield* oxpActivity.regenerateTitle(ctx.params.activityID)) || changed
      }
      if (ctx.payload.title !== undefined || ctx.payload.clearTitle === true) {
        const title =
          ctx.payload.clearTitle === true || !ctx.payload.title?.trim() ? undefined : ctx.payload.title.trim()
        changed = (yield* oxpActivity.rename(ctx.params.activityID, title)) || changed
      }
      if (ctx.payload.archived !== undefined) {
        changed = (yield* oxpActivity.archive(ctx.params.activityID, ctx.payload.archived)) || changed
      }
      return changed
    })

    const oxpActivityDelete = Effect.fn("GlobalHttpApi.oxpActivityDelete")(function* (ctx: {
      params: { activityID: Parameters<typeof oxpInspection.get>[0] }
    }) {
      const global = yield* Global.Service
      const dir = OxpToolTranscript.captureDirectory(global.state)
      return yield* deleteOxpActivityAndTranscripts({
        activityID: ctx.params.activityID,
        inspection: oxpInspection,
        activity: oxpActivity,
        deleteCaptured: (ids) => OxpToolTranscript.deleteForActivity(dir, ids),
      })
    })

    const projectList = Effect.fn("GlobalHttpApi.projects")(function* () {
      const projects = yield* Project.Service
      return yield* projects.list()
    })

    const configGet = Effect.fn("GlobalHttpApi.configGet")(function* () {
      const config = yield* Config.Service
      return yield* config.getGlobal()
    })

    const configUpdate = Effect.fn("GlobalHttpApi.configUpdate")(function* (ctx) {
      const config = yield* Config.Service
      const bridge = yield* EffectBridge.make()
      const result = yield* config.updateGlobal(ctx.payload)
      if (result.changed) bridge.fork(disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }))
      return result.info
    })

    const configAgentSet = Effect.fn("GlobalHttpApi.configAgentSet")(function* (ctx) {
      const config = yield* Config.Service
      const bridge = yield* EffectBridge.make()
      const result = yield* config.updateGlobalAgent({ id: ctx.params.agentID, value: ctx.payload })
      if (result.changed) bridge.fork(disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }))
      return result.info
    })

    const configAgentDelete = Effect.fn("GlobalHttpApi.configAgentDelete")(function* (ctx) {
      const config = yield* Config.Service
      const bridge = yield* EffectBridge.make()
      const result = yield* config.updateGlobalAgent({ id: ctx.params.agentID, value: null })
      if (result.changed) bridge.fork(disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true }))
      return result.info
    })

    // Model selector preferences are plain shared UI state, not config: they
    // must never dispose instances the way `configUpdate` does, because the
    // desktop writes one on every rail drag.
    const preferencesGet = Effect.fn("GlobalHttpApi.preferencesGet")(function* () {
      return yield* Effect.promise(() => ModelPreferences.get())
    })

    const preferencesUpdate = Effect.fn("GlobalHttpApi.preferencesUpdate")(function* (ctx: {
      payload: typeof ModelPreferencesPatch.Type
    }) {
      return yield* Effect.promise(() => ModelPreferences.update(ctx.payload))
    })

    const dispose = Effect.fn("GlobalHttpApi.dispose")(function* () {
      yield* disposeAllInstancesAndEmitGlobalDisposed()
      return true
    })

    const resetData = Effect.fn("GlobalHttpApi.resetLocalData")(function* () {
      const instances = yield* InstanceStore.Service
      return yield* Effect.gen(function* () {
        yield* instances.disposeAll()
        const result = yield* resetLocalData()
        resetUsageSummaryCache()
        bumpUsageCache()
        return result
      }).pipe(Effect.ensuring(emitGlobalDisposed), Effect.uninterruptible)
    })

    const upgrade = Effect.fn("GlobalHttpApi.upgrade")(function* (ctx: { payload: typeof GlobalUpgradeInput.Type }) {
      const installation = yield* Installation.Service
      const method = yield* installation.method()
      if (method === "unknown") {
        return HttpServerResponse.jsonUnsafe(
          {
            success: false as const,
            error: `This OpenFork executable is externally managed. Install the matching OpenFork release from ${PRODUCT_RELEASES_URL}.`,
          },
          { status: 400 },
        )
      }
      const target = ctx.payload.target
      const result = yield* installation.upgrade(method, target).pipe(
        Effect.as({ success: true as const, version: target }),
        Effect.catch((err) =>
          Effect.succeed({
            success: false as const,
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
      )
      if (!result.success) return HttpServerResponse.jsonUnsafe(result, { status: 500 })
      GlobalBus.emit("event", {
        directory: "global",
        payload: {
          type: Installation.Event.Updated.type,
          properties: { version: target },
        },
      })
      return HttpServerResponse.jsonUnsafe(result)
    })

    return handlers
      .handle("syncCapabilities", syncCapabilities)
      .handle("health", health)
      .handleRaw("event", event)
      .handle("eventInterest", eventInterest)
      .handle("sessionRoots", sessionRoots)
      .handle("sessionMetadata", sessionMetadata)
      .handle("archivedSessionRoots", archivedSessionRoots)
      .handle("sessionGet", sessionGet)
      .handle("sessionTelemetry", sessionTelemetry)
      .handle("sessionStatus", sessionStatus)
      .handle("oxpActivities", oxpActivities)
      .handle("oxpActivityGet", oxpActivityGet)
      .handle("oxpInvocations", oxpInvocations)
      .handle("oxpAttribution", oxpAttributionSnapshot)
      .handle("oxpInvocationDetail", oxpInvocationDetail)
      .handle("oxpCaptureGet", oxpCaptureGet)
      .handle("oxpCaptureSet", oxpCaptureSet)
      .handle("oxpResource", oxpResource)
      .handle("oxpActivityUpdate", oxpActivityUpdate)
      .handle("oxpActivityDelete", oxpActivityDelete)
      .handle("projects", projectList)
      .handle("configGet", configGet)
      .handle("configUpdate", configUpdate)
      .handle("configAgentSet", configAgentSet)
      .handle("configAgentDelete", configAgentDelete)
      .handle("preferencesGet", preferencesGet)
      .handle("preferencesUpdate", preferencesUpdate)
      .handle("dispose", dispose)
      .handle("resetLocalData", resetData)
      .handle("upgrade", upgrade)
  }),
)
