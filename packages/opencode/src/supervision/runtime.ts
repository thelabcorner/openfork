import { Effect, Exit, Scope, Semaphore } from "effect"
import { Supervision } from "@opencode-ai/schema/supervision"
import { createObservationRelay } from "./observation-relay"
import { makeReviewScheduler, type ReviewResult, type ReviewWindow } from "./scheduler"

export interface PairRuntimeInput<W extends ReviewWindow> {
  readonly pair: Supervision.PairKey
  readonly review: (window: W) => Effect.Effect<ReviewResult>
  readonly snapshot: (after: number) => W | undefined
  readonly onUnavailable?: (reason: string) => Effect.Effect<void>
  readonly enabled?: boolean
}

export interface PairRuntime {
  readonly relay: () => ReturnType<typeof createObservationRelay>
  readonly notify: (notice: { readonly sequence: number; readonly chars: number; readonly semantic: boolean; readonly priority: boolean }) => void
  readonly status: () => {
    readonly pair: Supervision.PairKey
    readonly observedThrough: number
    readonly reviewedThrough: number
    readonly reviewing: boolean
    readonly closed: boolean
    readonly attached: boolean
  }
  /** Explicit disable tears down the entire pair, irrespective of attached holders. */
  readonly close: () => Effect.Effect<void>
}

const pairKeyOf = (pair: Supervision.PairKey) =>
  JSON.stringify([pair.workerSessionID, pair.supervisionID, pair.epoch])

type RuntimeRecord = PairRuntime & { refCount: number }
const owners = new Map<string, RuntimeRecord>()
// Constructors can yield while building a scoped review fiber. Serialize the
// initial owner reservation, not each provider delta or auditor review.
const admission = Semaphore.makeUnsafe(1)

/**
 * A holder represents an independently scoped consumer of a process-local
 * pair owner. The owner must outlive any one consumer, but not the last one.
 * Explicit close (user disable/Stop) is a global pair teardown.
 */
const hold = Effect.fnUntraced(function* (record: RuntimeRecord) {
  record.refCount++
  let released = false
  yield* Effect.addFinalizer(() => Effect.gen(function* () {
    if (released) return
    released = true
    record.refCount--
    if (record.refCount === 0) yield* record.close()
  }))
  return {
    relay: record.relay,
    notify: record.notify,
    status: record.status,
    close: record.close,
  } satisfies PairRuntime
})

/**
 * One process-local owner per supervised (worker, supervision, epoch).
 * The reviewer lives in its OWN scope: the first HTTP/direct consumer's
 * scope is not permitted to cancel a reviewer held by another consumer.
 * The final holder's release closes this scope and retires the relay.
 *
 * The owner is a lifecycle primitive, not a live-activation assertion.
 * Actual worker-attempt attachment and auditor provider dispatch require
 * the separate authenticated host runtime graph.
 */
export function makePairRuntime<W extends ReviewWindow>(input: PairRuntimeInput<W>) {
  return admission.withPermit(Effect.gen(function* () {
    const id = pairKeyOf(input.pair)
    const existing = owners.get(id)
    if (existing) {
      if (!existing.status().closed) return yield* hold(existing)
      // Never reattach to an owner whose shutdown has started.
      yield* existing.close()
    }

    const ownerScope = yield* Scope.make()
    const teardown = Semaphore.makeUnsafe(1)
    let closed = input.enabled === false
    let terminated = false
    let scheduler: {
      readonly notify: PairRuntime["notify"]
      readonly status: () => { readonly observedThrough: number; readonly reviewedThrough: number; readonly reviewing: boolean; readonly closed: boolean }
      readonly close: () => Effect.Effect<void>
    } | undefined
    const notifiedCursors = new Map<string, number>()
    const relay = createObservationRelay({
      enabled: !closed,
      notify: (items) => {
        if (closed || !scheduler) return
        for (const item of items) {
          const cursorKey = JSON.stringify([item.pair.supervisionID, item.pair.epoch])
          const after = notifiedCursors.get(cursorKey) ?? 0
          const window = relay.snapshot(item.pair, after)
          notifiedCursors.set(cursorKey, Math.max(after, window.throughSequence))
          const chars = Math.min(48, window.bytes)
          scheduler.notify({
            sequence: item.producedThrough,
            chars,
            semantic: window.events.length > 0,
            priority: item.reason === "control_overflow",
          })
        }
      },
    })
    scheduler = yield* makeReviewScheduler<W>({
      snapshot: input.snapshot,
      review: (window) => input.review(window).pipe(
        Effect.tap((result) => result.kind === "reviewed"
          ? Effect.sync(() => { relay.acknowledge(input.pair, { observedThrough: window.through, reviewedThrough: window.through }) })
          : Effect.void),
      ),
      onUnavailable: (reason) => input.onUnavailable ? input.onUnavailable(reason) : Effect.void,
    }).pipe(
      Effect.provideService(Scope.Scope, ownerScope),
      Effect.onError(() => Scope.close(ownerScope, Exit.void)),
    )
    if (closed) yield* scheduler.close()

    // Attachment truth cannot be fabricated from the durable pair or a watcher
    // registration. The authenticated host-attempt owner must add the real
    // attachment hook when SessionProcessor integration is completed.
    const notify: PairRuntime["notify"] = (notice) => {
      if (closed || !scheduler) return
      scheduler.notify(notice)
    }
    const status: PairRuntime["status"] = () => ({
      pair: input.pair,
      ...(scheduler ? scheduler.status() : { observedThrough: 0, reviewedThrough: 0, reviewing: false, closed: true }),
      closed,
      attached: false,
    })
    const close: PairRuntime["close"] = () => teardown.withPermit(Effect.gen(function* () {
      if (terminated) return
      terminated = true
      closed = true
      if (owners.get(id) === record) owners.delete(id)
      relay.closePair(input.pair)
      yield* (scheduler ? scheduler.close() : Effect.void).pipe(
        Effect.ensuring(Scope.close(ownerScope, Exit.void)),
      )
    }))
    const record: RuntimeRecord = { refCount: 0, relay: () => relay, notify, status, close }
    owners.set(id, record)
    return yield* hold(record)
  }))
}
