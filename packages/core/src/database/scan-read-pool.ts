import { Effect, Semaphore } from "effect"
import { boundedSqlitePermit } from "./sqlite-acquire-timeout"
import { ScanPriorityGate } from "./scan-priority-gate"

export type ScanReadOptions = {
  admissionTimeoutMs?: number
  /** Server-owned workload class, never derived from a client priority hint. */
  workload?: "session-history" | "context-recovery" | "control-inspection" | "analytics" | "interactive-timeline"
}

/**
 * Bound active work and lease a single exclusive reader for the *entire*
 * callback, including all of its SQL statements and read transaction.
 *
 * A semaphore limits active callbacks, while the per-slot reservation keeps
 * connection identities stable even when a callback fails or is interrupted.
 * The producer owns the reader lifetime; this helper never closes readers.
 */
export function makeLeasedReaderPool<Reader>(
  capacity: number,
  open: (slot: number) => Effect.Effect<Reader>,
  admissionTimeoutMs = 3_000,
  foregroundReserve = 0,
) {
  return Effect.gen(function* () {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 8)
      return yield* Effect.die(new Error("Reader pool capacity must be an integer from 1 to 8"))
    if (!Number.isSafeInteger(foregroundReserve) || foregroundReserve < 0 || foregroundReserve >= capacity)
      return yield* Effect.die(new Error("Reader pool foreground reserve must leave at least one bulk slot"))

    const admission = ScanPriorityGate.make(capacity)
    // Bulk admissions acquire this gate BEFORE the shared reader permit. They
    // cannot occupy the reserve. Foreground pages can use any idle reader;
    // no extra SQLite worker exists.
    const bulkAdmission = foregroundReserve > 0 ? yield* Semaphore.make(capacity - foregroundReserve) : undefined
    const slots: Array<{
      busy: boolean
      reader?: Reader
      owner?: { readonly fiberID: number; readonly acquiredAt: number; readonly workload: string }
    }> = Array.from({ length: capacity }, () => ({ busy: false }))
    const diagnostic = () => {
      const now = performance.now()
      const owners = slots.flatMap((slot, index) =>
        slot.owner
          ? [
              `slot=${index},fiber=${slot.owner.fiberID},leaseMs=${Math.round(now - slot.owner.acquiredAt)},workload=${slot.owner.workload}`,
            ]
          : [],
      )
      return ` scanPoolCapacity=${capacity} foregroundReserve=${foregroundReserve} busy=${slots.filter((slot) => slot.busy).length} holders=[${owners.join(";")}]`
    }

    const withLease = <A, E, R>(
      body: (reader: Reader) => Effect.Effect<A, E, R>,
      options?: ScanReadOptions,
    ): Effect.Effect<A, E, R> => Effect.suspend(() => {
      const requested = options?.admissionTimeoutMs ?? admissionTimeoutMs
      const timeoutMs = Number.isFinite(requested) ? Math.max(1, Math.min(300_000, Math.floor(requested))) : 30_000
      const deadline = performance.now() + timeoutMs
      const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()))
      // Mirror Semaphore.withPermits: only the wait and the body are
      // interruptible. Installing the release finalizer after a successful
      // acquisition is atomic. A cancelled queued HTTP read must not wait
      // for its entire admission deadline before its fiber can exit.
      const withGate = <B, F, S>(
        take: Effect.Effect<void>,
        release: Effect.Effect<void>,
        use: Effect.Effect<B, F, S>,
      ) =>
        Effect.uninterruptibleMask((restore) =>
          restore(Effect.suspend(() => boundedSqlitePermit(take, remaining(), diagnostic))).pipe(
            Effect.orDie,
            Effect.flatMap(() => restore(use).pipe(Effect.ensuring(release))),
          ),
        )
      // A timeline arriving after queued Session history gets the next
      // released slot, not a permanent reserved handle or a preemption.
      // History can still use an idle reserved slot while bulk analytics
      // holds the other connection.
      const shared = withGate(
        admission.take(options?.workload === "interactive-timeline"),
        admission.release,
        // Ordinary analytics fail admission promptly. Explicit high-priority
        // consumers (such as canonical agent history) may opt into a longer,
        // still-bounded wait without changing the default for background scans.
        // The deadline applies ONLY to acquiring a lease, never its callback.
          Effect.acquireUseRelease(
            Effect.withFiber((fiber) =>
              Effect.sync(() => {
                // Synchronous reservation is atomic in the Effect JS runtime.
                const index = slots.findIndex((slot) => !slot.busy)
                if (index < 0) throw new Error("Reader pool slot invariant violated")
                slots[index]!.busy = true
                slots[index]!.owner = {
                  fiberID: fiber.id,
                  acquiredAt: performance.now(),
                  workload: options?.workload ?? "unspecified",
                }
                return index
              }),
            ),
            (index) =>
              Effect.gen(function* () {
                const slot = slots[index]!
                const reader = slot.reader ?? (yield* open(index))
                // If opening fails/interruption occurs, this reservation is
                // released and the next call can retry. No broken reader is cached.
                slot.reader = reader
                return yield* body(reader)
              }),
            (index) =>
              Effect.sync(() => {
                slots[index]!.owner = undefined
                slots[index]!.busy = false
              }),
          ),
      )
      // Execution-critical canonical Session hydration must not be trapped
      // behind a long-running analytics callback while an actual SQLite reader
      // is idle. The default two-reader pool reserves ONE admission slot that
      // bulk scans cannot occupy. Session history and interactive timeline
      // pages can borrow any free reader; neither receives a dedicated handle
      // or bypasses the shared connection semaphore. Context recovery,
      // analytics, unspecified calls and arbitrary caller hints remain bulk.
      //
      // This prevents an observed 30-second-class *admission* head-of-line
      // wait with busy=1/capacity=2. It does NOT prove which native permit
      // owner stalled the installed ESPACK Session.
      const foreground = options?.workload === "interactive-timeline" ||
        options?.workload === "session-history"
      if (!bulkAdmission || foreground) return shared
      // One absolute deadline covers both gates. Cancellation, failed open and
      // callback failure release exactly the reservations actually acquired.
      return withGate(bulkAdmission.take(1), bulkAdmission.release(1), shared)
    })

    return { withLease }
  })
}
