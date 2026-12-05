/**
 * P6 SOURCE-ONLY bounded FIFO for one private OXP ledger domain.
 *
 * A single worker owns admission order. Callers are never allowed to wait
 * unboundedly for a SQLite connection permit merely to acquire a queue slot.
 * A canceled *queued* request never enters SQLite. After the worker starts,
 * cancellation/shutdown is an UNKNOWN commit outcome, never an invitation to
 * dispatch or retry a tool. The caller must use the read-only reconciler and
 * must not manufacture a successful original acknowledgment.
 *
 * Queue identity is the caller-reserved invocation ID. Concurrent duplicates
 * are refused; after a job retires, the durable invocation PK protects against
 * replay. The single cross-process writer owner remains OxpLedgerDatabase's
 * Flock lease; this in-process queue is not a distributed lock.
 *
 * NEVER wire to the installed host or route a lone OXP consumer to this
 * candidate. P5 external legacy exclusion and complete P6 routing are OPEN.
 */
export * as OxpLedgerAdmissionCoordinator from "./ledger-admission-coordinator"

import { Deferred, Effect, Exit, Queue } from "effect"
import { OxpLedgerCall } from "./ledger-call"
import { OxpLedgerDomain } from "./ledger-domain"

export class AdmissionQueueRejected extends Error {
  readonly _tag = "OXP_LEDGER_ADMISSION_QUEUE_REJECTED"
  constructor(readonly reason: string) {
    super("OXP ledger admission queue refused: " + reason)
    this.name = "AdmissionQueueRejected"
  }
}

export interface Options {
  /** 1..256 waiting entries, excluding the one actively committing. */
  readonly capacity?: number
  /** 1..120_000 milliseconds; stale queued jobs never begin admission. */
  readonly maxQueuedMs?: number
}
export interface Metrics {
  readonly capacity: number
  readonly queued: number
  readonly buffered: number
  readonly active: number
  readonly peakQueued: number
  readonly accepted: number
  readonly committed: number
  readonly failedOrUnknown: number
  readonly rejectedOverflow: number
  readonly rejectedDuplicate: number
  readonly cancelledBeforeStart: number
  readonly abandonedAfterStart: number
  readonly expiredBeforeStart: number
  readonly longestQueueMs: number
  readonly closed: boolean
}

type Job = {
  readonly prepared: OxpLedgerCall.Prepared
  readonly ready: Deferred.Deferred<OxpLedgerCall.Admitted, unknown>
  readonly enqueuedAt: number
  registered: boolean
  started: boolean
  cancelled: boolean
  abandoned: boolean
  done: boolean
}

// The HTTP reader and OXP host must share ONE coordinator when they share
// the same private ledger database. Using the physical service object (not
// an easily spread/copied domain wrapper) prevents a second local FIFO from
// silently bypassing the bounded single-worker guarantee.
const activeCoordinators = new WeakSet<object>()

export interface Interface {
  /** Only an ACKNOWLEDGED atomic-commit return can be an Admitted receipt. */
  readonly admit: (prepared: OxpLedgerCall.Prepared) => Effect.Effect<OxpLedgerCall.Admitted, unknown>
  /** No invocation IDs, request bodies, keys, file paths or secrets. */
  readonly metrics: () => Metrics
}

const validateInt = (value: number, min: number, max: number, name: string) => {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new AdmissionQueueRejected("invalid " + name + " policy")
  return value
}

export function make(domain: OxpLedgerDomain.Interface, options: Options = {}) {
  const capacity = validateInt(options.capacity ?? 64, 1, 256, "capacity")
  const maxQueuedMs = validateInt(options.maxQueuedMs ?? 15_000, 1, 120_000, "maxQueuedMs")
  return Effect.gen(function* () {
    yield* Effect.sync(() => {
      OxpLedgerDomain.requireLiveOwner(domain)
      if (!domain?.database) throw new AdmissionQueueRejected("a private OXP ledger database is required")
      if (activeCoordinators.has(domain.database)) {
        throw new AdmissionQueueRejected("one live FIFO owner already exists for this OXP ledger database")
      }
      activeCoordinators.add(domain.database)
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      activeCoordinators.delete(domain.database)
    }))
    const queue = yield* Queue.dropping<Job>(capacity)
    const known = new Map<string, Job>()
    let closed = false
    let queued = 0
    let active = 0
    let peakQueued = 0
    let accepted = 0
    let committed = 0
    let failedOrUnknown = 0
    let rejectedOverflow = 0
    let rejectedDuplicate = 0
    let cancelledBeforeStart = 0
    let abandonedAfterStart = 0
    let expiredBeforeStart = 0
    let longestQueueMs = 0

    const finish = (job: Job, result: Effect.Effect<OxpLedgerCall.Admitted, unknown>) => {
      job.done = true
      if (known.get(job.prepared.invocationID) === job) known.delete(job.prepared.invocationID)
      Deferred.doneUnsafe(job.ready, result)
    }

    const one = (job: Job) => Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Mark started before an interruptible operation; a canceled caller
        // can never assume the COMMIT did not happen once this point is past.
        if (closed || job.cancelled) {
          finish(job, Effect.fail(new AdmissionQueueRejected("cancelled before SQLite admission")))
          return
        }
        const waited = Math.max(0, performance.now() - job.enqueuedAt)
        longestQueueMs = Math.max(longestQueueMs, waited)
        if (waited > maxQueuedMs) {
          queued--
          expiredBeforeStart++
          finish(job, Effect.fail(new AdmissionQueueRejected("stale queued admission refused before SQLite")))
          return
        }
        queued--
        active = 1
        job.started = true
        const exit = yield* Effect.exit(restore(OxpLedgerCall.admit(domain, job.prepared)))
        active = 0
        if (Exit.isSuccess(exit)) {
          committed++
          // This value is an *original* ACK only if this job's caller is
          // still waiting. A canceled caller must not receive it later.
          finish(job, job.abandoned
            ? Effect.fail(new AdmissionQueueRejected("caller abandoned an uncertain admission"))
            : Effect.succeed(exit.value))
        } else {
          failedOrUnknown++
          finish(job, Effect.failCause(exit.cause))
        }
      }),
    )

    const worker = Effect.forever(Queue.take(queue).pipe(Effect.flatMap(one)))
    yield* Effect.forkScoped(worker)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true
        // Do not certify "not committed": an active job might have crossed
        // the SQLite COMMIT boundary without delivering its acknowledgment.
        for (const job of known.values()) {
          finish(job, Effect.fail(new AdmissionQueueRejected(
            job.started ? "owner closed during uncertain SQLite admission" : "owner closed before SQLite admission",
          )))
        }
        queued = 0
        active = 0
      }).pipe(Effect.flatMap(() => Queue.shutdown(queue))),
    )

    const metrics = (): Metrics => Object.freeze({
      capacity, queued, buffered: Queue.sizeUnsafe(queue), active,
      peakQueued, accepted, committed, failedOrUnknown,
      rejectedOverflow, rejectedDuplicate, cancelledBeforeStart,
      abandonedAfterStart, expiredBeforeStart, longestQueueMs, closed,
    })

    const admit = (prepared: OxpLedgerCall.Prepared) => {
      if (!prepared || typeof prepared.invocationID !== "string")
        return Effect.fail(new AdmissionQueueRejected("invalid caller-reserved invocation"))
      const job: Job = {
        prepared,
        ready: Deferred.makeUnsafe<OxpLedgerCall.Admitted, unknown>(),
        enqueuedAt: performance.now(),
        registered: false, started: false, cancelled: false, abandoned: false, done: false,
      }
      const retireBeforeStart = (expired: boolean) => {
        if (!job.registered || job.started || job.done || job.cancelled) return false
        job.abandoned = true
        job.cancelled = true
        if (known.get(prepared.invocationID) === job) known.delete(prepared.invocationID)
        queued--
        if (expired) expiredBeforeStart++
        else cancelledBeforeStart++
        return true
      }
      return Effect.gen(function* () {
        // Atomic synchronous registration: no unbounded offerer list and no
        // race between duplicate IDs, the full queue, or a closing scope.
        yield* Effect.sync(() => {
          if (closed) throw new AdmissionQueueRejected("domain owner is closed")
          if (known.has(prepared.invocationID)) {
            rejectedDuplicate++
            throw new AdmissionQueueRejected("reserved invocation already queued or admitting")
          }
          if (!Queue.offerUnsafe(queue, job)) {
            rejectedOverflow++
            throw new AdmissionQueueRejected("bounded admission queue full")
          }
          known.set(prepared.invocationID, job)
          job.registered = true
          queued++
          peakQueued = Math.max(peakQueued, queued)
          accepted++
        })
        // The time budget applies ONLY until this caller's SQL writer work
        // begins. Expire a stale *waiting* request even if the previous active
        // transaction never finishes. Once started, do not manufacture a
        // "known failed" outcome by timing out the SQLite COMMIT.
        const first = yield* Effect.race(
          // The racing branch itself MUST succeed even if the admission
          // fails: Effect.race chooses the first SUCCESS, so racing a raw
          // failing Deferred would incorrectly hold the caller until the
          // queue timer expired instead of returning the SQLite failure.
          Effect.exit(Deferred.await(job.ready))
            .pipe(Effect.map((exit) => ({ status: "finished" as const, exit }))),
          Effect.sleep(`${maxQueuedMs} millis`).pipe(Effect.as({ status: "deadline" as const })),
        )
        if (first.status === "finished") {
          if (Exit.isSuccess(first.exit)) return first.exit.value
          return yield* Effect.failCause(first.exit.cause)
        }
        if (retireBeforeStart(true)) {
          return yield* Effect.fail(new AdmissionQueueRejected("queue wait expired before SQLite admission"))
        }
        // The worker crossed the irreversible admission boundary; keep
        // waiting for its exact result, or let the host explicitly interrupt
        // this waiter (which is then treated as an UNKNOWN commit).
        return yield* Deferred.await(job.ready)
      }).pipe(
        Effect.onInterrupt(() => Effect.sync(() => {
          if (!job.registered || job.done || job.abandoned) return
          if (retireBeforeStart(false)) return
          job.abandoned = true
          abandonedAfterStart++
        })),
      )
    }
    return Object.freeze({ admit, metrics }) satisfies Interface
  })
}
