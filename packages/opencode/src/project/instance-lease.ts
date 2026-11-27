/**
 * Generation-fenced per-directory owner leases for `InstanceStore` lifetimes.
 *
 * This module is passive accounting only:
 *
 * - `acquire` never blocks instance teardown and never gates route admission.
 * - `fence` advances the directory generation, snapshots the owners that were
 *   active at teardown, and notifies observers. It never waits for them.
 * - `release` is total and idempotent. A handle from an earlier generation, or
 *   a handle released twice, can never decrement a newer generation.
 * - `balance` is the future "safe to reclaim" predicate. No production caller
 *   uses it to authorize eviction; there is no TTL/LRU/idle timer here.
 *
 * Residency is bounded by live instances, not history:
 *
 * - `pin` is called by `InstanceStore` when a loaded context stays cached.
 * - `unpin` is called when that entry is removed.
 * - Directory keys exist only while at least one owner lease is outstanding or
 *   at least one pin is held. `release`/`unpin`/`fence` delete an idle key.
 * - Generations come from one process-global monotonic clock, so a recycled
 *   directory never reuses a retired generation even though its key was freed.
 *
 * Stats are scalar. The only directory strings retained are the keys of live
 * states; stats never read `InstanceStore`, `InstanceState`, service values or
 * instance contexts.
 */

export type InstanceLeaseKind =
  | "load"
  | "provide"
  | "http"
  | "session"
  | "subagent"
  | "oxp"
  | "ofxp"
  | "acp"
  | "scheduled"
  | "background"
  | "watcher"
  | "worktree"
  | "cli"
  | "test"

export interface InstanceLeaseHandle {
  readonly directory: string
  readonly generation: number
  readonly kind: InstanceLeaseKind
}

export interface InstanceLeasePin {
  readonly directory: string
  readonly generation: number
}

export interface InstanceLeaseFence {
  readonly directory: string
  readonly generation: number
  readonly activeLeases: number
  readonly kinds: Readonly<Partial<Record<InstanceLeaseKind, number>>>
}

export interface InstanceLeaseStats {
  /** Live directory states: outstanding leases and/or held pins. */
  readonly trackedDirectories: number
  /** Directories with at least one cached-instance pin. */
  readonly pinnedDirectories: number
  /** Active leases across all live directory states. */
  readonly activeLeases: number
  /** Number of teardown fences performed (dispose/reload epochs). */
  readonly fencedDirectories: number
  /** Releases rejected because their generation is no longer current. */
  readonly staleReleases: number
  /** Releases of unknown or already-released handles (double release/forgery). */
  readonly unknownReleases: number
  /** Acquisitions refused because the requested generation is no longer current. */
  readonly staleAcquisitions: number
  /** Fences that observed one or more active owners at teardown. */
  readonly disposedWhileActive: number
}

export type InstanceLeaseRelease = "released" | "stale" | "unknown"

interface DirectoryState {
  generation: number
  leases: Map<InstanceLeaseHandle, InstanceLeaseKind>
  kinds: Map<InstanceLeaseKind, number>
  pins: Set<InstanceLeasePin>
}

const directories = new Map<string, DirectoryState>()
const observers = new Set<(report: InstanceLeaseFence) => void>()

let generationClock = 0
let fencedDirectories = 0
let staleReleases = 0
let unknownReleases = 0
let staleAcquisitions = 0
let disposedWhileActive = 0

const nextGeneration = () => {
  generationClock += 1
  return generationClock
}

function directoryState(directory: string): DirectoryState {
  const existing = directories.get(directory)
  if (existing) return existing
  const state: DirectoryState = { generation: nextGeneration(), leases: new Map(), kinds: new Map(), pins: new Set() }
  directories.set(directory, state)
  return state
}

function dropIfIdle(directory: string, state: DirectoryState) {
  if (state.leases.size === 0 && state.pins.size === 0) directories.delete(directory)
}

function snapshot(directory: string, generation: number, state: DirectoryState | undefined): InstanceLeaseFence {
  const kinds: Partial<Record<InstanceLeaseKind, number>> = {}
  if (state) for (const [kind, count] of state.kinds) kinds[kind] = count
  return {
    directory,
    generation,
    activeLeases: state?.leases.size ?? 0,
    kinds,
  }
}

/** Subscribe to typed teardown observations. Returns an idempotent unsubscribe. */
export function onFence(observer: (report: InstanceLeaseFence) => void) {
  observers.add(observer)
  return () => {
    observers.delete(observer)
  }
}

/**
 * Acquire one owner lease for `directory` in its current generation.
 *
 * Handles are object-identity tokens: a fabricated object is not accepted by
 * `release`, and a released handle is forgotten.
 */
export function acquire(directory: string, kind: InstanceLeaseKind = "provide"): InstanceLeaseHandle {
  return acquireIn(directory, directoryState(directory), kind)
}

function acquireIn(directory: string, state: DirectoryState, kind: InstanceLeaseKind): InstanceLeaseHandle {
  const handle: InstanceLeaseHandle = Object.freeze({
    directory,
    generation: state.generation,
    kind,
  })
  state.leases.set(handle, kind)
  state.kinds.set(kind, (state.kinds.get(kind) ?? 0) + 1)
  return handle
}

/**
 * Acquire only in an exact generation. Used by `provide` after `load` so a
 * retired context can never be counted as an owner of a newer instance. A
 * missing or retired generation denies and is counted as a stale acquisition.
 */
export function acquireAt(
  directory: string,
  expectedGeneration: number,
  kind: InstanceLeaseKind = "provide",
): InstanceLeaseHandle | undefined {
  const state = directories.get(directory)
  if (!state || state.generation !== expectedGeneration) {
    staleAcquisitions += 1
    return undefined
  }
  return acquireIn(directory, state, kind)
}

/**
 * Release one lease. Never fails.
 *
 * A generation mismatch is rejected before handle lookup so a stale release
 * can never touch the current epoch's counts. An unknown or double release is
 * counted and ignored. The directory key is dropped once no lease or pin
 * remains, so release cannot leak registry history.
 */
export function release(handle: InstanceLeaseHandle): InstanceLeaseRelease {
  const state = directories.get(handle.directory)
  if (!state) {
    unknownReleases += 1
    return "unknown"
  }
  if (state.generation !== handle.generation) {
    staleReleases += 1
    return "stale"
  }
  if (!state.leases.delete(handle)) {
    unknownReleases += 1
    return "unknown"
  }
  const remaining = (state.kinds.get(handle.kind) ?? 1) - 1
  if (remaining <= 0) state.kinds.delete(handle.kind)
  else state.kinds.set(handle.kind, remaining)
  dropIfIdle(handle.directory, state)
  return "released"
}

/**
 * Pin the current generation while `InstanceStore` keeps a loaded context
 * cached. A pin is not an owner lease: it keeps generation/balance state
 * available for an idle-but-live instance and is released on entry removal.
 */
export function pin(directory: string): InstanceLeasePin {
  const state = directoryState(directory)
  const pin: InstanceLeasePin = Object.freeze({ directory, generation: state.generation })
  state.pins.add(pin)
  return pin
}

/**
 * Release a cached-instance pin. Pin objects are unique per entry, so deleting
 * the exact pin cannot remove a newer entry's pin even if the generation has
 * advanced. The key is dropped when no lease or pin remains.
 */
export function unpin(pin: InstanceLeasePin): boolean {
  const state = directories.get(pin.directory)
  if (!state || !state.pins.delete(pin)) return false
  dropIfIdle(pin.directory, state)
  return true
}

/**
 * Fence one directory at teardown: advance its generation, snapshot the owners
 * that were active, then detach them. The teardown itself is never delayed or
 * blocked. Observers run synchronously and cannot affect teardown.
 *
 * Detached handles can never decrement a newer generation. An idle director
 * key is dropped immediately, so teardown history does not accumulate.
 */
export function fence(directory: string): InstanceLeaseFence {
  const existing = directories.get(directory)
  const generation = nextGeneration()
  fencedDirectories += 1
  const report = snapshot(directory, generation, existing)
  if (report.activeLeases > 0) disposedWhileActive += 1
  if (existing) {
    existing.generation = generation
    existing.leases.clear()
    existing.kinds.clear()
    dropIfIdle(directory, existing)
  }
  for (const observer of [...observers]) {
    try {
      observer(report)
    } catch {
      // Observation is diagnostic, never authoritative.
    }
  }
  return report
}

/** Active current-generation owner count for the directory. O(1). */
export function active(directory: string): number {
  return directories.get(directory)?.leases.size ?? 0
}

/** Current generation, or 0 when the directory has no live state. */
export function generation(directory: string): number {
  return directories.get(directory)?.generation ?? 0
}

/**
 * Future teardown authorization predicate: true only when a live state exists
 * in the expected generation and no owner lease is active in it. Unknown
 * directories/generations deny. No production caller currently uses this to
 * authorize reclamation.
 */
export function balance(directory: string, expectedGeneration: number): boolean {
  const state = directories.get(directory)
  if (!state) return false
  return state.generation === expectedGeneration && state.leases.size === 0
}

/** Scalar-only aggregate. Never returns paths, contexts or service values. */
export function stats(): InstanceLeaseStats {
  let activeLeases = 0
  let pinnedDirectories = 0
  for (const state of directories.values()) {
    activeLeases += state.leases.size
    if (state.pins.size > 0) pinnedDirectories += 1
  }
  return {
    trackedDirectories: directories.size,
    pinnedDirectories,
    activeLeases,
    fencedDirectories,
    staleReleases,
    unknownReleases,
    staleAcquisitions,
    disposedWhileActive,
  }
}

/**
 * Test-only registry reset. Production teardown must use `fence`; clearing the
 * registry erases live accounting and is not an eviction path.
 */
export function resetForTests() {
  directories.clear()
  observers.clear()
  generationClock = 0
  fencedDirectories = 0
  staleReleases = 0
  unknownReleases = 0
  staleAcquisitions = 0
  disposedWhileActive = 0
}

export * as InstanceLease from "./instance-lease"
