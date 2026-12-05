import { Cause, Deferred, Effect, Exit, Fiber, Semaphore } from "effect"
import { PromptRevisor } from "@opencode-ai/core/prompt-revisor"
import { RevisionDraft } from "@opencode-ai/core/revision-draft"
import { RevisionProgress } from "@opencode-ai/core/revision-progress"

/**
 * Connection-independent registry for in-flight Prompt Revisor runs.
 *
 * The revise HTTP request used to OWN the run: when a composer navigated away
 * (tab switch) its cleanup aborted the fetch, `NodeHttpServer` interrupted the
 * request fiber with `ClientAbort`, and the whole revision died with it —
 * before `RevisionDraft.put` could ever run, so the result was unrecoverable.
 *
 * `runDetached` now forks the run into the global fiber scope and lets the
 * request merely AWAIT a shared `Deferred`. Abandoning the request (tab switch,
 * reload, renderer crash) therefore abandons only the waiter:
 *
 * - success commits the artifact through the existing `RevisionDraft` mailbox
 *   (the commit itself is already `Effect.uninterruptible` in Core) and the
 *   next composer mount recovers it;
 * - failure is retained here for a bounded TTL so a returning client can still
 *   surface it instead of failing silently;
 * - explicit cancellation is a first-class operation (`cancel`) because a raw
 *   client abort no longer stops the run;
 * - an identical operation attaches to its existing in-flight run; distinct
 *   operations are serialized per target and supersede only before the commit
 *   boundary. Exact terminal receipts distinguish a lost response from a new run.
 *
 * Keys mirror the RevisionDraft locator (`kind` + `key`, process-unique for
 * every product UI target) so status/cancel/recover all address the same
 * identity without a workspace Instance.
 */

export const FAILURE_TTL_MS = 10 * 60_000
export const MAX_RECORDED_FAILURES = 64
export const CANCELLATION_TTL_MS = 10 * 60_000
export const MAX_RECORDED_CANCELLATIONS = 256

export type InterruptReason = "cancel" | "supersede"

export interface RunInput {
  readonly locator: RevisionDraft.Locator
  readonly sourceFingerprint: string
  /** Client-owned correlation id; only well-formed ids are retained (progress parity). */
  readonly operationID?: string
  readonly requestFingerprint?: string
}

/** Optional detach request; absent `locator` keeps legacy request-scoped semantics. */
export type DetachInput = Partial<RunInput>

interface RunEntry {
  readonly key: string
  readonly sourceFingerprint: string
  readonly operationID: string | undefined
  readonly requestFingerprint: string | undefined
  readonly startedAt: number
  readonly deferred: Deferred.Deferred<PromptRevisor.Result, PromptRevisor.UnavailableError>
  fiber: Fiber.Fiber<PromptRevisor.Result, PromptRevisor.UnavailableError> | undefined
  interrupt: InterruptReason | undefined
  committing: boolean
}

export interface RunHandle {
  readonly deferred: Deferred.Deferred<PromptRevisor.Result, PromptRevisor.UnavailableError>
}

export interface DetachedRun {
  /** Await this for the outcome of the run this request participates in. */
  readonly handle: RunHandle
  /** False when an identical in-flight run already existed; no new fiber is forked. */
  readonly created: boolean
  readonly interrupted?: () => boolean
  readonly beginCommit?: () => boolean
  readonly bindFiber: (
    fiber: Fiber.Fiber<PromptRevisor.Result, PromptRevisor.UnavailableError>,
  ) => Effect.Effect<void>
  readonly finish: (exit: Exit.Exit<PromptRevisor.Result, PromptRevisor.UnavailableError>) => Effect.Effect<void>
}

export type RevisionRunStatus =
  | {
      readonly state: "running"
      readonly sourceFingerprint: string
      readonly operationID?: string
      readonly startedAt: number
    }
  | {
      readonly state: "failed"
      readonly sourceFingerprint: string
      readonly message: string
      readonly at: number
    }
  | TerminalStatus

// Exact terminal receipts contain metadata only, not model-generated content.
type TerminalStatus =
  | { state: "completed"; sourceFingerprint: string; operationID: string; artifactID?: string; at: number }
  | { state: "cancelled"; sourceFingerprint: string; operationID: string; at: number }
  | { state: "failed"; sourceFingerprint: string; message: string; at: number; operationID?: string }
const terminals = new Map<string, TerminalStatus>()
const MAX_TERMINALS = 256
const lanes = new Map<string, { gate: ReturnType<typeof Semaphore.makeUnsafe>; refs: number }>()
function reserveLane(key: string) {
  let lane = lanes.get(key)
  if (!lane) {
    lane = { gate: Semaphore.makeUnsafe(1), refs: 0 }
    lanes.set(key, lane)
  }
  const current = lane
  current.refs++
  return {
    gate: current.gate,
    release() {
      if (--current.refs === 0 && lanes.get(key) === current) lanes.delete(key)
    },
  }
}

const runs = new Map<string, RunEntry>()
const failures = new Map<string, { readonly sourceFingerprint: string; readonly message: string; readonly at: number }>()
// An explicit Stop can beat the revise request through instance routing.
// Fence that exact operation, not the target or any subsequent generation.
const cancelledOperations = new Map<string, number>()

const locatorKey = (locator: RevisionDraft.Locator) => `${locator.kind}\0${locator.key}`
const cancellationKey = (key: string, operationID: string) => `${key}\0${operationID}`

function evictTerminals(now: number) {
  for (const [key, terminal] of terminals)
    if (now - terminal.at >= FAILURE_TTL_MS) terminals.delete(key)
  while (terminals.size > MAX_TERMINALS) {
    const oldest = terminals.keys().next()
    if (oldest.done) break
    terminals.delete(oldest.value)
  }
}

function rememberTerminal(entry: RunEntry, status: TerminalStatus) {
  if (!entry.operationID) return
  const key = cancellationKey(entry.key, entry.operationID)
  terminals.delete(key)
  terminals.set(key, { ...status, operationID: entry.operationID })
  evictTerminals(Date.now())
}

const evictCancellations = (now: number) => {
  for (const [key, at] of cancelledOperations) {
    if (now - at >= CANCELLATION_TTL_MS) cancelledOperations.delete(key)
  }
  while (cancelledOperations.size > MAX_RECORDED_CANCELLATIONS) {
    const oldest = cancelledOperations.keys().next()
    if (oldest.done) break
    cancelledOperations.delete(oldest.value)
  }
}

const rememberCancellation = (key: string, operationID: string) => {
  const now = Date.now()
  const id = cancellationKey(key, operationID)
  cancelledOperations.delete(id)
  cancelledOperations.set(id, now)
  evictCancellations(now)
}

const cancelledResult = () => ({ type: "cancelled" as const, tools: [] as readonly string[], rounds: 0 })

const supersededError = () =>
  new PromptRevisor.UnavailableError({ message: "Revision was superseded by a newer request before it could be committed" })

const evictFailures = (now: number) => {
  for (const [key, failure] of failures) {
    if (now - failure.at >= FAILURE_TTL_MS) failures.delete(key)
  }
  while (failures.size > MAX_RECORDED_FAILURES) {
    const oldest = failures.keys().next()
    if (oldest.done) break
    failures.delete(oldest.value)
  }
}

const recordFailure = (key: string, entry: RunEntry, message: string) => {
  const now = Date.now()
  evictFailures(now)
  failures.set(key, { sourceFingerprint: entry.sourceFingerprint, message, at: now })
}

/** Interrupting an entry already completes its Deferred, so this is idempotent. */
const requestInterrupt = Effect.fn("PromptRevisorRuns.requestInterrupt")(function* (
  entry: RunEntry,
  reason: InterruptReason,
) {
  entry.interrupt ??= reason
  if (runs.get(entry.key) === entry) runs.delete(entry.key)
  if (reason === "cancel") {
    if (entry.operationID) rememberTerminal(entry, { state: "cancelled", sourceFingerprint: entry.sourceFingerprint, operationID: entry.operationID, at: Date.now() })
    yield* Deferred.succeed(entry.deferred, cancelledResult())
  } else {
    rememberTerminal(entry, { state: "failed", sourceFingerprint: entry.sourceFingerprint, message: supersededError().message, at: Date.now() })
    yield* Deferred.fail(entry.deferred, supersededError())
  }
  const fiber = entry.fiber
  if (fiber) yield* Effect.forkDetach(Fiber.interrupt(fiber))
})

/**
 * Join or create the detached run for one RevisionDraft locator.
 *
 * Exact operation and request identity → attach to one shared run.
 * Distinct generation → supersede, unless the predecessor has already
 * crossed the final commit boundary. In that case reject the competing
 * admission instead of acknowledging cancellation of an accepted result.
 */
export const begin = Effect.fn("PromptRevisorRuns.begin")(function* (input: RunInput) {
  const key = locatorKey(input.locator)
  const now = Date.now()
  evictFailures(now)
  evictCancellations(now)
  evictTerminals(now)
  const operationID = RevisionProgress.normalizeOperationID(input.operationID)
  // Allocate before the lookup; publish a replacement without yielding.
  const deferred = yield* Deferred.make<PromptRevisor.Result, PromptRevisor.UnavailableError>()
  const terminal = operationID === undefined ? undefined : terminals.get(cancellationKey(key, operationID))
  if (terminal && terminal.state !== "cancelled") {
    return yield* new PromptRevisor.UnavailableError({ message: "Revision operation already settled; recover its result instead of resubmitting" })
  }
  if (terminal?.state === "cancelled" || (operationID !== undefined && cancelledOperations.has(cancellationKey(key, operationID)))) {
    yield* Deferred.succeed(deferred, cancelledResult())
    return {
      handle: { deferred },
      created: false,
      bindFiber: () => Effect.void,
      finish: () => Effect.void,
    }
  }
  const existing = runs.get(key)
  if (existing && existing.operationID === operationID && existing.sourceFingerprint === input.sourceFingerprint && existing.requestFingerprint === input.requestFingerprint) {
    return {
      handle: { deferred: existing.deferred },
      created: false,
      bindFiber: () => Effect.void,
      finish: () => Effect.void,
    }
  }
  if (existing && operationID !== undefined && existing.operationID === operationID)
    return yield* new PromptRevisor.UnavailableError({ message: "Revision operation ID was reused with different input" })
  if (existing?.committing)
    return yield* new PromptRevisor.UnavailableError({ message: "The previous revision is committing; retry after it settles" })
  if (existing) existing.interrupt = "supersede"
  const entry: RunEntry = {
    key,
    sourceFingerprint: input.sourceFingerprint,
    operationID,
    requestFingerprint: input.requestFingerprint,
    startedAt: Date.now(),
    deferred,
    fiber: undefined,
    interrupt: undefined,
    committing: false,
  }
  runs.set(key, entry)
  failures.delete(key)
  if (existing) yield* requestInterrupt(existing, "supersede")
  return {
    handle: { deferred: entry.deferred },
    created: true,
    interrupted: () => entry.interrupt !== undefined,
    beginCommit: () => {
      if (entry.interrupt !== undefined || runs.get(key) !== entry) return false
      entry.committing = true
      return true
    },
    bindFiber: (fiber: Fiber.Fiber<PromptRevisor.Result, PromptRevisor.UnavailableError>) =>
      Effect.gen(function* () {
        entry.fiber = fiber
        // A cancel/supersede may have arrived between begin and the fork.
        if (entry.interrupt !== undefined) yield* Effect.forkDetach(Fiber.interrupt(fiber))
      }),
    finish: (exit: Exit.Exit<PromptRevisor.Result, PromptRevisor.UnavailableError>) => finish(entry, exit),
  }
})

const finish = Effect.fn("PromptRevisorRuns.finish")(function* (
  entry: RunEntry,
  exit: Exit.Exit<PromptRevisor.Result, PromptRevisor.UnavailableError>,
) {
  if (runs.get(entry.key) === entry) runs.delete(entry.key)
  // cancel/supersede already settled the Deferred when they interrupted.
  if (entry.interrupt !== undefined) return
  if (exit._tag === "Success") {
    failures.delete(entry.key)
    if (entry.operationID) {
      const base = { sourceFingerprint: entry.sourceFingerprint, operationID: entry.operationID, at: Date.now() }
      rememberTerminal(entry, exit.value.type === "revision"
        ? { ...base, state: "completed", ...(exit.value.artifactID ? { artifactID: exit.value.artifactID } : {}) }
        : { ...base, state: "cancelled" })
    }
    yield* Deferred.succeed(entry.deferred, exit.value)
    return
  }
  const cause = exit.cause
  const message = Cause.hasInterrupts(cause)
    ? "Prompt revision was interrupted before it completed"
    : (() => {
        const error = Cause.squash(cause)
        return error instanceof Error ? error.message : String(error)
      })()
  recordFailure(entry.key, entry, message)
  rememberTerminal(entry, { state: "failed", sourceFingerprint: entry.sourceFingerprint, message, at: Date.now() })
  yield* Deferred.fail(entry.deferred, new PromptRevisor.UnavailableError({ message }))
})

/**
 * Run `effect` so its lifetime is owned by this registry instead of the HTTP
 * connection that happened to start it. Without a locator (internal callers
 * that do not participate in editor recovery) the effect keeps the original
 * request-scoped semantics: there would be no way to retrieve or cancel an
 * untracked run, so detaching it would only create zombies.
 */
export const runDetached = Effect.fn("PromptRevisorRuns.runDetached")(function* (
  input: DetachInput,
  work: Effect.Effect<PromptRevisor.Result, PromptRevisor.UnavailableError> |
    ((beginCommit: () => boolean) => Effect.Effect<PromptRevisor.Result, PromptRevisor.UnavailableError>),
) {
  const locator = input.locator
  const sourceFingerprint = input.sourceFingerprint
  if (locator === undefined || sourceFingerprint === undefined)
    return yield* (typeof work === "function" ? work(() => true) : work)
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const lane = reserveLane(locatorKey(locator))
      const run = yield* begin({
        locator,
        sourceFingerprint,
        ...(input.operationID === undefined ? {} : { operationID: input.operationID }),
        ...(input.requestFingerprint === undefined ? {} : { requestFingerprint: input.requestFingerprint }),
      }).pipe(Effect.onError(() => Effect.sync(lane.release)))
      // Registration, fork, and fiber binding are atomic with respect to
      // caller interruption: a client abort between `runs.set` and the fork
      // must not leave a zombie entry whose fiber never starts. Only the
      // waiter below is interruptible.
      if (!run.created) {
        lane.release()
        return yield* restore(Deferred.await(run.handle.deferred))
      }
      // The per-target lane prevents an interrupted predecessor's claim or
      // commit from racing its successor, without serializing other sessions.
      const fiber = yield* lane.gate.withPermit(
        Effect.suspend(() => run.interrupted?.() ? Effect.succeed(cancelledResult()) :
          typeof work === "function" ? work(run.beginCommit ?? (() => false)) : work),
      ).pipe(
        Effect.interruptible,
        Effect.onExit((exit) => run.finish(exit)),
        Effect.ensuring(Effect.sync(lane.release)),
        Effect.forkDetach,
      )
      yield* run.bindFiber(fiber)
      return yield* restore(Deferred.await(run.handle.deferred))
    }),
  )
})

export const status = Effect.fn("PromptRevisorRuns.status")(function* (locator: RevisionDraft.Locator, operationID?: string) {
  const key = locatorKey(locator)
  evictFailures(Date.now())
  evictTerminals(Date.now())
  if (operationID !== undefined) {
    const exact = RevisionProgress.normalizeOperationID(operationID)
    if (!exact) return undefined
    const terminal = terminals.get(cancellationKey(key, exact))
    if (terminal) return terminal
    if (runs.get(key)?.operationID !== exact) return undefined
  }
  const entry = runs.get(key)
  if (entry) {
    return {
      state: "running" as const,
      sourceFingerprint: entry.sourceFingerprint,
      ...(entry.operationID === undefined ? {} : { operationID: entry.operationID }),
      startedAt: entry.startedAt,
    }
  }
  const failure = failures.get(key)
  if (failure) {
    return {
      state: "failed" as const,
      sourceFingerprint: failure.sourceFingerprint,
      message: failure.message,
      at: failure.at,
    }
  }
  return undefined
})

export const cancel = Effect.fn("PromptRevisorRuns.cancel")(function* (input: {
  readonly locator: RevisionDraft.Locator
  /** When both sides know the correlation id, a mismatched cancel is refused. */
  readonly operationID?: string
}) {
  const key = locatorKey(input.locator)
  const entry = runs.get(key)
  const operationID = RevisionProgress.normalizeOperationID(input.operationID)
  if (input.operationID !== undefined && operationID === undefined) return false
  evictTerminals(Date.now())
  if (entry?.committing && (operationID === undefined || operationID === entry.operationID)) return false
  if (operationID !== undefined) {
    const terminal = terminals.get(cancellationKey(key, operationID))
    if (terminal) return terminal.state === "cancelled"
    rememberCancellation(key, operationID)
  }
  // With a correlation ID, an absent run is still a successful pre-admission
  // cancellation fence. A locator-only legacy Stop cannot reserve a future run.
  if (!entry) return operationID !== undefined
  if (operationID !== undefined && entry.operationID !== operationID) return false
  yield* requestInterrupt(entry, "cancel")
  return true
})

export * as PromptRevisorRuns from "./run-registry"
