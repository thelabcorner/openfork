/**
 * Private, process-local ingress from the authoritative V1 SessionProcessor.
 * It never creates model requests, stores raw provider output, or claims that
 * an auditor actually reviewed a stream. Only the physical provider owner can
 * issue start/finished signals; observers must still validate the host's pair,
 * execution-generation, scope, and consent before exporting any evidence.
 */
export type SupervisionTapEvent =
  | { readonly kind: "text_delta"; readonly text: string; readonly partID: string }
  | { readonly kind: "reasoning_delta"; readonly reasoning: string; readonly partID: string }
  | { readonly kind: "part_boundary"; readonly partID: string }

export interface WorkerAttemptIdentity {
  readonly sessionID: string
  readonly assistantMessageID: string
  readonly attemptID: string
  readonly requestSentAt: number
  readonly summary?: boolean
}

export type WorkerAttemptSignal =
  | { readonly kind: "started"; readonly attempt: WorkerAttemptIdentity }
  | { readonly kind: "event"; readonly attempt: WorkerAttemptIdentity; readonly event: SupervisionTapEvent }
  | { readonly kind: "finished"; readonly attempt: WorkerAttemptIdentity }

type AttemptObserver = (signal: WorkerAttemptSignal) => void
type AttemptRecord = { readonly identity: WorkerAttemptIdentity; readonly finish: () => void }

const observers = new Map<string, Set<(event: SupervisionTapEvent) => void>>()
const attemptObservers = new Map<string, Set<AttemptObserver>>()
const activeAttempts = new Map<string, AttemptRecord>()

export function observeWorkerSession(
  sessionID: string,
  observer: (event: SupervisionTapEvent) => void,
): () => void {
  let set = observers.get(sessionID)
  if (!set) {
    set = new Set()
    observers.set(sessionID, set)
  }
  set.add(observer)
  return () => {
    const current = observers.get(sessionID)
    if (!current) return
    current.delete(observer)
    if (current.size === 0) observers.delete(sessionID)
  }
}

/**
 * Register before the next physical provider request. No retroactive replay:
 * registering during an already-running attempt observes the next start only.
 * The caller must be an internal host owner, never a provider-callable tool.
 */
export function observeWorkerAttempt(sessionID: string, observer: AttemptObserver): () => void {
  let set = attemptObservers.get(sessionID)
  if (!set) {
    set = new Set()
    attemptObservers.set(sessionID, set)
  }
  set.add(observer)
  return () => {
    const current = attemptObservers.get(sessionID)
    if (!current) return
    current.delete(observer)
    if (current.size === 0) attemptObservers.delete(sessionID)
  }
}

function notifyAttempt(sessionID: string, signal: WorkerAttemptSignal): void {
  const current = attemptObservers.get(sessionID)
  if (!current) return
  for (const observer of current) {
    try { observer(signal) } catch { /* Observation cannot fail provider execution. */ }
  }
}

/**
 * The callsite is inside runAttempt, immediately before consuming llm.stream.
 * A retry or replacement retires the previous physical attempt. Its stale
 * finally block cannot detach its successor or attach later deltas to itself.
 */
export function beginWorkerAttempt(identity: WorkerAttemptIdentity): { readonly finish: () => void } {
  const previous = activeAttempts.get(identity.sessionID)
  previous?.finish()
  let finished = false
  const attempt: WorkerAttemptIdentity = Object.freeze({ ...identity })
  const record: AttemptRecord = {
    identity: attempt,
    finish: () => {
      if (finished) return
      finished = true
      if (activeAttempts.get(identity.sessionID) === record) activeAttempts.delete(identity.sessionID)
      notifyAttempt(identity.sessionID, { kind: "finished", attempt })
    },
  }
  activeAttempts.set(identity.sessionID, record)
  notifyAttempt(identity.sessionID, { kind: "started", attempt })
  return { finish: record.finish }
}

export function tapWorkerSessionEvent(sessionID: string, event: SupervisionTapEvent): void {
  const set = observers.get(sessionID)
  if (set) {
    for (const observer of set) {
      try { observer(event) } catch { /* Best-effort observer only. */ }
    }
  }
  const attempt = activeAttempts.get(sessionID)
  if (attempt) notifyAttempt(sessionID, { kind: "event", attempt: attempt.identity, event })
}
