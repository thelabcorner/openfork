import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import { classifySqliteError, SqlError } from "effect/unstable/sql/SqlError"
import { sqliteStatementClass } from "./sqlite-diagnostics"
import { sqliteQueryShape } from "./sqlite-query-shape"
import { sqliteFingerprint } from "./sqlite-query-forensics"
import { boundedSqlitePermit } from "./sqlite-acquire-timeout"
import { recordSqlitePermitWait, sqliteWorkerTimingEnabled } from "./sqlite-worker-timing"
import { SqlitePermitObservations } from "./sqlite-permit-observations"

/**
 * Connection-local contention diagnostics. A timed-out waiter cannot reveal
 * which transaction owns the permit without recording ownership at acquisition.
 * Never retain SQL text, bind values, Session IDs, or stack traces.
 *
 * Recording an active statement also distinguishes a blocked native SQL
 * operation from a transaction holding the connection while awaiting other
 * Effect work (the latter is a potential dependency cycle).
 */
export function makeSqlitePermitTracker(
  semaphore: Semaphore.Semaphore,
  timeoutMs?: number,
  lane = "unspecified",
  monitor?: {
    /** Test-only override. Production's one-watch-per-contention schedule is 1s, 5s, 30s. */
    firstWarningMs?: number
    /** Optional diagnostic sink; defaults to the Effect logger. */
    warn?: (snapshot: string) => Effect.Effect<void>
    /** Native worker activity read without IPC even if sqlite3_step is blocked. */
    worker?: () => string
    /** Override the slow-statement threshold for tests. Production defaults to 2 seconds. */
    slowWarningMs?: number
    /** Optional privacy-safe slow-statement diagnostic sink. */
    slowWarn?: (snapshot: string) => Effect.Effect<void>
  },
) {
  let waiting = 0
  let generation = 0
  let watching = false
  let statementGeneration = 0
  const recordWaitHistogram = sqliteWorkerTimingEnabled()
  // Bounded fingerprint-only cooldown: one pathological query can otherwise
  // flood production logs while many concurrent sessions run it.
  const slowReported = new Map<string, number>()
  const slowWarningMs = Math.max(1, Math.floor(monitor?.slowWarningMs ?? 2_000))
  const slowWarn = monitor?.slowWarn ?? ((snapshot: string) => Effect.logWarning("SQLite slow statement", snapshot))
  let owner: {
    generation: number
    fiberID: number
    acquiredAt: number
    permitWaitMs: number
    /** In insertion order: the oldest outstanding worker RPC is first. */
    inFlight: Map<number, { kind: string; startedAt: number; fingerprint: string; length: number; shape: string; origin: string }>
    lastStatement?: { kind: string; finishedAt: number; durationMs: number }
    statements: number
    /** Only ACKED BEGIN IMMEDIATE/EXCLUSIVE grants positive local WAL writer evidence. */
    writerState: SqlitePermitObservations.WriterState
    writerAcquiredAt?: number
  } | undefined

  // Capture the ACTUAL in-process connection owner for future OXP incident
  // attribution, without issuing SQL/worker IPC while the connection is
  // stalled. Only registered while owned or contended: released/closed
  // handles are not retained by this process-scoped diagnostic registry.
  let unwatch: (() => void) | undefined
  const observation = (): SqlitePermitObservations.Raw => {
    const now = performance.now()
    const active = owner?.inFlight.values().next().value
    let worker: string | undefined
    // A crashed/closing worker can make its diagnostic probe throw. Preserve
    // the actual in-process permit owner instead of dropping the entire
    // observation at precisely the failure boundary we need to diagnose.
    try { worker = monitor?.worker?.() } catch {}
    return {
      lane,
      ...(owner
        ? {
            ownerGeneration: owner.generation,
            ownerFiber: owner.fiberID,
            heldMs: now - owner.acquiredAt,
            permitWaitMs: owner.permitWaitMs,
            idleMs: !active && owner.lastStatement ? now - owner.lastStatement.finishedAt : 0,
            writerState: owner.writerState,
            writerHeldMs: owner.writerAcquiredAt === undefined ? 0 : now - owner.writerAcquiredAt,
          }
        : {}),
      pendingWaiters: waiting,
      sqlClass: active?.kind ?? "OTHER",
      sqlMs: active ? now - active.startedAt : 0,
      sqlFingerprint: active?.fingerprint,
      sqlOrigin: active?.origin,
      sqlInFlight: owner?.inFlight.size ?? 0,
      // The native worker returns only a fixed-size, already-sanitized
      // scalar stage. The observation module STILL allowlists its fields.
      worker,
    }
  }
  const updateObservation = () => {
    if (owner || waiting > 0) {
      if (!unwatch) unwatch = SqlitePermitObservations.register(observation)
    } else {
      unwatch?.()
      unwatch = undefined
    }
  }


  const diagnostic = () => {
    const now = performance.now()
    // The previous single-marker tracker could show the *newest* SELECT even
    // when a different older RPC had blocked its single-thread SQLite worker.
    const active = owner?.inFlight.values().next().value
    const heldMs = owner ? Math.max(0, Math.round(now - owner.acquiredAt)) : -1
    const sqlMs = active ? Math.max(0, Math.round(now - active.startedAt)) : -1
    const idleMs = active || !owner?.lastStatement ? -1 : Math.max(0, Math.round(now - owner.lastStatement.finishedAt))
    return ` [permit lane=${lane} owner=${owner?.generation ?? "unknown"} ownerFiber=${owner?.fiberID ?? "unknown"} heldMs=${heldMs} permitWaitMs=${Math.round(owner?.permitWaitMs ?? 0)} pending=${waiting} sql=${active?.kind ?? "idle"} sqlMs=${sqlMs} sqlHash=${active?.fingerprint ?? "none"} sqlLen=${active?.length ?? 0} sqlShape=${active?.shape ?? "none"} sqlOrigin=${active?.origin ?? "unknown"} sqlInFlight=${owner?.inFlight.size ?? 0} lastSql=${owner?.lastStatement?.kind ?? "none"} lastSqlMs=${owner?.lastStatement?.durationMs ?? -1} idleMs=${idleMs} statements=${owner?.statements ?? 0} writerState=${owner?.writerState ?? "none"} writerMs=${Math.round(owner?.writerAcquiredAt === undefined ? 0 : now - owner.writerAcquiredAt)}${monitor?.worker ? ` ${monitor.worker()}` : ""}]`
  }

  // An unbounded retained permit is otherwise silent for 30 seconds, after
  // which a cascade of unrelated SQL calls fails. Keep ONE detached watcher
  // per contended connection, not one timer/fiber per queued statement.
  // Neither an uncontended acquisition nor an ordinary completed query forks.
  const firstWarningMs = Math.max(1, Math.floor(monitor?.firstWarningMs ?? 1_000))
  const report = monitor?.warn ?? ((snapshot: string) => Effect.logWarning("SQLite connection permit contention", snapshot))
  const watchContention = () =>
    Effect.gen(function* () {
      // The older fixed-generation watcher STOPPED after the first owner
      // released its permit. If an already-queued waiter became the next
      // owner while other waiters remained blocked, no new take() was invoked
      // to re-arm the watcher. A real second 30s stall then went silent.
      //
      // Follow handoffs with the SAME one watcher, reset the warning sequence
      // per owner, and keep a bounded 30s heartbeat after the third milestone
      // so the actual current holder never disappears from diagnostics.
      // Check for an empty queue at most once per firstWarningMs so detached
      // monitors retire quickly after all waiters cancel or acquire.
      let trackedGeneration = -1
      let stage = 0
      let dueAt = performance.now()
      while (waiting > 0) {
        const currentGeneration = owner?.generation ?? -1
        if (currentGeneration !== trackedGeneration) {
          trackedGeneration = currentGeneration
          stage = 0
          dueAt = performance.now() + firstWarningMs
        }
        if (currentGeneration < 0) {
          yield* Effect.sleep(firstWarningMs)
          continue
        }
        const now = performance.now()
        if (now < dueAt) {
          yield* Effect.sleep(Math.max(1, Math.min(firstWarningMs, Math.ceil(dueAt - now))))
          continue
        }
        // The generation may change during scheduling; never attribute a
        // stalled successor's statement to its predecessor.
        if (!waiting || owner?.generation !== currentGeneration) continue
        yield* report(diagnostic()).pipe(Effect.catchCause(() => Effect.void))
        stage++
        const nextDelay = stage === 1 ? firstWarningMs * 4
          : stage === 2 ? firstWarningMs * 25
          : firstWarningMs * 30
        dueAt = performance.now() + nextDelay
      }
    }).pipe(Effect.ensuring(Effect.sync(() => { watching = false })))

  const take = Effect.withFiber((fiber) => Effect.suspend(() => {
    // A fiber cannot wait on its own single-connection permit. Fail the
    // reentrant request immediately so the enclosing transaction can unwind
    // and release its lock, instead of cascading 30-second timeouts.
    // Other fibers remain queued: they may be genuinely independent.
    if (owner?.fiberID === fiber.id) {
      return Effect.fail(new SqlError({
        reason: classifySqliteError(
          new Error("Reentrant SQLite connection permit acquisition"),
          { operation: "acquire", message: `SQLite connection already owned by current fiber; possible nested connection dependency${diagnostic()}` },
        ),
      }))
    }
    // Ownership diagnostics must remain truthful in the normal runtime.
    // Only the detailed histogram is opt-in, not the scalar wall time.
    const requestedAt = performance.now()
    waiting++
    updateObservation()
    const monitorStart = owner && !watching
      ? Effect.sync(() => {
          watching = true
        }).pipe(Effect.flatMap(() => watchContention().pipe(Effect.forkDetach)), Effect.asVoid)
      : Effect.void
    return monitorStart.pipe(Effect.andThen(boundedSqlitePermit(semaphore.take(1), timeoutMs, diagnostic)),
      Effect.tap(() => Effect.sync(() => {
        const acquiredAt = performance.now()
        const permitWaitMs = Math.max(0, acquiredAt - requestedAt)
        owner = { generation: ++generation, fiberID: fiber.id, acquiredAt, permitWaitMs, statements: 0, inFlight: new Map(), writerState: "none" }
        updateObservation()
        if (recordWaitHistogram) recordSqlitePermitWait(lane, permitWaitMs)
      })),
      Effect.ensuring(Effect.sync(() => { waiting--; updateObservation() })),
    )
  }))

  const release = Effect.sync(() => { owner = undefined; updateObservation() }).pipe(
    Effect.andThen(semaphore.release(1)),
  )

  const statement = (query: string, origin = "unknown") => {
    const held = owner
    if (!held) return (_acknowledged = false) => {}
    const id = ++statementGeneration
    const active = { kind: sqliteStatementClass(query), startedAt: performance.now(), fingerprint: sqliteFingerprint(query), length: query.length, shape: sqliteQueryShape(query), origin }
    held.inFlight.set(id, active)
    held.statements++
    // A successfully ACKED BEGIN IMMEDIATE/EXCLUSIVE is positive SQLite writer
    // ownership evidence. A pending BEGIN merely WAITING in a native worker is
    // NOT. Track the ownership on the connection permit's actual generation.
    // DEFERRED transactions and autocommit writes are deliberately not inferred.
    const immediate = /^\s*BEGIN\s+IMMEDIATE(?:\s+TRANSACTION)?\s*;?\s*$/i.test(query)
    const exclusive = /^\s*BEGIN\s+EXCLUSIVE(?:\s+TRANSACTION)?\s*;?\s*$/i.test(query)
    const terminal = /^\s*(?:COMMIT|END|ROLLBACK)(?:\s+TRANSACTION)?\s*;?\s*$/i.test(query)
    let completed = false
    return (acknowledged = false) => {
      if (completed) return
      completed = true
      const finishedAt = performance.now()
      if (acknowledged) {
        if (immediate || exclusive) {
          held.writerState = immediate ? "acked-immediate" : "acked-exclusive"
          held.writerAcquiredAt = finishedAt
        } else if (terminal) {
          // Only an ACKED COMMIT/ROLLBACK proves that the transaction ended.
          held.writerState = "none"
          held.writerAcquiredAt = undefined
        }
      } else if (terminal && held.writerState !== "none") {
        // The terminal SQL may have COMMITTED before its RPC ACK was lost.
        // Its physical lock status is now UNKNOWN. Never report it as
        // positively held, and never use this to authorize operation replay.
        held.writerState = "terminal-unknown"
      }
      if (held.inFlight.delete(id)) {
        const durationMs = Math.round(finishedAt - active.startedAt)
        held.lastStatement = { kind: active.kind, finishedAt, durationMs }
        if (durationMs >= slowWarningMs) {
          const last = slowReported.get(active.fingerprint)
          if (last === undefined || finishedAt - last >= 60_000) {
            slowReported.delete(active.fingerprint)
            slowReported.set(active.fingerprint, finishedAt)
            if (slowReported.size > 128) slowReported.delete(slowReported.keys().next().value!)
            // No SQL text, bind values or call-site stacks. A detached log
            // never delays native worker acknowledgement/permit release.
            void Effect.runFork(slowWarn(`lane=${lane} sql=${active.kind} sqlMs=${durationMs} permitWaitMs=${Math.round(held.permitWaitMs)} sqlHash=${active.fingerprint} sqlLen=${active.length} sqlShape=${active.shape} sqlOrigin=${active.origin}`))
          }
        }
      }
    }
  }

  return { take, release, statement }
}