export * as OxpActivity from "./activity"

import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm"
import { Cause, Context, Deferred, Effect, Layer, Schema, Scope, Semaphore } from "effect"
import { OxpActivity as OxpActivityContract } from "@opencode-ai/schema/oxp-activity"
import { Database } from "../database/database"
import { retrySqliteBusyCause } from "../database/sqlite-busy"
import { makeGlobalNode } from "../effect/app-node"
import { EventV2 } from "../event"
import { phaseEventID } from "./history-event-id"
import { EventTable } from "../event/sql"
import { OxpAttributionRevision } from "../oxp-attribution/revision"
import { runHistoricalContextBackfillLoop } from "../oxp-attribution/backfill"
import { OxpActivitySchema } from "./schema"
import { generateOxpActivityTitle } from "./title"
import { runInvocationDetailRetentionLoop } from "./retention"
import {
  OxpCorrelationRefTable,
  OxpInvocationDetailTable,
  OxpInvocationLinkTable,
  OxpInvocationTable,
  OxpHistoryPayloadTable,
  OxpParentActivityTable,
} from "./sql"

const MAX_SAFE_SUMMARY_BYTES = 8 * 1024
const MAX_INVOCATION_DETAIL_BYTES = 4 * 1024
const MAX_TOOL_BYTES = 256
const MAX_ACTION_BYTES = 256
const MAX_ROOT_ALIAS_BYTES = 64
const MAX_LINK_REF_BYTES = 512
const MAX_LINK_LABEL_BYTES = 512
const MAX_RELATION_BYTES = 128
const MAX_KNOWN_EPOCH_SEGMENTS = 4096
const MAX_PENDING_BEGIN_NOTIFICATIONS = 64
function bounded(value: string | undefined, max: number, label: string) {
  if (value === undefined) return
  if (!value || Buffer.byteLength(value, "utf8") > max) throw new Error(`Invalid OXP activity ${label}`)
  return value
}

function safeSummary(value: OxpActivitySchema.SafeSummary | undefined): OxpActivitySchema.SafeSummary | undefined {
  if (value === undefined) return
  const encoded = JSON.stringify(value)
  if (Buffer.byteLength(encoded, "utf8") > MAX_SAFE_SUMMARY_BYTES)
    throw new Error("OXP activity safe summary exceeds 8 KiB")
  return value
}

function invocationDetail(
  value: OxpActivitySchema.InvocationDetail | undefined,
  label: string,
): OxpActivitySchema.InvocationDetail | undefined {
  if (value === undefined) return
  const encoded = JSON.stringify(value)
  if (Buffer.byteLength(encoded, "utf8") > MAX_INVOCATION_DETAIL_BYTES)
    throw new Error(`OXP activity ${label} exceeds 4 KiB`)
  return value
}

function failed(status: OxpActivitySchema.Status) {
  return status !== "success" && status !== "committed"
}

export interface ContextMeasurement {
  readonly chars: number
  readonly source: OxpActivitySchema.ContextExactSource
  readonly schema: OxpActivitySchema.ContextSchema
}

function contextMeasurement(value: ContextMeasurement | undefined, label: string) {
  if (value === undefined) return
  if (!Number.isSafeInteger(value.chars) || value.chars < 0)
    throw new Error(`Invalid OXP activity ${label} character count`)
  return value
}

export interface BeginInput {
  readonly correlation: {
    readonly scheme: string
    readonly digest: string
    readonly scope: OxpActivitySchema.CorrelationScope
  }
  readonly hostRunID: string
  readonly observedEpoch?: number
  readonly plane: OxpActivitySchema.Plane
  readonly tool: string
  readonly action?: string
  readonly rootID?: string
  readonly rootAlias?: string
  readonly summary?: OxpActivitySchema.SafeSummary
  readonly detail?: OxpActivitySchema.InvocationDetail
  readonly contextRequest?: ContextMeasurement
  readonly startedAt?: number
  /** Initial structural links persisted in the SAME writer transaction as admission. */
  readonly initialLinks?: readonly Omit<LinkInput, "invocationID">[]
}

export interface BeginUnattributedInput {
  readonly hostRunID: string
  readonly observedEpoch?: number
  readonly plane: OxpActivitySchema.Plane
  readonly tool: string
  readonly action?: string
  readonly rootID?: string
  readonly rootAlias?: string
  readonly summary?: OxpActivitySchema.SafeSummary
  readonly detail?: OxpActivitySchema.InvocationDetail
  readonly contextRequest?: ContextMeasurement
  readonly startedAt?: number
  readonly initialLinks?: readonly Omit<LinkInput, "invocationID">[]
}

/** Stable caller-owned identity and timestamp retained before admission. */
export type ReservedBeginInput = BeginInput & {
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly startedAt: number
}
export type ReservedBeginUnattributedInput = BeginUnattributedInput & {
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly startedAt: number
}
export class ReservedInvocationExists extends Error {
  readonly _tag = "OXP_RESERVED_INVOCATION_EXISTS"
  constructor() {
    super("OXP reserved invocation already exists; reconcile rather than redispatch")
    this.name = "ReservedInvocationExists"
  }
}

export interface BeginResult {
  readonly activityID: OxpActivitySchema.ActivityID
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly activityCreated: boolean
}

/** Shared writer provided only while the original admission transaction is
 * open. The ledger dispatch row can be written atomically with EventV2. */
export type AtomicHistoryPublisher = (
  handle: BeginResult,
  writer: Pick<Database.DatabaseShape, "get" | "run">,
) => Effect.Effect<{ readonly deliverAfterCommit: Effect.Effect<void> }, unknown>

/** Ledger-only opt-in: the invocation's terminal status, original durable
 * EventV2 settled phase and its pointer must share ONE writer COMMIT.
 * Delivery is exclusively after the outer transaction's acknowledged COMMIT. */
export type AtomicSettlementPublisher = (
  handle: {
    readonly activityID: OxpActivitySchema.ActivityID
    readonly invocationID: OxpActivitySchema.InvocationID
    readonly completedAt: number
  },
  writer: Pick<Database.DatabaseShape, "get" | "run">,
) => Effect.Effect<{
  readonly deliverAfterCommit: Effect.Effect<void>
  /** EventV2's original publication, checked against terminal SQLite facts. */
  readonly event?: { readonly id: string; readonly type: string; readonly data: unknown }
}, unknown>

export interface SettleInput {
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly status: Exclude<OxpActivitySchema.Status, "running">
  readonly errorCode?: string
  readonly mutationAttempted?: boolean
  readonly mutationCommitted?: boolean
  readonly summary?: OxpActivitySchema.SafeSummary
  readonly detail?: OxpActivitySchema.InvocationDetail
  readonly contextResult?: ContextMeasurement
  readonly completedAt?: number
}

export interface LinkInput {
  readonly invocationID: OxpActivitySchema.InvocationID
  readonly kind: OxpActivitySchema.LinkKind
  readonly ref: string
  readonly relation: string
  readonly label?: string
}

export interface RegisterSessionInput {
  readonly correlation: {
    readonly scheme: string
    readonly digest: string
    readonly scope: OxpActivitySchema.CorrelationScope
  }
  readonly title?: string
}

export interface RegisterSessionResult {
  readonly activityID: OxpActivitySchema.ActivityID
  readonly created: boolean
  readonly title: string | undefined
}

/** Mirrors the original GlobalHttpApi OXP activity PATCH fields. */
export interface ActivityPatch {
  readonly title?: string
  readonly clearTitle?: boolean
  readonly regenerateTitle?: boolean
  readonly archived?: boolean
}

export interface Interface {
  readonly begin: (input: BeginInput) => Effect.Effect<BeginResult>
  /**
   * Opt-in atomic OXP admission. Canonical identity, links, counters, and
   * durable history event commit or roll back in ONE writer transaction.
   * The trusted Core publisher returns deferred delivery; this owner calls
   * it only after the outermost SQLite COMMIT is acknowledged.
   */
  readonly beginWithHistory: (
    input: BeginInput,
    publish: AtomicHistoryPublisher,
  ) => Effect.Effect<BeginResult>
  /** The future ledger host MUST reserve the ID and timestamp before
   * beginning the transaction. If the COMMIT ACK is lost, reconcile the
   * immutable identity/event/pointer instead of repeating this call. */
  readonly beginReservedWithHistory: (
    input: ReservedBeginInput,
    publish: AtomicHistoryPublisher,
  ) => Effect.Effect<BeginResult>
  readonly beginUnattributed: (input: BeginUnattributedInput) => Effect.Effect<BeginResult>
  /** Same original durable atomic admission without an attributed parent. */
  readonly beginUnattributedWithHistory: (
    input: BeginUnattributedInput,
    publish: AtomicHistoryPublisher,
  ) => Effect.Effect<BeginResult>
  readonly beginReservedUnattributedWithHistory: (
    input: ReservedBeginUnattributedInput,
    publish: AtomicHistoryPublisher,
  ) => Effect.Effect<BeginResult>
  /** Feature-detectable optimization for callers that require atomic link admission. */
  readonly beginWithLinks: (input: BeginInput & { readonly initialLinks: readonly Omit<LinkInput, "invocationID">[] }) => Effect.Effect<BeginResult>
  /** Only the real atomic Core implementation advertises this capability. */
  readonly atomicInitialLinks?: true
  readonly settle: (input: SettleInput) => Effect.Effect<boolean>
  /** Feature-detectable ledger-only atomic terminal update + original history.
   * A missing publisher, distinct connection, or uncertain COMMIT fails closed.
   * Native Session hosts MUST retain the legacy method until coordinated P6. */
  readonly settleWithHistory?: (
    input: SettleInput & { readonly completedAt: number },
    publish: AtomicSettlementPublisher,
  ) => Effect.Effect<boolean>
  readonly link: (input: LinkInput) => Effect.Effect<void>
  /** Atomically insert one invocation's bounded causal links with one SQLite writer acquisition. */
  readonly linkMany: (inputs: readonly LinkInput[]) => Effect.Effect<void>
  /** P8.6: post-dispatch causal links are committed under the same pinned
   * private-ledger generation as their original invocation, never against a
   * stale/fabricated native EventV2 owner. Native linkMany is unchanged. */
  readonly linkManyGuarded?: (
    inputs: readonly LinkInput[],
    guard: (writer: Pick<Database.DatabaseShape, "get">) => Effect.Effect<void, unknown>,
  ) => Effect.Effect<void>
  /** Distinct host generations that still own running historical spans. */
  readonly runningHostRuns: () => Effect.Effect<readonly string[]>
  /** Settle only still-running spans owned by one proven-dead/gracefully-stopping host generation. */
  readonly interruptHostRun: (hostRunID: string, completedAt?: number) => Effect.Effect<number>
  readonly rename: (id: OxpActivitySchema.ActivityID, title: string | undefined) => Effect.Effect<boolean>
  /** Generate and persist a title from bounded OXP tool-call evidence. */
  readonly regenerateTitle: (id: OxpActivitySchema.ActivityID) => Effect.Effect<boolean>
  readonly archive: (id: OxpActivitySchema.ActivityID, archived: boolean) => Effect.Effect<boolean>
  /**
   * SOURCE-ONLY P6: apply the WHOLE original HTTP PATCH in one transaction,
   * including generated title -> manual title -> archived order. The pinned
   * migration generation is checked by the real SQLite mutation writer, not a
   * prior preflight reader. Does not authorize callers or activate routing.
   */
  readonly patchGuarded?: (
    id: OxpActivitySchema.ActivityID,
    patch: ActivityPatch,
    guard: (writer: Pick<Database.DatabaseShape, "get">) => Effect.Effect<void, unknown>,
  ) => Effect.Effect<boolean>
  readonly deleteHistory: (id: OxpActivitySchema.ActivityID) => Effect.Effect<boolean>
  /**
   * SOURCE-ONLY P6: original OXP history deletion with a private-ledger
   * generation/owner guard ON the EventV2-owned BEGIN IMMEDIATE writer.
   * A prior read-only generation check cannot fence a later destructive COMMIT.
   * The guard runs before either the parent delete or orphan reclamation.
   * It does not authorize HTTP callers, select a database, or run migration.
   */
  readonly deleteHistoryGuarded?: (
    id: OxpActivitySchema.ActivityID,
    guard: (writer: Pick<Database.DatabaseShape, "get">) => Effect.Effect<void, unknown>,
  ) => Effect.Effect<boolean>
  /**
   * Find-or-create the parent activity row keyed by one pseudonymized
   * correlation, and (re)stamp its display title. Idempotent: a repeated
   * registration only advances recency and, when the title changed, emits one
   * Updated event. Cheap: one indexed read plus at most two writes.
   */
  readonly registerSession: (input: RegisterSessionInput) => Effect.Effect<RegisterSessionResult>
  /** P8.6: handshake attribution is written through the SAME active private
   * generation-fenced writer as its parent/correlation rows. */
  readonly registerSessionGuarded?: (
    input: RegisterSessionInput,
    guard: (writer: Pick<Database.DatabaseShape, "get">) => Effect.Effect<void, unknown>,
  ) => Effect.Effect<RegisterSessionResult>
  /** Indexed, read-only title lookup; never creates a session or changes recency. */
  readonly sessionTitle: (correlation: RegisterSessionInput["correlation"]) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/core/OxpActivity") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    // Optional telemetry never holds the foreground Session writer permit.
    // Mandatory begin uses a separate lazy connection/admission gate.
    const db = database.activityDb ? yield* database.activityDb() : database.db
    const { filename } = database
    const events = yield* EventV2.Service
    // Each native SqlClient transaction acquires its connection permit inside
    // an uninterruptible region. Queue on an interruptible gate first, so
    // deadlines and cancellation can preempt queue wait. The two independent
    // lanes prevent optional attribution from consuming mandatory admission's
    // local connection budget. When both alias the same connection, share the
    // gate as well.
    const writeAdmission = yield* Semaphore.make(1)
    const beginAdmission = yield* Semaphore.make(1)
    const admittedWrite = <A, E, R>(effect: Effect.Effect<A, E, R>) => writeAdmission.withPermits(1)(effect)
    yield* Effect.forkScoped(runHistoricalContextBackfillLoop(filename))
    yield* Effect.forkScoped(runInvocationDetailRetentionLoop(filename))
    // Positive-only, bounded acceleration for the common case where many calls
    // land in the same observed parent-tool segment. A cache miss still proves
    // existence against SQLite, so eviction/restart/multi-process execution can
    // only add a read — never change durable counting semantics.
    const knownEpochSegments = new Set<string>()

    const epochSegmentKey = (activityID: OxpActivitySchema.ActivityID, hostRunID: string, observedEpoch: number) =>
      activityID + "\\0" + hostRunID + "\\0" + observedEpoch

    const rememberEpochSegment = (key: string) => {
      if (knownEpochSegments.delete(key)) {
        knownEpochSegments.add(key)
        return
      }
      if (knownEpochSegments.size >= MAX_KNOWN_EPOCH_SEGMENTS) {
        const oldest = knownEpochSegments.values().next().value
        if (oldest !== undefined) knownEpochSegments.delete(oldest)
      }
      knownEpochSegments.add(key)
    }

    const emit = (label: string, effect: Effect.Effect<unknown>) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("OXP activity live projection publish failed", {
            label,
            cause,
          }),
        ),
      )

    // Begin must return its committed handle without awaiting transient
    // subscribers. Reserve inside the writer FIFO so ordinary writer waiters
    // consume no notification capacity; one worker retains at most 64 pending
    // batches and one active batch, each with at most three ID-only events.
    const notificationScope = yield* Effect.scope
    type BeginNotificationBatch = {
      readonly result: BeginResult
      readonly hasInitialLinks: boolean
      readonly context: Context.Context<never>
    }
    type BeginNotificationReservation = {
      readonly ready: Deferred.Deferred<BeginNotificationBatch | undefined>
      handedOff: boolean
      retired: boolean
    }
    const pendingBeginNotifications: BeginNotificationReservation[] = []
    let activeBeginNotification: BeginNotificationReservation | undefined
    let beginNotificationWake = Deferred.makeUnsafe<void>()
    let beginNotificationsClosed = false

    const retireBeginNotification = (reservation: BeginNotificationReservation) => {
      if (reservation.retired) return
      reservation.retired = true
      const index = pendingBeginNotifications.indexOf(reservation)
      if (index >= 0) pendingBeginNotifications.splice(index, 1)
      // A failed producer may already be the active readiness wait. Wake it
      // without inventing a committed result or retaining a cancelled slot.
      Deferred.doneUnsafe(reservation.ready, Effect.succeed(undefined))
    }
    const closeBeginNotifications = () => {
      if (beginNotificationsClosed) return
      beginNotificationsClosed = true
      for (const reservation of pendingBeginNotifications.splice(0)) retireBeginNotification(reservation)
      if (activeBeginNotification) retireBeginNotification(activeBeginNotification)
      Deferred.doneUnsafe(beginNotificationWake, Effect.void)
    }
    const emitBegin = (label: string, publish: () => Effect.Effect<unknown>) =>
      Effect.suspend(() => beginNotificationsClosed ? Effect.void : publish()).pipe(
        Effect.asVoid,
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => Effect.logWarning("OXP activity live projection publish failed", { label, cause }),
        ),
      )
    const publishBegin = (batch: BeginNotificationBatch) => Effect.gen(function* () {
      const { result } = batch
      yield* emitBegin(result.activityCreated ? "created" : "updated", () => events.publish(
        result.activityCreated ? OxpActivityContract.Event.Created : OxpActivityContract.Event.Updated,
        { activityID: result.activityID },
      ))
      yield* emitBegin("invocation.started", () => events.publish(OxpActivityContract.Event.InvocationStarted, {
        activityID: result.activityID,
        invocationID: result.invocationID,
      }))
      if (batch.hasInitialLinks) {
        yield* emitBegin("link.added", () => events.publish(OxpActivityContract.Event.LinkAdded, {
          activityID: result.activityID,
          invocationID: result.invocationID,
        }))
      }
    }).pipe(Effect.provideContext(batch.context))

    const notifyBegins = Effect.gen(function* () {
      while (true) {
        const next = yield* Effect.sync(() => {
          if (beginNotificationsClosed) return undefined
          const reservation = pendingBeginNotifications.shift()
          if (reservation) {
            activeBeginNotification = reservation
            return { kind: "active" as const, reservation }
          }
          // Reset and empty-check are atomic. A producer can complete this
          // signal before await registers without losing its wakeup.
          beginNotificationWake = Deferred.makeUnsafe<void>()
          return { kind: "waiting" as const, wake: beginNotificationWake }
        })
        if (!next) return
        if (next.kind === "waiting") {
          yield* Deferred.await(next.wake)
          continue
        }
        const { reservation } = next
        yield* Effect.gen(function* () {
          const batch = yield* Deferred.await(reservation.ready)
          if (batch && !beginNotificationsClosed) yield* publishBegin(batch)
        }).pipe(Effect.onExit(() => Effect.sync(() => {
          if (activeBeginNotification === reservation) activeBeginNotification = undefined
          retireBeginNotification(reservation)
        })))
      }
    }).pipe(Effect.onExit((exit) => Effect.gen(function* () {
      const unexpected = !beginNotificationsClosed
      closeBeginNotifications()
      if (unexpected) {
        yield* Effect.logError(
          "OXP activity begin notifier terminated unexpectedly",
          exit._tag === "Failure" ? { cause: exit.cause } : { exit: exit._tag },
        )
      }
    })))
    // Deferred completion resumes this one interruptible worker until its next
    // suspension. Healthy synchronous delivery needs no per-call fiber/yield.
    yield* Effect.forkScoped(notifyBegins, { startImmediately: true })
    // Layer.effect owns a sequential service scope. Register after the fork so
    // closure precedes worker interruption, including late native COMMIT ACKs.
    yield* Effect.addFinalizer(() => Effect.sync(closeBeginNotifications))

    const admittedBegin = (
      transaction: (writer: Database.DatabaseShape) => Effect.Effect<BeginResult>,
      input: Pick<BeginInput, "hostRunID" | "observedEpoch">,
      hasInitialLinks: boolean,
    ) => Effect.gen(function* () {
      const writer = database.activityAdmissionDb ? yield* database.activityAdmissionDb() : db
      // In-memory and injected legacy services can alias the same connection.
      const gate = writer === db ? writeAdmission : beginAdmission
      return yield* gate.withPermits(1)(Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      // Preserve routing references without acquiring any Location runtime.
      // Replace request Scope before retaining the context for the worker.
      const context = Context.add(yield* Effect.context(), Scope.Scope, notificationScope)
      const reservation = yield* Effect.sync(() => {
        if (beginNotificationsClosed) throw new Error("OXP activity begin notifier is closed")
        if (pendingBeginNotifications.length >= MAX_PENDING_BEGIN_NOTIFICATIONS) {
          throw new Error("OXP activity begin notification capacity exhausted")
        }
        const reserved: BeginNotificationReservation = {
          ready: Deferred.makeUnsafe<BeginNotificationBatch | undefined>(),
          handedOff: false,
          retired: false,
        }
        pendingBeginNotifications.push(reserved)
        Deferred.doneUnsafe(beginNotificationWake, Effect.void)
        return reserved
      })
      return yield* restore(Effect.suspend(() => {
        if (beginNotificationsClosed || reservation.retired) {
          return Effect.die(new Error("OXP activity begin notifier is closed"))
        }
        return transaction(writer)
      })).pipe(Effect.onExit((exit) => Effect.sync(() => {
        try {
          if (exit._tag !== "Success") return
          const result = exit.value
          // Keep attribution bookkeeping ahead of any post-commit observer.
          OxpAttributionRevision.advance(result.activityID)
          if (input.observedEpoch !== undefined) {
            rememberEpochSegment(epochSegmentKey(result.activityID, input.hostRunID, input.observedEpoch))
          }
          if (beginNotificationsClosed || reservation.retired) return
          // Transfer ownership before synchronous wakeup can publish or fail.
          // A worker failure must not erase this known successful DB result.
          reservation.handedOff = true
          Deferred.doneUnsafe(reservation.ready, Effect.succeed({ result, hasInitialLinks, context }))
        } finally {
          if (!reservation.handedOff) retireBeginNotification(reservation)
        }
      })))
      })))
    })

    const begin = Effect.fn("OxpActivity.begin")(function* (
      input: BeginInput,
      hooks?: {
        readonly precommit: (handle: BeginResult, writer: Pick<Database.DatabaseShape, "get" | "run">) => Effect.Effect<void, unknown>
        readonly reservedInvocationID?: OxpActivitySchema.InvocationID
      },
    ) {
      const now = input.startedAt ?? Date.now()
      const tool = bounded(input.tool, MAX_TOOL_BYTES, "tool")!
      const action = bounded(input.action, MAX_ACTION_BYTES, "action")
      const rootAlias = bounded(input.rootAlias, MAX_ROOT_ALIAS_BYTES, "root alias")
      const summary = safeSummary(input.summary)
      const detail = invocationDetail(input.detail, "request detail")
      const contextRequest = contextMeasurement(input.contextRequest, "request context")
      if ((input.initialLinks?.length ?? 0) > 64) {
        throw new Error("OXP initial activity link batch exceeds 64 links")
      }
      const initialLinks = input.initialLinks?.map((link) => ({
        kind: link.kind,
        ref: bounded(link.ref, MAX_LINK_REF_BYTES, "link ref")!,
        relation: bounded(link.relation, MAX_RELATION_BYTES, "link relation")!,
        label: bounded(link.label, MAX_LINK_LABEL_BYTES, "link label"),
      })) ?? []
      bounded(input.correlation.scheme, 128, "correlation scheme")
      bounded(input.correlation.digest, 256, "correlation digest")
      bounded(input.hostRunID, 128, "host run ID")

      const result = yield* admittedBegin(
        (writer) => writer
          .transaction(
          (tx) =>
            Effect.gen(function* () {
              // One writer makes the reserved identity unique BEFORE any
              // parent/counter/link modification. SQL PK remains the race
              // fence across processes; a retry never becomes a new call.
              if (hooks?.reservedInvocationID) {
                const prior = yield* tx.select({ id: OxpInvocationTable.id })
                  .from(OxpInvocationTable)
                  .where(eq(OxpInvocationTable.id, hooks.reservedInvocationID))
                  .get().pipe(Effect.orDie)
                if (prior) return yield* Effect.die(new ReservedInvocationExists())
              }
              // Existing-parent hot path: correlation identity is immutable after
              // first observation, while user-visible recency/counters live on the
              // parent aggregate below. Resolve the durable activity ID with an
              // indexed read instead of dirtying a write-only correlation metadata
              // row on every tool call. We intentionally do not cache activityID:
              // cross-process deletion must still fall through to fresh creation.
              const existing = yield* tx
                .select({ activityID: OxpCorrelationRefTable.activity_id })
                .from(OxpCorrelationRefTable)
                .where(
                  and(
                    eq(OxpCorrelationRefTable.scheme, input.correlation.scheme),
                    eq(OxpCorrelationRefTable.digest, input.correlation.digest),
                  ),
                )
                .get()
                .pipe(Effect.orDie)

              const activityID = existing?.activityID ?? OxpActivitySchema.nextActivityID()
              const activityCreated = existing === undefined

              if (!existing) {
                yield* tx
                  .insert(OxpParentActivityTable)
                  .values({
                    id: activityID,
                    first_seen_at: now,
                    last_seen_at: now,
                  })
                  .run()
                  .pipe(Effect.orDie)
                yield* tx
                  .insert(OxpCorrelationRefTable)
                  .values({
                    scheme: input.correlation.scheme,
                    digest: input.correlation.digest,
                    activity_id: activityID,
                    scope: input.correlation.scope,
                    first_seen_at: now,
                    last_seen_at: now,
                  })
                  .run()
                  .pipe(Effect.orDie)
              }

              const segmentKey =
                input.observedEpoch === undefined
                  ? undefined
                  : epochSegmentKey(activityID, input.hostRunID, input.observedEpoch)
              const observedEpochIsNew =
                segmentKey === undefined
                  ? false
                  : activityCreated
                    ? true
                    : knownEpochSegments.has(segmentKey)
                      ? false
                      : (yield* tx
                          .select({ id: OxpInvocationTable.id })
                          .from(OxpInvocationTable)
                          .where(
                            and(
                              eq(OxpInvocationTable.activity_id, activityID),
                              eq(OxpInvocationTable.host_run_id, input.hostRunID),
                              eq(OxpInvocationTable.observed_epoch, input.observedEpoch!),
                            ),
                          )
                          .limit(1)
                          .get()
                          .pipe(Effect.orDie)) === undefined

              const invocationID = hooks?.reservedInvocationID ?? OxpActivitySchema.nextInvocationID()
              yield* tx
                .insert(OxpInvocationTable)
                .values({
                  id: invocationID,
                  activity_id: activityID,
                  host_run_id: input.hostRunID,
                  observed_epoch: input.observedEpoch,
                  plane: input.plane,
                  tool,
                  action,
                  root_id: input.rootID,
                  root_alias: rootAlias,
                  safe_summary: summary,
                  ...(contextRequest === undefined
                    ? {}
                    : {
                        context_request_chars: contextRequest.chars,
                        context_request_source: contextRequest.source,
                        context_request_schema: contextRequest.schema,
                      }),
                  time_started: now,
                })
                .run()
                .pipe(Effect.orDie)

                if (detail !== undefined) {
                  yield* tx
                    .insert(OxpInvocationDetailTable)
                    .values({
                      invocation_id: invocationID,
                      request: detail,
                    })
                    .run()
                    .pipe(Effect.orDie)
                }

                if (initialLinks.length > 0) {
                  yield* tx.insert(OxpInvocationLinkTable)
                    .values(initialLinks.map((link) => ({ invocation_id: invocationID, ...link })))
                    .onConflictDoNothing()
                    .run()
                    .pipe(Effect.orDie)
                }

              yield* tx
                .update(OxpParentActivityTable)
                .set({
                  last_seen_at: now,
                  last_tool: tool,
                  last_root_alias: rootAlias,
                  call_count: sql`${OxpParentActivityTable.call_count} + 1`,
                  augmentation_calls:
                    input.plane === "augmentation"
                      ? sql`${OxpParentActivityTable.augmentation_calls} + 1`
                      : OxpParentActivityTable.augmentation_calls,
                  supervision_calls:
                    input.plane === "supervision"
                      ? sql`${OxpParentActivityTable.supervision_calls} + 1`
                      : OxpParentActivityTable.supervision_calls,
                  delegation_calls:
                    input.plane === "delegation"
                      ? sql`${OxpParentActivityTable.delegation_calls} + 1`
                      : OxpParentActivityTable.delegation_calls,
                  observed_epoch_count: observedEpochIsNew
                    ? sql`${OxpParentActivityTable.observed_epoch_count} + 1`
                    : OxpParentActivityTable.observed_epoch_count,
                })
                .where(eq(OxpParentActivityTable.id, activityID))
                .run()
                .pipe(Effect.orDie)

              const handle = {
                activityID,
                invocationID,
                activityCreated,
              } satisfies BeginResult
              // Authoritative identity/parent writer owns this insertion.
              // A trusted EventV2 publisher may add the ORIGINAL durable
              // admitted history in a nested savepoint before this commit.
              // No live notification can escape while the writer is open.
              if (hooks?.precommit) yield* hooks.precommit(handle, tx)
              return handle
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
        input,
        initialLinks.length > 0,
      )
      return result
    })

    const beginWithHistory = Effect.fn("OxpActivity.beginWithHistory")(function* (
      input: BeginInput,
      publish: AtomicHistoryPublisher,
      reservedInvocationID?: OxpActivitySchema.InvocationID,
    ) {
      // A native/full-storage host commonly assigns different SQLite worker
      // connections to activityAdmissionDb and EventV2.db. Nesting EventV2
      // under that writer would deadlock the physical WAL. This optimized
      // path exists ONLY when the independently fenced ledger explicitly
      // provides ONE shared writer connection to both Core producers.
      const admissionWriter = database.activityAdmissionDb ? yield* database.activityAdmissionDb() : db
      if (db !== database.db || admissionWriter !== db) {
        return yield* Effect.die(new Error("Atomic OXP admission requires one shared ledger writer connection"))
      }
      let deliver: Effect.Effect<void> | undefined
      const handle = yield* begin(input, {
        ...(reservedInvocationID ? { reservedInvocationID } : {}),
        precommit: (committing, writer) => Effect.gen(function* () {
          const publication = yield* publish(committing, writer)
          deliver = publication.deliverAfterCommit
        }),
      })
      // The canonical begin already returned with an ACKNOWLEDGED outermost
      // SQLite COMMIT. A failed observer is an optional projection error, not
      // grounds to falsely report the durable invocation as unadmitted.
      if (!deliver) return yield* Effect.die(new Error("Atomic OXP admission lacks a post-commit delivery receipt"))
      yield* deliver.pipe(
        Effect.catchCause((cause) => Effect.logWarning("OXP atomic history delivery failed after commit", { cause })),
      )
      return handle
    })

    const validateReservation = (id: OxpActivitySchema.InvocationID, startedAt: number) => {
      Schema.decodeUnknownSync(OxpActivitySchema.InvocationID)(id)
      bounded(id, 128, "reserved invocation ID")
      if (!Number.isSafeInteger(startedAt) || startedAt <= 0) {
        throw new Error("Reserved OXP admission requires a positive immutable integer startedAt")
      }
    }

    const beginReservedWithHistory = Effect.fn("OxpActivity.beginReservedWithHistory")(function* (
      input: ReservedBeginInput,
      publish: AtomicHistoryPublisher,
    ) {
      validateReservation(input.invocationID, input.startedAt)
      return yield* beginWithHistory(input, publish, input.invocationID)
    })

    const settleInternal = Effect.fn("OxpActivity.settleInternal")(function* (
      input: SettleInput,
      publish?: AtomicSettlementPublisher,
    ) {
      if (publish && (
        !Number.isSafeInteger(input.completedAt) ||
        input.completedAt! <= 0 ||
        String(input.status) === "running"
      )) {
        return yield* Effect.die(new Error("Atomic OXP settlement requires immutable terminal status and completedAt"))
      }
      const completedAt = input.completedAt ?? Date.now()
      const summary = safeSummary(input.summary)
      const detail = invocationDetail(input.detail, "outcome detail")
      const contextResult = contextMeasurement(input.contextResult, "result context")
      bounded(input.errorCode, 128, "error code")
      let deliver: Effect.Effect<void> | undefined
      const settled = yield* admittedWrite(
        db
          .transaction(
          (tx) =>
            Effect.gen(function* () {
              // Exactly-once settlement is one conditional indexed write. The
              // previous SELECT + UPDATE pair paid an extra SQLite statement and
              // widened the race window between observing "running" and settling.
              const row = yield* tx
                .update(OxpInvocationTable)
                .set({
                  status: input.status,
                  error_code: input.errorCode,
                  mutation_attempted: input.mutationAttempted ?? false,
                  mutation_committed: input.mutationCommitted ?? false,
                  ...(summary === undefined ? {} : { safe_summary: summary }),
                  ...(contextResult === undefined
                    ? {}
                    : {
                        context_result_chars: contextResult.chars,
                        context_result_source: contextResult.source,
                        context_result_schema: contextResult.schema,
                      }),
                  time_completed: completedAt,
                })
                .where(and(eq(OxpInvocationTable.id, input.invocationID), eq(OxpInvocationTable.status, "running")))
                .returning({
                  activityID: OxpInvocationTable.activity_id,
                  startedAt: OxpInvocationTable.time_started,
                })
                .get()
                .pipe(Effect.orDie)
               if (!row) return undefined
               if (publish && completedAt < row.startedAt) {
                 return yield* Effect.die(new Error("Atomic OXP settlement completed before invocation started"))
               }

              if (detail !== undefined) {
                yield* tx
                  .insert(OxpInvocationDetailTable)
                  .values({
                    invocation_id: input.invocationID,
                    outcome: detail,
                  })
                  .onConflictDoUpdate({
                    target: OxpInvocationDetailTable.invocation_id,
                    set: { outcome: detail },
                  })
                  .run()
                  .pipe(Effect.orDie)
              }

              if (failed(input.status)) {
                yield* tx
                  .update(OxpParentActivityTable)
                  .set({
                    failure_count: sql`${OxpParentActivityTable.failure_count} + 1`,
                    last_seen_at: sql`MAX(${OxpParentActivityTable.last_seen_at}, ${completedAt})`,
                  })
                  .where(eq(OxpParentActivityTable.id, row.activityID))
                  .run()
                  .pipe(Effect.orDie)
              }
              // Successful invocation recency was already durably observed by
              // begin(). Avoid a second parent-row write on the success hot path;
              // terminal truth remains on the invocation row and failures still
              // advance both failure_count and parent recency.
               if (publish) {
                 const publication = yield* publish({
                   activityID: row.activityID,
                   invocationID: input.invocationID,
                   completedAt,
                 }, tx)
                 // A malformed/unsound publisher must not let the terminal
                 // status COMMIT without the post-commit EventV2 delivery
                 // receipt. Validate before leaving the SQLite transaction.
                  if (!publication || !Effect.isEffect(publication.deliverAfterCommit)) {
                    return yield* Effect.die(new Error("Atomic OXP settlement publisher lacks durable delivery receipt"))
                  }
                  const original = publication.event
                  const originalData = original?.data
                  const definition = OxpActivityContract.HistoryEvent.InvocationSettled
                  if (
                    !original ||
                    original.id !== String(phaseEventID(input.invocationID, "settled")) ||
                    original.type !== definition.type ||
                    !originalData ||
                    typeof originalData !== "object" ||
                    Array.isArray(originalData) ||
                    (originalData as Record<string, unknown>).activityID !== row.activityID ||
                    (originalData as Record<string, unknown>).invocationID !== input.invocationID ||
                    (originalData as Record<string, unknown>).status !== input.status ||
                    (originalData as Record<string, unknown>).completedAt !== completedAt ||
                    ((originalData as Record<string, unknown>).errorCode ?? null) !== (input.errorCode ?? null) ||
                    ((originalData as Record<string, unknown>).mutationAttempted ?? false) !== (input.mutationAttempted ?? false) ||
                    ((originalData as Record<string, unknown>).mutationCommitted ?? false) !== (input.mutationCommitted ?? false)
                  ) {
                    return yield* Effect.die(new Error("Atomic OXP settlement published facts disagree with terminal invocation"))
                  }
                  // A caller can return Effect.void and claim it represents a
                  // durable EventV2 publication. Reject that BEFORE committing
                  // the terminal invocation row. The canonical settled event
                  // and its projector pointer MUST exist together on our
                  // actual transaction writer, with the same activity owner.
                  const proof = yield* tx.get<{
                    pointer_activity_id: string
                    settled_seq: number | null
                    event_id: string | null
                    event_type: string | null
                    event_activity_id: string | null
                    event_seq: number | null
                  }>(sql`
                    SELECT p.activity_id AS pointer_activity_id, p.settled_seq,
                      e.id AS event_id, e.type AS event_type,
                      e.aggregate_id AS event_activity_id, e.seq AS event_seq
                    FROM ${OxpHistoryPayloadTable} p
                    LEFT JOIN ${EventTable} e
                      ON e.aggregate_id = p.activity_id AND e.seq = p.settled_seq
                    WHERE p.invocation_id = ${input.invocationID}
                  `).pipe(Effect.orDie)
                  if (
                    !proof ||
                    proof.pointer_activity_id !== row.activityID ||
                    proof.settled_seq === null ||
                    proof.event_id !== String(phaseEventID(input.invocationID, "settled")) ||
                    proof.event_activity_id !== row.activityID ||
                    proof.event_seq !== proof.settled_seq ||
                    (proof.event_type !== definition.type &&
                      proof.event_type !== EventV2.versionedType(definition.type, definition.durable!.version))
                  ) {
                    return yield* Effect.die(new Error("Atomic OXP settlement did not persist canonical EventV2 phase and pointer"))
                  }
                  deliver = publication.deliverAfterCommit
               }
               return row.activityID
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
      )
      if (!settled) return false
      if (publish) {
        // The SQL transaction has acknowledged COMMIT before any publication.
        // Observer failure is not evidence that the terminal status/history
        // failed to commit, so do not retry the original mutation.
        if (!deliver) return yield* Effect.die(new Error("Atomic OXP settlement lacks post-commit delivery"))
        yield* deliver.pipe(
          Effect.catchCause((cause) => Effect.logWarning("OXP atomic settlement delivery failed after commit", { cause })),
        )
      }
      // Settlement always changes status/completion geometry read by the
      // attribution projection, regardless of whether result text was measured.
      OxpAttributionRevision.advance(settled)
      yield* emit(
        "updated",
        events.publish(OxpActivityContract.Event.Updated, {
          activityID: settled,
        }),
      )
      yield* emit(
        "invocation.settled",
        events.publish(OxpActivityContract.Event.InvocationSettled, {
          activityID: settled,
          invocationID: input.invocationID,
        }),
      )
      return true
    })

    const settle = Effect.fn("OxpActivity.settle")(function* (input: SettleInput) {
      return yield* settleInternal(input)
    })

    const settleWithHistory = Effect.fn("OxpActivity.settleWithHistory")(function* (
      input: SettleInput & { readonly completedAt: number },
      publish: AtomicSettlementPublisher,
    ) {
      // Fail BEFORE the writer transaction when the ordinary native host has
      // separate Activity and EventV2 handles; nested publish would deadlock.
      const writer = database.activityAdmissionDb ? yield* database.activityAdmissionDb() : db
      if (db !== database.db || writer !== db) {
        return yield* Effect.die(new Error("Atomic OXP settlement requires one shared ledger writer connection"))
      }
      return yield* settleInternal(input, publish)
    })

    const link = Effect.fn("OxpActivity.link")(function* (input: LinkInput) {
      const row = yield* admittedWrite(
        Effect.gen(function* () {
          // A single INSERT ... ON CONFLICT DO NOTHING is independently
          // idempotent; retrying only this statement is safe even after a lost
          // acknowledgment. Never wrap a multi-statement transaction this way.
          const inserted = yield* retrySqliteBusyCause(
            () => db
              .insert(OxpInvocationLinkTable)
              .values({
                invocation_id: input.invocationID,
                kind: input.kind,
                ref: bounded(input.ref, MAX_LINK_REF_BYTES, "link ref")!,
                relation: bounded(input.relation, MAX_RELATION_BYTES, "link relation")!,
                label: bounded(input.label, MAX_LINK_LABEL_BYTES, "link label"),
              })
              .onConflictDoNothing()
              .returning({ invocationID: OxpInvocationLinkTable.invocation_id })
              .get()
              .pipe(Effect.orDie),
            { maxElapsedMs: 450, delayMs: 20, maxDelayMs: 75 },
          )
          if (!inserted) return undefined
          return yield* db
            .select({ activityID: OxpInvocationTable.activity_id })
            .from(OxpInvocationTable)
            .where(eq(OxpInvocationTable.id, input.invocationID))
            .get()
            .pipe(Effect.orDie)
        }),
      )
      if (row) {
        yield* emit(
          "link.added",
          events.publish(OxpActivityContract.Event.LinkAdded, {
            activityID: row.activityID,
            invocationID: input.invocationID,
          }),
        )
      }
    })

    const linkMany = Effect.fn("OxpActivity.linkMany")(function* (inputs: readonly LinkInput[]) {
      if (inputs.length === 0) return
      if (inputs.length > 64) throw new Error("OXP activity link batch exceeds 64 links")
      const values = inputs.map((input) => ({
        invocation_id: input.invocationID,
        kind: input.kind,
        ref: bounded(input.ref, MAX_LINK_REF_BYTES, "link ref")!,
        relation: bounded(input.relation, MAX_RELATION_BYTES, "link relation")!,
        label: bounded(input.label, MAX_LINK_LABEL_BYTES, "link label"),
      }))
      // A single multi-row INSERT avoids one writer acquisition per causal
      // link. ON CONFLICT preserves idempotency across replayed invocations.
      // The interruptible admission gate keeps a queued caller from becoming
      // uninterruptible behind the single activity connection.
      const inserted = yield* admittedWrite(
        Effect.gen(function* () {
          // The multi-row ON CONFLICT DO NOTHING insert is one idempotent
          // statement, so retrying only this statement preserves exactly-once
          // lineage without replaying a transaction body or COMMIT.
          return yield* retrySqliteBusyCause(
            () => db.insert(OxpInvocationLinkTable)
              .values(values)
              .onConflictDoNothing()
              .returning({ invocationID: OxpInvocationLinkTable.invocation_id })
              .all()
              .pipe(Effect.orDie),
            { maxElapsedMs: 450, delayMs: 20, maxDelayMs: 75 },
          )
        }),
      )
      if (inserted.length === 0) return
      // Invalidate after the whole batch is durable, once per invocation.
      for (const invocationID of new Set(inserted.map((row) => row.invocationID))) {
        const row = yield* db.select({ activityID: OxpInvocationTable.activity_id })
          .from(OxpInvocationTable)
          .where(eq(OxpInvocationTable.id, invocationID))
          .get()
          .pipe(Effect.orDie)
        if (!row) continue
        yield* emit("link.added", events.publish(OxpActivityContract.Event.LinkAdded, {
          activityID: row.activityID,
          invocationID,
        }))
      }
    })

    const linkManyGuarded: NonNullable<Interface["linkManyGuarded"]> = Effect.fn("OxpActivity.linkManyGuarded")(
      function* (inputs: readonly LinkInput[], guard) {
        if (inputs.length > 64) throw new Error("OXP guarded activity link batch exceeds 64 links")
        const values = inputs.map((input) => ({
          invocation_id: input.invocationID,
          kind: input.kind,
          ref: bounded(input.ref, MAX_LINK_REF_BYTES, "link ref")!,
          relation: bounded(input.relation, MAX_RELATION_BYTES, "link relation")!,
          label: bounded(input.label, MAX_LINK_LABEL_BYTES, "link label"),
        }))
        const inserted = yield* admittedWrite(
          db.transaction((tx) => Effect.gen(function* () {
            // The mutation and ACTIVE-generation proof MUST share the exact
            // BEGIN IMMEDIATE writer. A check on a separate reader does NOT
            // fence a later link insert after a generation/owner handoff.
            yield* guard(tx).pipe(Effect.orDie)
            if (values.length === 0) return []
            return yield* tx.insert(OxpInvocationLinkTable).values(values)
              .onConflictDoNothing()
              .returning({ invocationID: OxpInvocationLinkTable.invocation_id })
              .all().pipe(Effect.orDie)
          }), { behavior: "immediate" }).pipe(Effect.orDie),
        )
        // Deliver exactly one local invalidation for each invocation with a
        // newly committed link. A rolled-back transaction never emits one.
        for (const invocationID of new Set(inserted.map((row) => row.invocationID))) {
          const row = yield* db.select({ activityID: OxpInvocationTable.activity_id })
            .from(OxpInvocationTable).where(eq(OxpInvocationTable.id, invocationID))
            .get().pipe(Effect.orDie)
          if (!row) continue
          yield* emit("link.added", events.publish(OxpActivityContract.Event.LinkAdded, {
            activityID: row.activityID,
            invocationID,
          }))
        }
      },
    )

    const runningHostRuns = Effect.fn("OxpActivity.runningHostRuns")(function* () {
      const rows = yield* db
        .selectDistinct({ hostRunID: OxpInvocationTable.host_run_id })
        .from(OxpInvocationTable)
        .where(eq(OxpInvocationTable.status, "running"))
        .all()
        .pipe(Effect.orDie)
      return rows.map((row) => row.hostRunID)
    })

    const interruptHostRun = Effect.fn("OxpActivity.interruptHostRun")(function* (
      hostRunID: string,
      completedAt = Date.now(),
    ) {
      bounded(hostRunID, 128, "host run ID")
      const interrupted = yield* admittedWrite(
        db
          .transaction(
          (tx) =>
            Effect.gen(function* () {
              const rows = yield* tx
                .select({
                  id: OxpInvocationTable.id,
                  activityID: OxpInvocationTable.activity_id,
                })
                .from(OxpInvocationTable)
                .where(and(eq(OxpInvocationTable.host_run_id, hostRunID), eq(OxpInvocationTable.status, "running")))
                .all()
                .pipe(Effect.orDie)
              if (rows.length === 0) return rows

              yield* tx
                .update(OxpInvocationTable)
                .set({
                  status: "interrupted",
                  error_code: "OXP_HOST_INTERRUPTED",
                  time_completed: completedAt,
                })
                .where(and(eq(OxpInvocationTable.host_run_id, hostRunID), eq(OxpInvocationTable.status, "running")))
                .run()
                .pipe(Effect.orDie)

              const counts = new Map<OxpActivitySchema.ActivityID, number>()
              for (const row of rows) counts.set(row.activityID, (counts.get(row.activityID) ?? 0) + 1)
              for (const [activityID, count] of counts) {
                yield* tx
                  .update(OxpParentActivityTable)
                  .set({
                    failure_count: sql`${OxpParentActivityTable.failure_count} + ${count}`,
                    last_seen_at: sql`MAX(${OxpParentActivityTable.last_seen_at}, ${completedAt})`,
                  })
                  .where(eq(OxpParentActivityTable.id, activityID))
                  .run()
                  .pipe(Effect.orDie)
              }
              return rows
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
      )
      if (interrupted.length > 0) OxpAttributionRevision.advance([...new Set(interrupted.map((row) => row.activityID))])

      const activities = new Set<OxpActivitySchema.ActivityID>()
      for (const row of interrupted) {
        activities.add(row.activityID)
        yield* emit(
          "invocation.interrupted",
          events.publish(OxpActivityContract.Event.InvocationSettled, {
            activityID: row.activityID,
            invocationID: row.id,
          }),
        )
      }
      for (const activityID of activities) {
        yield* emit("updated", events.publish(OxpActivityContract.Event.Updated, { activityID }))
      }
      return interrupted.length
    })

    const rename = Effect.fn("OxpActivity.rename")(function* (
      id: OxpActivitySchema.ActivityID,
      title: string | undefined,
    ) {
      const next = title === undefined ? null : (bounded(title.trim(), 256, "title") ?? null)
      const changed = yield* admittedWrite(
        db
          .transaction(
          (tx) =>
            Effect.gen(function* () {
              const row = yield* tx
                .select({
                  id: OxpParentActivityTable.id,
                  title: OxpParentActivityTable.title,
                  userSet: OxpParentActivityTable.title_user_set,
                })
                .from(OxpParentActivityTable)
                .where(eq(OxpParentActivityTable.id, id))
                .get()
                .pipe(Effect.orDie)
              if (!row) return false
              if (row.title === next && row.userSet === (title !== undefined)) return false
              yield* tx
                .update(OxpParentActivityTable)
                .set({ title: next, title_user_set: title !== undefined })
                .where(eq(OxpParentActivityTable.id, id))
                .run()
                .pipe(Effect.orDie)
              return true
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
      )
      if (changed) {
        yield* emit("renamed", events.publish(OxpActivityContract.Event.Updated, { activityID: id }))
      }
      return changed
    })

    const regenerateTitle = Effect.fn("OxpActivity.regenerateTitle")(function* (
      id: OxpActivitySchema.ActivityID,
    ) {
      const baseline = yield* db
        .select({ title: OxpParentActivityTable.title, userSet: OxpParentActivityTable.title_user_set })
        .from(OxpParentActivityTable)
        .where(eq(OxpParentActivityTable.id, id))
        .get()
        .pipe(Effect.orDie)
      if (!baseline) return false
      const rows = yield* db
        .select({
          tool: OxpInvocationTable.tool,
          action: OxpInvocationTable.action,
          safeSummary: OxpInvocationTable.safe_summary,
          request: OxpInvocationDetailTable.request,
        })
        .from(OxpInvocationTable)
        .leftJoin(
          OxpInvocationDetailTable,
          eq(OxpInvocationDetailTable.invocation_id, OxpInvocationTable.id),
        )
        .where(eq(OxpInvocationTable.activity_id, id))
        .orderBy(desc(OxpInvocationTable.time_started), desc(OxpInvocationTable.id))
        .limit(100)
        .all()
        .pipe(Effect.orDie)
      const title = generateOxpActivityTitle(rows)
      if (!title) return false
      const changed = yield* admittedWrite(
        db
          .transaction(
          (tx) =>
            Effect.gen(function* () {
              const current = yield* tx
                .select({ title: OxpParentActivityTable.title, userSet: OxpParentActivityTable.title_user_set })
                .from(OxpParentActivityTable)
                .where(eq(OxpParentActivityTable.id, id))
                .get()
                .pipe(Effect.orDie)
              // Do the bounded evidence read before acquiring SQLite's write
              // lock. If a manual rename or handshake changes the title while
              // that read is in flight, leave the newer title untouched.
              if (!current || current.title !== baseline.title || current.userSet !== baseline.userSet) return false
              if (current.title === title && current.userSet) return false
              yield* tx
                .update(OxpParentActivityTable)
                .set({ title, title_user_set: true })
                .where(eq(OxpParentActivityTable.id, id))
                .run()
                .pipe(Effect.orDie)
              return true
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
      )
      if (changed) {
        yield* emit("title.regenerated", events.publish(OxpActivityContract.Event.Updated, { activityID: id }))
      }
      return changed
    })

    const sessionTitle = Effect.fn("OxpActivity.sessionTitle")(function* (
      correlation: RegisterSessionInput["correlation"],
    ) {
      const row = yield* db
        .select({ title: OxpParentActivityTable.title })
        .from(OxpCorrelationRefTable)
        .innerJoin(OxpParentActivityTable, eq(OxpParentActivityTable.id, OxpCorrelationRefTable.activity_id))
        .where(and(
          eq(OxpCorrelationRefTable.scheme, correlation.scheme),
          eq(OxpCorrelationRefTable.digest, correlation.digest),
        ))
        .get()
        .pipe(Effect.orDie)
      return row?.title ?? undefined
    })

    const registerSessionInternal = Effect.fn("OxpActivity.registerSession")(function* (
      input: RegisterSessionInput,
      guard?: (writer: Pick<Database.DatabaseShape, "get">) => Effect.Effect<void, unknown>,
    ) {
      const now = Date.now()
      bounded(input.correlation.scheme, 128, "correlation scheme")
      bounded(input.correlation.digest, 256, "correlation digest")
      const title = input.title === undefined ? undefined : (bounded(input.title.trim(), 256, "title") ?? undefined)
      const changed = yield* admittedWrite(
        db
          .transaction(
          (tx) =>
             Effect.gen(function* () {
               // Only the optional private candidate supplies a guard. The
               // native registration path remains unchanged; private writes
               // prove the pinned generation under this exact SQL writer.
               if (guard) yield* guard(tx).pipe(Effect.orDie)
               const existing = yield* tx
                 .select({ activityID: OxpCorrelationRefTable.activity_id })
                .from(OxpCorrelationRefTable)
                .where(
                  and(
                    eq(OxpCorrelationRefTable.scheme, input.correlation.scheme),
                    eq(OxpCorrelationRefTable.digest, input.correlation.digest),
                  ),
                )
                .get()
                .pipe(Effect.orDie)

              if (!existing) {
                const activityID = OxpActivitySchema.nextActivityID()
                yield* tx
                  .insert(OxpParentActivityTable)
                  .values({
                    id: activityID,
                    title: title ?? null,
                    first_seen_at: now,
                    last_seen_at: now,
                  })
                  .run()
                  .pipe(Effect.orDie)
                yield* tx
                  .insert(OxpCorrelationRefTable)
                  .values({
                    scheme: input.correlation.scheme,
                    digest: input.correlation.digest,
                    activity_id: activityID,
                    scope: input.correlation.scope,
                    first_seen_at: now,
                    last_seen_at: now,
                  })
                  .onConflictDoNothing()
                  .run()
                  .pipe(Effect.orDie)
                return { activityID, created: true, titleChanged: title !== undefined }
              }

              const parent = yield* tx
                .select({
                  title: OxpParentActivityTable.title,
                  userSet: OxpParentActivityTable.title_user_set,
                })
                .from(OxpParentActivityTable)
                .where(eq(OxpParentActivityTable.id, existing.activityID))
                .get()
                .pipe(Effect.orDie)
              // Session titles refresh: a later handshake wins when it differs,
              // which is how conversation renames propagate without a
              // synchronization subsystem.
              const titleChanged =
                !parent?.userSet && title !== undefined && title !== (parent?.title ?? undefined)
              yield* tx
                .update(OxpParentActivityTable)
                .set({
                  ...(titleChanged ? { title: title! } : {}),
                  last_seen_at: now,
                })
                .where(eq(OxpParentActivityTable.id, existing.activityID))
                .run()
                .pipe(Effect.orDie)
              yield* tx
                .update(OxpCorrelationRefTable)
                .set({ last_seen_at: now })
                .where(
                  and(
                    eq(OxpCorrelationRefTable.scheme, input.correlation.scheme),
                    eq(OxpCorrelationRefTable.digest, input.correlation.digest),
                  ),
                )
                .run()
                .pipe(Effect.orDie)
              return { activityID: existing.activityID, created: false, titleChanged }
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
      )
      OxpAttributionRevision.advance(changed.activityID)
      if (changed.created) {
        yield* emit(
          "created",
          events.publish(OxpActivityContract.Event.Created, { activityID: changed.activityID }),
        )
      } else if (changed.titleChanged) {
        yield* emit(
          "updated",
          events.publish(OxpActivityContract.Event.Updated, { activityID: changed.activityID }),
        )
      }
      return {
        activityID: changed.activityID,
        created: changed.created,
        title,
      } satisfies RegisterSessionResult
    })

    const archive = Effect.fn("OxpActivity.archive")(function* (id: OxpActivitySchema.ActivityID, archived: boolean) {
      const changed = yield* admittedWrite(
        db
          .transaction(
          (tx) =>
            Effect.gen(function* () {
              const row = yield* tx
                .select({ id: OxpParentActivityTable.id })
                .from(OxpParentActivityTable)
                .where(eq(OxpParentActivityTable.id, id))
                .get()
                .pipe(Effect.orDie)
              if (!row) return false
              yield* tx
                .update(OxpParentActivityTable)
                .set({ time_archived: archived ? Date.now() : null })
                .where(eq(OxpParentActivityTable.id, id))
                .run()
                .pipe(Effect.orDie)
              return true
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
      )
      if (changed) {
        yield* emit("archived", events.publish(OxpActivityContract.Event.Updated, { activityID: id }))
      }
      return changed
    })

    const beginUnattributed = Effect.fn("OxpActivity.beginUnattributed")(function* (
      input: BeginUnattributedInput,
      hooks?: {
        readonly precommit: (handle: BeginResult, writer: Pick<Database.DatabaseShape, "get" | "run">) => Effect.Effect<void, unknown>
        readonly reservedInvocationID?: OxpActivitySchema.InvocationID
      },
    ) {
      const now = input.startedAt ?? Date.now()
      const tool = bounded(input.tool, MAX_TOOL_BYTES, "tool")!
      const action = bounded(input.action, MAX_ACTION_BYTES, "action")
      const rootAlias = bounded(input.rootAlias, MAX_ROOT_ALIAS_BYTES, "root alias")
      const summary = safeSummary(input.summary)
      const detail = invocationDetail(input.detail, "request detail")
      const contextRequest = contextMeasurement(input.contextRequest, "request context")
      if ((input.initialLinks?.length ?? 0) > 64) {
        throw new Error("OXP initial activity link batch exceeds 64 links")
      }
      const initialLinks = input.initialLinks?.map((link) => ({
        kind: link.kind,
        ref: bounded(link.ref, MAX_LINK_REF_BYTES, "link ref")!,
        relation: bounded(link.relation, MAX_RELATION_BYTES, "link relation")!,
        label: bounded(link.label, MAX_LINK_LABEL_BYTES, "link label"),
      })) ?? []
      bounded(input.hostRunID, 128, "host run ID")
      const activityID = OxpActivitySchema.ActivityID.make(`oxpa_unattributed_${input.hostRunID}`)
      const result = yield* admittedBegin(
        (writer) => writer
          .transaction(
          (tx) =>
            Effect.gen(function* () {
              if (hooks?.reservedInvocationID) {
                const prior = yield* tx.select({ id: OxpInvocationTable.id })
                  .from(OxpInvocationTable)
                  .where(eq(OxpInvocationTable.id, hooks.reservedInvocationID))
                  .get().pipe(Effect.orDie)
                if (prior) return yield* Effect.die(new ReservedInvocationExists())
              }
              const existing = yield* tx
                .select({ id: OxpParentActivityTable.id })
                .from(OxpParentActivityTable)
                .where(eq(OxpParentActivityTable.id, activityID))
                .get()
                .pipe(Effect.orDie)
              const activityCreated = existing === undefined
              if (!existing) {
                yield* tx
                  .insert(OxpParentActivityTable)
                  .values({
                    id: activityID,
                    first_seen_at: now,
                    last_seen_at: now,
                  })
                  .run()
                  .pipe(Effect.orDie)
              }
              const segmentKey =
                input.observedEpoch === undefined
                  ? undefined
                  : epochSegmentKey(activityID, input.hostRunID, input.observedEpoch)
              const observedEpochIsNew =
                segmentKey === undefined
                  ? false
                  : activityCreated
                    ? true
                    : knownEpochSegments.has(segmentKey)
                      ? false
                      : (yield* tx
                          .select({ id: OxpInvocationTable.id })
                          .from(OxpInvocationTable)
                          .where(
                            and(
                              eq(OxpInvocationTable.activity_id, activityID),
                              eq(OxpInvocationTable.host_run_id, input.hostRunID),
                              eq(OxpInvocationTable.observed_epoch, input.observedEpoch!),
                            ),
                          )
                          .limit(1)
                          .get()
                          .pipe(Effect.orDie)) === undefined
              const invocationID = hooks?.reservedInvocationID ?? OxpActivitySchema.nextInvocationID()
              yield* tx
                .insert(OxpInvocationTable)
                .values({
                  id: invocationID,
                  activity_id: activityID,
                  host_run_id: input.hostRunID,
                  observed_epoch: input.observedEpoch,
                  plane: input.plane,
                  tool,
                  action,
                  root_id: input.rootID,
                  root_alias: rootAlias,
                  safe_summary: summary,
                  ...(contextRequest === undefined
                    ? {}
                    : {
                        context_request_chars: contextRequest.chars,
                        context_request_source: contextRequest.source,
                        context_request_schema: contextRequest.schema,
                      }),
                  time_started: now,
                })
                .run()
                .pipe(Effect.orDie)
              if (detail !== undefined) {
                yield* tx
                  .insert(OxpInvocationDetailTable)
                  .values({
                    invocation_id: invocationID,
                    request: detail,
                  })
                  .run()
                  .pipe(Effect.orDie)
              }
              if (initialLinks.length > 0) {
                yield* tx.insert(OxpInvocationLinkTable)
                  .values(initialLinks.map((link) => ({ invocation_id: invocationID, ...link })))
                  .onConflictDoNothing()
                  .run()
                  .pipe(Effect.orDie)
              }
              yield* tx
                .update(OxpParentActivityTable)
                .set({
                  last_seen_at: now,
                  last_tool: tool,
                  last_root_alias: rootAlias,
                  call_count: sql`${OxpParentActivityTable.call_count} + 1`,
                  augmentation_calls:
                    input.plane === "augmentation"
                      ? sql`${OxpParentActivityTable.augmentation_calls} + 1`
                      : OxpParentActivityTable.augmentation_calls,
                  supervision_calls:
                    input.plane === "supervision"
                      ? sql`${OxpParentActivityTable.supervision_calls} + 1`
                      : OxpParentActivityTable.supervision_calls,
                  delegation_calls:
                    input.plane === "delegation"
                      ? sql`${OxpParentActivityTable.delegation_calls} + 1`
                      : OxpParentActivityTable.delegation_calls,
                  observed_epoch_count: observedEpochIsNew
                    ? sql`${OxpParentActivityTable.observed_epoch_count} + 1`
                    : OxpParentActivityTable.observed_epoch_count,
                })
                .where(eq(OxpParentActivityTable.id, activityID))
                .run()
                .pipe(Effect.orDie)
              const handle = {
                activityID,
                invocationID,
                activityCreated,
              } satisfies BeginResult
              if (hooks?.precommit) yield* hooks.precommit(handle, tx)
              return handle
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
        input,
        initialLinks.length > 0,
      )
      return result
    })

    const beginUnattributedWithHistory = Effect.fn("OxpActivity.beginUnattributedWithHistory")(function* (
      input: BeginUnattributedInput,
      publish: AtomicHistoryPublisher,
      reservedInvocationID?: OxpActivitySchema.InvocationID,
    ) {
      const admissionWriter = database.activityAdmissionDb ? yield* database.activityAdmissionDb() : db
      if (db !== database.db || admissionWriter !== db) {
        return yield* Effect.die(new Error("Atomic unattributed OXP admission requires one shared ledger writer connection"))
      }
      let deliver: Effect.Effect<void> | undefined
      const handle = yield* beginUnattributed(input, {
        ...(reservedInvocationID ? { reservedInvocationID } : {}),
        precommit: (committing, writer) => Effect.gen(function* () {
          const publication = yield* publish(committing, writer)
          deliver = publication.deliverAfterCommit
        }),
      })
      if (!deliver) return yield* Effect.die(new Error("Unattributed atomic OXP admission lacks delivery receipt"))
      yield* deliver.pipe(
        Effect.catchCause((cause) => Effect.logWarning("OXP atomic unattributed delivery failed after commit", { cause })),
      )
      return handle
    })

    const beginReservedUnattributedWithHistory = Effect.fn("OxpActivity.beginReservedUnattributedWithHistory")(function* (
      input: ReservedBeginUnattributedInput,
      publish: AtomicHistoryPublisher,
    ) {
      validateReservation(input.invocationID, input.startedAt)
      return yield* beginUnattributedWithHistory(input, publish, input.invocationID)
    })

    const deleteHistoryInternal = Effect.fn("OxpActivity.deleteHistory")(function* (
      id: OxpActivitySchema.ActivityID,
      guard?: (writer: Pick<Database.DatabaseShape, "get">) => Effect.Effect<void, unknown>,
    ) {
      // The parent and durable history share one SQLite file but normally
      // use different writer connections. Join both mutations through the
      // EventV2-owned BEGIN IMMEDIATE writer, never two independent commits.
      const deleted = yield* admittedWrite(
        events.removeWithDomain(id, (tx) =>
          Effect.gen(function* () {
            // P6 guard MUST execute under THIS destructive EventV2 writer,
            // including the orphan path. Never accept a stale preflight ACK.
            if (guard) yield* guard(tx).pipe(Effect.orDie)
            const row = yield* tx
              .select({ id: OxpParentActivityTable.id })
              .from(OxpParentActivityTable)
              .where(eq(OxpParentActivityTable.id, id))
              .get()
              .pipe(Effect.orDie)
            if (!row) return false
            yield* tx.delete(OxpParentActivityTable).where(eq(OxpParentActivityTable.id, id)).run().pipe(Effect.orDie)
            return true
          }),
          {
            purgeCanonicalValues: true,
            verifyOrphan: (tx) =>
              Effect.gen(function* () {
                // Historical two-commit deletion could leave EventV2 history
                // after the parent committed its own deletion. Verify the
                // orphan identity inside this SAME BEGIN IMMEDIATE writer
                // transaction, never from a stale separate reader.
                const definitions = [
                  OxpActivityContract.HistoryEvent.InvocationAdmitted,
                  OxpActivityContract.HistoryEvent.InvocationSettled,
                  OxpActivityContract.HistoryEvent.InvocationProgress,
                ]
                const types = definitions.flatMap((definition) => {
                  if (!definition.durable) throw new Error("OXP orphan check requires durable history definitions")
                  return [definition.type, EventV2.versionedType(definition.type, definition.durable.version)]
                })
                const owned = yield* tx.select({ id: EventTable.id })
                  .from(EventTable)
                  .where(and(eq(EventTable.aggregate_id, id), inArray(EventTable.type, types)))
                  .limit(1).get().pipe(Effect.orDie)
                if (!owned) return false
                const foreign = yield* tx.select({ id: EventTable.id })
                  .from(EventTable)
                  .where(and(eq(EventTable.aggregate_id, id), notInArray(EventTable.type, types)))
                  .limit(1).get().pipe(Effect.orDie)
                // Without a parent, mixed/foreign events are not provably
                // owned by OXP. Refuse rather than purging another domain.
                return !foreign
              }),
          },
        ),
      )
      if (deleted) {
        OxpAttributionRevision.advance(id)
        yield* emit("removed", events.publish(OxpActivityContract.Event.Removed, { activityID: id }))
      }
      return deleted
    })

    const patchGuarded: NonNullable<Interface["patchGuarded"]> = Effect.fn("OxpActivity.patchGuarded")(function* (
      id: OxpActivitySchema.ActivityID,
      patch: ActivityPatch,
      guard: (writer: Pick<Database.DatabaseShape, "get">) => Effect.Effect<void, unknown>,
    ) {
      // Unlike the native sequential HTTP handler, a combined private PATCH
      // must never commit only its first requested operation if ownership is
      // revoked before its second one. One BEGIN IMMEDIATE owns all changes.
      const outcome = yield* admittedWrite(
        db.transaction((tx) => Effect.gen(function* () {
          yield* guard(tx).pipe(Effect.orDie)
          const row = yield* tx.select({
            id: OxpParentActivityTable.id,
            title: OxpParentActivityTable.title,
            userSet: OxpParentActivityTable.title_user_set,
          }).from(OxpParentActivityTable).where(eq(OxpParentActivityTable.id, id)).get().pipe(Effect.orDie)
          const notifications: Array<"title.regenerated" | "renamed" | "archived"> = []
          if (!row) return { changed: false, notifications }
          let nextTitle = row.title
          let nextUserSet = row.userSet
          let titleChanged = false
          if (patch.regenerateTitle === true) {
            // Read bounded evidence INSIDE the same transaction as the update;
            // no stale result can overwrite a concurrent manual rename.
            const rows = yield* tx.select({
              tool: OxpInvocationTable.tool,
              action: OxpInvocationTable.action,
              safeSummary: OxpInvocationTable.safe_summary,
              request: OxpInvocationDetailTable.request,
            }).from(OxpInvocationTable).leftJoin(
              OxpInvocationDetailTable,
              eq(OxpInvocationDetailTable.invocation_id, OxpInvocationTable.id),
            ).where(eq(OxpInvocationTable.activity_id, id))
              .orderBy(desc(OxpInvocationTable.time_started), desc(OxpInvocationTable.id))
              .limit(100).all().pipe(Effect.orDie)
            const generated = generateOxpActivityTitle(rows)
            if (generated && (nextTitle !== generated || !nextUserSet)) {
              nextTitle = generated
              nextUserSet = true
              titleChanged = true
              notifications.push("title.regenerated")
            }
          }
          if (patch.title !== undefined || patch.clearTitle === true) {
            const manual = patch.clearTitle === true || !patch.title?.trim()
              ? undefined : patch.title.trim()
            const selected = manual === undefined ? null : (bounded(manual, 256, "title") ?? null)
            if (nextTitle !== selected || nextUserSet !== (manual !== undefined)) {
              nextTitle = selected
              nextUserSet = manual !== undefined
              titleChanged = true
              notifications.push("renamed")
            }
          }
          // The original archive operation reports a change whenever the
          // parent exists, even if the Boolean matches its current value.
          if (!titleChanged && patch.archived === undefined) return { changed: false, notifications }
          const update: {
            title?: string | null
            title_user_set?: boolean
            time_archived?: number | null
          } = {}
          if (titleChanged) {
            update.title = nextTitle
            update.title_user_set = nextUserSet
          }
          if (patch.archived !== undefined) {
            update.time_archived = patch.archived ? Date.now() : null
            notifications.push("archived")
          }
          yield* tx.update(OxpParentActivityTable).set(update)
            .where(eq(OxpParentActivityTable.id, id)).run().pipe(Effect.orDie)
          return { changed: true, notifications }
        }), { behavior: "immediate" }).pipe(Effect.orDie),
      )
      // Preserve native per-operation event fanout in the original PATCH
      // order, but publish ALL notifications only after the ONE acknowledged
      // SQL commit. A rejected/rolled-back patch emits no phantom updates.
      for (const kind of outcome.notifications) {
        yield* emit(kind, events.publish(OxpActivityContract.Event.Updated, { activityID: id }))
      }
      return outcome.changed
    })

    const registerSession: Interface["registerSession"] = (input) => registerSessionInternal(input)
    const registerSessionGuarded: NonNullable<Interface["registerSessionGuarded"]> =
      (input, guard) => registerSessionInternal(input, guard)

    const deleteHistory: Interface["deleteHistory"] = (id) => deleteHistoryInternal(id)
    const deleteHistoryGuarded: NonNullable<Interface["deleteHistoryGuarded"]> =
      (id, guard) => deleteHistoryInternal(id, guard)

    return Service.of({
      begin,
      beginWithHistory,
      beginReservedWithHistory,
      beginUnattributed,
      beginUnattributedWithHistory,
      beginReservedUnattributedWithHistory,
      beginWithLinks: begin,
      atomicInitialLinks: true,
      settle,
      settleWithHistory,
      link,
      linkMany,
      linkManyGuarded,
      runningHostRuns,
      interruptHostRun,
      rename,
      regenerateTitle,
      archive,
      patchGuarded,
      deleteHistory,
      deleteHistoryGuarded,
      registerSession,
      registerSessionGuarded,
      sessionTitle,
    })

  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, EventV2.node],
})
