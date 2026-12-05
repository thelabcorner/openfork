import { Cause, Effect, Fiber, Queue, Scope } from "effect"

export interface ReviewWindow { readonly through: number }
export type ReviewResult =
  | { readonly kind: "reviewed"; readonly noop: boolean }
  | { readonly kind: "unavailable"; readonly retryable: boolean; readonly reason: string }

export interface Notice {
  readonly sequence: number
  readonly chars: number
  readonly semantic: boolean
  readonly priority: boolean
}

export interface SchedulerInput<W extends ReviewWindow> {
  readonly now?: () => number
  readonly snapshot: (after: number) => W | undefined
  readonly review: (window: W) => Effect.Effect<ReviewResult>
  readonly onUnavailable: (reason: string) => Effect.Effect<void>
}

interface Dirty {
  through: number
  firstAt: number
  chars: number
  semantic: boolean
  priority: boolean
}

const MIN_CADENCE_MS = 250
const MAX_AGE_MS = 1500
const NOOP_COOLDOWN_MS = 750
const RETRY_DELAY_MS = 500
const REVIEW_TIMEOUT_MS = 20_000
const SEMANTIC_CHARS = 48

/** One scoped reviewer, one coalesced wake, no await on the producer path. */
export function makeReviewScheduler<W extends ReviewWindow>(input: SchedulerInput<W>) {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope
    const wake = yield* Queue.bounded<void>(1)
    const now = input.now ?? (() => performance.now())
    let dirty: Dirty | undefined
    let notifiedThrough = 0
    let observedThrough = 0
    let reviewedThrough = 0
    let reviewing = false
    let closed = false
    let lastStarted = -Infinity
    let cooldownUntil = -Infinity

    const notify = (notice: Notice) => {
      if (closed || !Number.isSafeInteger(notice.sequence) || notice.sequence <= notifiedThrough) return
      notifiedThrough = notice.sequence
      const chars = Number.isFinite(notice.chars) ? Math.min(SEMANTIC_CHARS, Math.max(0, notice.chars)) : 0
      dirty = dirty
        ? {
            through: notice.sequence,
            firstAt: dirty.firstAt,
            chars: Math.min(SEMANTIC_CHARS, dirty.chars + chars),
            semantic: dirty.semantic || notice.semantic,
            priority: dirty.priority || notice.priority,
          }
        : { through: notice.sequence, firstAt: now(), chars, semantic: notice.semantic, priority: notice.priority }
      Queue.offerUnsafe(wake, undefined)
    }

    const review = (window: W) => Effect.suspend(() => input.review(window)).pipe(
      Effect.timeoutOrElse({
        duration: REVIEW_TIMEOUT_MS,
        orElse: () => Effect.succeed<ReviewResult>({ kind: "unavailable", retryable: true, reason: "review_timeout" }),
      }),
      Effect.catchCause(cause => Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.succeed<ReviewResult>({ kind: "unavailable", retryable: false, reason: "review_failed" })),
    )

    const loop = Effect.gen(function* () {
      while (!closed) {
        const pending = dirty
        if (!pending) {
          yield* Queue.take(wake)
          continue
        }
        const due = pending.priority ? now() : Math.min(
          pending.firstAt + MAX_AGE_MS,
          pending.semantic && pending.chars >= SEMANTIC_CHARS
            ? Math.max(lastStarted + MIN_CADENCE_MS, cooldownUntil)
            : Infinity,
        )
        const remaining = due - now()
        if (remaining > 0) {
          yield* Effect.raceFirst(Effect.sleep(Math.ceil(remaining)), Queue.take(wake))
          continue
        }
        dirty = undefined
        const window = input.snapshot(reviewedThrough)
        if (!window || !Number.isSafeInteger(window.through) ||
            window.through <= reviewedThrough || window.through > notifiedThrough) {
          yield* input.onUnavailable("review_window_unavailable")
          continue
        }
        if (window.through < pending.through) dirty = { ...pending, priority: false }
        observedThrough = Math.max(observedThrough, window.through)
        reviewing = true
        lastStarted = now()
        try {
          let result = yield* review(window)
          if (result.kind === "unavailable" && result.retryable && !closed) {
            yield* Effect.sleep(RETRY_DELAY_MS)
            if (closed) break
            lastStarted = now()
            result = yield* review(window)
          }
          if (closed) break
          if (result.kind === "reviewed") {
            reviewedThrough = window.through
            if (result.noop) cooldownUntil = now() + NOOP_COOLDOWN_MS
          } else {
            // A failed review is not evidence of reviewed coverage. A fresh
            // notice can retry later; never spin over the same failed window.
            if (dirty?.through === pending.through) dirty = undefined
            yield* input.onUnavailable(result.reason)
          }
        } finally {
          reviewing = false
        }
      }
    })

    const fiber = yield* Effect.forkIn(loop, scope, { startImmediately: true })
    const close = () => Effect.gen(function* () {
      closed = true
      dirty = undefined
      yield* Fiber.interrupt(fiber)
      reviewing = false
    })
    yield* Effect.addFinalizer(close)
    return {
      notify,
      status: () => ({ observedThrough, reviewedThrough, reviewing, closed }),
      close,
    }
  })
}
