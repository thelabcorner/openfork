/**
 * Reader admission only; this gate never owns or interrupts SQLite statements.
 *
 * Effect's ordinary Semaphore is FIFO. Once "session-history" was allowed to
 * borrow an idle reader alongside timeline pages, a queue of older 30-second
 * history hydrations could cause later small interactive pages to time out
 * on their admission budget. Allocate the NEXT released permit to an already
 * waiting interactive page, without interrupting/closing active readers or
 * starving normal work when no interactive page is queued.
 *
 * All state updates occur synchronously on the owning JS Effect scheduler.
 * A waiter whose cancellation races with grant explicitly transfers the
 * permit to the next waiter; it cannot leak a slot or over-release.
 */
export * as ScanPriorityGate from "./scan-priority-gate"

import { Deferred, Effect, Exit } from "effect"

type Ticket = {
  readonly ready: Deferred.Deferred<void>
  readonly interactive: boolean
  state: "waiting" | "granted" | "cancelled"
}

/** Scoped by the enclosing scan pool. Never shared across SQLite databases. */
export function make(capacity: number) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 8) {
    throw new Error("Reader priority gate capacity must be between 1 and 8")
  }
  let free = capacity
  const waiters: Ticket[] = []

  /** Directly transfer an owned permit, or return one to free capacity. */
  const handoff = (): Ticket | undefined => {
    const urgent = waiters.findIndex((ticket) => ticket.interactive)
    const index = urgent >= 0 ? urgent : 0
    const ticket = waiters.splice(index, 1)[0]
    if (!ticket) {
      if (free >= capacity) throw new Error("Reader priority permit released without owner")
      free++
      return undefined
    }
    ticket.state = "granted"
    return ticket
  }
  const wake = (ticket: Ticket | undefined): Effect.Effect<void> =>
    ticket ? Deferred.succeed(ticket.ready, undefined).pipe(Effect.asVoid) : Effect.void

  const take = (interactive: boolean): Effect.Effect<void> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>()
        const ticket: Ticket = { ready, interactive, state: "waiting" }
        // Register under the mask. No arbitrary Effect yield can create a
        // race between observing free capacity and enqueuing the waiter.
        const acquired = yield* Effect.sync(() => {
          if (free > 0 && waiters.length === 0) {
            free--
            ticket.state = "granted"
            return true
          }
          waiters.push(ticket)
          return false
        })
        if (acquired) return

        const awaited = yield* Effect.exit(restore(Deferred.await(ready)))
        if (Exit.isSuccess(awaited)) return

        // timeoutOption and Fiber.interrupt both interrupt the pending await.
        // If release() already reserved the permit for us, return it to the
        // queue *before* propagating interruption. Otherwise remove our own
        // waiter. Both cases are atomic under the uninterruptible mask.
        const next = yield* Effect.sync(() => {
          if (ticket.state === "waiting") {
            const index = waiters.indexOf(ticket)
            if (index !== -1) waiters.splice(index, 1)
            ticket.state = "cancelled"
            return undefined
          }
          if (ticket.state === "granted") {
            ticket.state = "cancelled"
            return handoff()
          }
          return undefined
        })
        yield* wake(next)
        return yield* Effect.failCause(awaited.cause)
      }),
    )

  const release = Effect.uninterruptible(
    Effect.gen(function* () {
      const next = yield* Effect.sync(handoff)
      yield* wake(next)
    }),
  )

  return { take, release }
}
