export * as SessionTurnCompletion from "./session-turn-completion"

import { Effect, Queue } from "effect"
import { and, asc, eq, gt, lte } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { EventSequenceTable, EventTable } from "@opencode-ai/core/event/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"

/**
 * Cross-process peer writes commit durable events to the shared SQLite
 * aggregate but never wake this process's local PubSub (EventV2.durable's wake
 * is emitted only by publish in this process). A bounded, revision-gated
 * reconciliation is therefore required for peer visibility. This is a liveness
 * bound for detecting peer commits, not a data TTL and not a wake replacement.
 */
export const DEFAULT_RECONCILE_MS = 250

export class TurnWaitCancelled extends Error {
  readonly _tag = "TurnWaitCancelled"
  constructor(readonly parentMessageID: string) {
    super(`Exact turn wait cancelled for ${parentMessageID}`)
  }
}

export type CompletionCandidate = {
  readonly seq: number
  readonly messageID: string
  readonly parentMessageID: string | undefined
  readonly role: string | undefined
  readonly completed: boolean
  readonly error: boolean
}

export type TurnWaitResult = {
  readonly paused: boolean
  readonly messageID?: string
  readonly failed?: boolean
}

export type TurnCompletionSource = {
  readonly revision: (sessionID: string) => Effect.Effect<number>
  readonly eventsAfter: (
    sessionID: string,
    after: number,
    until: number,
  ) => Effect.Effect<readonly CompletionCandidate[]>
  readonly subscribe: (sessionID: string, onWake: () => void) => Effect.Effect<Effect.Effect<void>>
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined

/** Exact terminal predicate preserved from the original OXP waiter. */
export const matchesExactTurn = (
  candidate: CompletionCandidate,
  parentMessageID: string,
): boolean =>
  candidate.role === "assistant" &&
  candidate.parentMessageID === parentMessageID &&
  (candidate.completed || candidate.error)

const abortRace = (signal: AbortSignal, parentMessageID: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let handler: (() => void) | undefined
      const promise = new Promise<never>((_, reject) => {
        handler = () => reject(new TurnWaitCancelled(parentMessageID))
        if (signal.aborted) handler()
        else signal.addEventListener("abort", handler, { once: true })
      })
      return { promise, handler }
    }),
    ({ handler }) =>
      Effect.sync(() => {
        if (handler) signal.removeEventListener("abort", handler)
      }),
  ).pipe(
    Effect.flatMap(({ promise }) =>
      Effect.tryPromise({
        try: () => promise,
        catch: (cause) =>
          cause instanceof TurnWaitCancelled ? cause : new TurnWaitCancelled(parentMessageID),
      }),
    ),
  )

/**
 * Wait for the exact assistant that terminates the turn admitted by
 * `parentMessageID`.
 *
 * Fence ordering is load-bearing: subscribe first, then capture the durable
 * revision, then probe committed events. Capturing the revision *after* the
 * probe permits a peer commit between the two and silently strands the waiter.
 * `raceFirst` is load-bearing too: a failing abort branch must interrupt the
 * main waiter, which `race` does not guarantee.
 */
export const runTurnCompletionWait = (input: {
  readonly source: TurnCompletionSource
  readonly sessionID: string
  readonly parentMessageID: string
  /** Durable seq of the admission event; the exact completion must be after it. */
  readonly afterSeq: number
  readonly isPaused: Effect.Effect<boolean>
  readonly reconcileMs?: number
  readonly signal?: AbortSignal
}): Effect.Effect<TurnWaitResult, TurnWaitCancelled> => {
  const interval = input.reconcileMs ?? DEFAULT_RECONCILE_MS
  const loop = Effect.gen(function* () {
    const wakes = yield* Queue.sliding<void>(1)
    const unsubscribe = yield* input.source.subscribe(input.sessionID, () => {
      Queue.offerUnsafe(wakes, undefined)
    })
    yield* Effect.addFinalizer(() => unsubscribe)

    let cursor = input.afterSeq - 1
    // Capture the revision BEFORE the initial committed-event probe.
    let revision = yield* input.source.revision(input.sessionID)

    const scan = (until: number) =>
      Effect.gen(function* () {
        if (cursor >= until) return undefined
        const candidates = yield* input.source.eventsAfter(input.sessionID, cursor, until)
        cursor = until
        for (const candidate of candidates) {
          if (matchesExactTurn(candidate, input.parentMessageID)) {
            return {
              paused: false as const,
              messageID: candidate.messageID,
              failed: candidate.error,
            }
          }
        }
        return undefined
      })

    const initial = yield* scan(revision)
    if (initial) return initial

    for (;;) {
      const woke = yield* Effect.raceFirst(
        Queue.take(wakes).pipe(Effect.as(true)),
        Effect.sleep(`${interval} millis`).pipe(Effect.as(false)),
      )
      const next = yield* input.source.revision(input.sessionID)
      if (woke || next > revision) {
        revision = Math.max(revision, next)
        const done = yield* scan(revision)
        if (done) return done
      }
      if (yield* input.isPaused) return { paused: true }
    }
  })
  // Own the Scope per invocation: forking into a caller scope without its own
  // Effect.scoped leaves addFinalizer without a Scope and never unsubscribes.
  const raced = input.signal
    ? Effect.raceFirst(loop, abortRace(input.signal, input.parentMessageID))
    : loop
  return Effect.scoped(raced)
}

/**
 * Production source: a typed, indexed replay of MessageUpdated events after the
 * admission cursor. Only that event type is fetched (event_aggregate_type_seq_idx),
 * payloads are canonically rehydrated fail-closed, and pages are bounded. No
 * PartUpdated/tool-output bodies are decoded on this path.
 */
export const makeLiveTurnCompletionSource = (
  events: EventV2.Interface,
  database: Database.Interface,
): TurnCompletionSource => {
  const typed = EventV2.versionedType(SessionV1.Event.MessageUpdated.type, 1)
  return {
    revision: (sessionID) =>
      Effect.gen(function* () {
        const row = yield* database.readDb
          .select({ seq: EventSequenceTable.seq })
          .from(EventSequenceTable)
          .where(eq(EventSequenceTable.aggregate_id, sessionID))
          .get()
          .pipe(Effect.orDie)
        return row?.seq ?? 0
      }),
    eventsAfter: (sessionID, after, until) =>
      Effect.gen(function* () {
        if (after >= until) return []
        const out: CompletionCandidate[] = []
        let cursor = after
        // No artificial page cap: cap-and-advance would silently skip a matching
        // completion past the cap and strand the waiter forever.
        while (cursor < until) {
          const rows = yield* database.readDb
            .select({ seq: EventTable.seq, data: EventTable.data })
            .from(EventTable)
            .where(and(
              eq(EventTable.aggregate_id, sessionID),
              eq(EventTable.type, typed),
              gt(EventTable.seq, cursor),
              lte(EventTable.seq, until),
            ))
            .orderBy(asc(EventTable.seq))
            .limit(256)
            .all()
            .pipe(Effect.orDie)
          if (rows.length === 0) break
          const hydrated = yield* EventV2.rehydrateEvents(database.readDb, sessionID, rows)
          for (const row of hydrated) {
            const info = asRecord(asRecord(row.data)?.info)
            const time = asRecord(info?.time)
            out.push({
              seq: row.seq,
              messageID: info?.id === undefined ? "" : String(info.id),
              parentMessageID: info?.parentID === undefined ? undefined : String(info.parentID),
              role: info?.role === undefined ? undefined : String(info.role),
              completed: time?.completed !== undefined,
              error: info?.error !== undefined,
            })
          }
          const next = rows[rows.length - 1]!.seq
          if (next <= cursor) break
          cursor = next
          if (rows.length < 256) break
        }
        return out
      }),
    subscribe: (sessionID, onWake) =>
      // Only MessageUpdated can complete a turn; PartUpdated token deltas must
      // not wake the waiter into a revision + SQL check.
      events.listenSessionType(SessionV1.Event.MessageUpdated, sessionID, () =>
        Effect.sync(() => onWake()),
      ),
  }
}
