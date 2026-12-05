import { pathKey } from "@/utils/path-key"

export type StartupSessionProject = {
  worktree: string
  expanded?: boolean
}

export type StartupSessionLoadPriority = "critical" | "background"

export type StartupSessionHydrationPhase = "foreground" | "background"

/**
 * The visible-surface plan. The foreground project owns the first critical
 * list request; the remaining projects are speculative until the owning
 * surface (the chat sidebar) is actually visible.
 *
 * `last` identifies the focused project. Expanded projects are preferred for
 * background ordering so a restored tree paints its opened groups first,
 * while the stable persisted order is retained for everything else.
 */
export function planStartupSessionHydration<T extends StartupSessionProject>(projects: readonly T[], last?: string) {
  if (projects.length === 0) return { foreground: undefined as T | undefined, background: [] as T[] }

  const lastKey = last ? pathKey(last) : undefined
  const foreground =
    (lastKey ? projects.find((project) => pathKey(project.worktree) === lastKey) : undefined) ??
    projects.find((project) => project.expanded) ??
    projects[0]
  const background = projects
    .filter((project) => project !== foreground)
    .map((project, index) => ({ project, index }))
    .sort((a, b) => Number(Boolean(b.project.expanded)) - Number(Boolean(a.project.expanded)) || a.index - b.index)
    .map((entry) => entry.project)

  return { foreground, background }
}

export type StartupChatSurfaceState = {
  panelOpened: boolean
  desktop: boolean
}

/**
 * The chat surface is only mounted (and therefore only worth hydrating) when
 * both the persisted panel intent and the desktop breakpoint agree. This is the
 * same contract as pages/layout-new.tsx `chatVisible = isDesktop() &&
 * layout.chats.opened()`.
 */
export function startupChatVisible(input: StartupChatSurfaceState) {
  return input.panelOpened && input.desktop
}

export type StartupSessionHydrationRunContext = {
  isVisible: () => boolean
  isCurrent: () => boolean
  /** Monotonic generation token; every scheduled resource is owned by this token. */
  token: number
}

export type StartupResourceScheduler = {
  frame: (cb: () => void) => number
  cancelFrame: (handle: number) => void
  idle: (cb: () => void, timeoutMs: number) => number
  cancelIdle: (handle: number) => void
  timeout: (cb: () => void, ms: number) => number
  cancelTimeout: (handle: number) => void
}

export const browserStartupResourceScheduler: StartupResourceScheduler = {
  frame: (cb) => requestAnimationFrame(cb),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
  idle: (cb, timeoutMs) =>
    typeof window.requestIdleCallback === "function"
      ? window.requestIdleCallback(cb, { timeout: timeoutMs })
      : window.setTimeout(cb, 0),
  cancelIdle: (handle) => {
    if (typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(handle)
    else window.clearTimeout(handle)
  },
  timeout: (cb, ms) => window.setTimeout(cb, ms),
  cancelTimeout: (handle) => window.clearTimeout(handle),
}

/**
 * A background-window wait that owns all of its frame/idle handles. Nothing is
 * held in a shared mutable slot: a released window cancels exactly its own
 * handles and settles exactly its own wait promise. `isCurrent()` is rechecked
 * at every async boundary so a stale generation never schedules new work.
 */
export function createStartupBackgroundWindow(input: {
  isVisible: () => boolean
  isCurrent: () => boolean
  scheduler: StartupResourceScheduler
  idleTimeoutMs?: number
}) {
  let frame: number | undefined
  let idle: number | undefined
  let finishWait: (() => void) | undefined
  let released = false

  const clearHandles = () => {
    if (frame !== undefined) {
      input.scheduler.cancelFrame(frame)
      frame = undefined
    }
    if (idle !== undefined) {
      input.scheduler.cancelIdle(idle)
      idle = undefined
    }
  }

  return {
    wait() {
      return new Promise<void>((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          finishWait = undefined
          resolve()
        }
        finishWait = finish
        if (released || !input.isCurrent() || !input.isVisible()) return finish()
        const schedule = () => {
          // Recheck after the frame/timer boundary: a resize in between must
          // not start an idle callback for a hidden surface.
          if (released || !input.isCurrent() || !input.isVisible()) return finish()
          idle = input.scheduler.idle(() => {
            idle = undefined
            finish()
          }, input.idleTimeoutMs ?? 900)
        }
        frame = input.scheduler.frame(() => {
          frame = undefined
          schedule()
        })
      })
    },
    cancel() {
      if (released) return
      released = true
      clearHandles()
      finishWait?.()
      finishWait = undefined
    },
  }
}

export type StartupChatLoadTarget = { worktree: string; projectID?: string }

/**
 * Canonical-chat foreground load guard. Every attempt and retry is owned by a
 * generation token; a stale failure callback, a resize, a project switch, or a
 * dispose cannot schedule a retry or call `load` for the wrong target. The
 * actual load is invoked after a microtask boundary, guarded again.
 */
export function createStartupChatLoadGuard(input: {
  isVisible: () => boolean
  currentTarget: () => StartupChatLoadTarget | undefined
  scheduler: Pick<StartupResourceScheduler, "timeout" | "cancelTimeout">
  load: (target: StartupChatLoadTarget & { attempt: number }) => Promise<unknown>
  retryDelayMs?: (attempt: number) => number
  maxAttempts?: number
}) {
  let epoch = 0
  let inFlight: { key: string; epoch: number } | undefined
  let retryHandle: number | undefined
  const maxAttempts = input.maxAttempts ?? 2

  const cancelRetry = () => {
    if (retryHandle !== undefined) {
      input.scheduler.cancelTimeout(retryHandle)
      retryHandle = undefined
    }
  }

  const runAttempt = (target: StartupChatLoadTarget, attempt: number, token: number) => {
    const key = pathKey(target.worktree)
    if (token !== epoch || !input.isVisible()) return
    if (inFlight?.key === key && inFlight.epoch === token) return
    inFlight = { key, epoch: token }
    void Promise.resolve()
      .then(() => {
        // Microtask boundary recheck before any transport call.
        if (token !== epoch || !input.isVisible()) return undefined
        const current = input.currentTarget()
        if (!current || pathKey(current.worktree) !== key || current.projectID !== target.projectID) return undefined
        return input.load({ ...target, attempt })
      })
      .then(
        () => {
          if (inFlight?.epoch === token) inFlight = undefined
        },
        () => {
          if (inFlight?.epoch === token) inFlight = undefined
          if (token !== epoch || attempt >= maxAttempts || !input.isVisible()) return
          cancelRetry()
          const handle = input.scheduler.timeout(() => {
            if (retryHandle === handle) retryHandle = undefined
            if (token !== epoch || !input.isVisible()) return
            const current = input.currentTarget()
            if (!current || pathKey(current.worktree) !== key || current.projectID !== target.projectID) return
            runAttempt(target, attempt + 1, token)
          }, input.retryDelayMs?.(attempt) ?? 250 * (attempt + 1))
          retryHandle = handle
        },
      )
  }

  return {
    start(target: StartupChatLoadTarget) {
      const token = ++epoch
      cancelRetry()
      runAttempt(target, 0, token)
      return token
    },
    invalidate() {
      epoch += 1
      cancelRetry()
      inFlight = undefined
    },
    dispose() {
      epoch += 1
      cancelRetry()
      inFlight = undefined
    },
    epoch: () => epoch,
  }
}

/**
 * Layout-level visibility/generation seam.
 *
 * The layout effect calls `request()` while the surface is visible and
 * `release()` when it stops being visible. `release()` invalidates the current
 * generation and runs the caller's cancellation hook, so a narrow resize or a
 * panel collapse abandons queued work without mutating persisted panel state.
 * A later `request()` is a fresh generation and resumes through the normal
 * cache/in-flight dedupe.
 */
export function createStartupSessionHydrationController(input: {
  isVisible: () => boolean
  isReady: () => boolean
  run: (context: StartupSessionHydrationRunContext) => Promise<unknown> | unknown
  /** Called with the generation whose resources must be settled. */
  onRelease?: (token: number) => void
}) {
  let generation = 0
  return {
    request() {
      const previous = generation
      const token = ++generation
      // Settle only the previous generation's owned resources. Generation 0 is
      // the initial vacant slot and owns nothing.
      if (previous > 0) input.onRelease?.(previous)
      if (!input.isReady() || !input.isVisible()) return undefined
      return Promise.resolve(
        input.run({
          isVisible: input.isVisible,
          token,
          isCurrent: () => token === generation && input.isVisible(),
        }),
      ).catch(() => undefined)
    },
    release() {
      const token = generation
      generation += 1
      input.onRelease?.(token)
    },
    generation: () => generation,
  }
}

export type StartupSessionHydrationResult = {
  foregroundStarted: boolean
  foregroundLoaded: boolean
  backgroundStarted: number
  backgroundLoaded: number
  abandoned: number
}

/**
 * Demand-driven startup list hydration for persisted projects.
 *
 * The chat sidebar is the only startup consumer of these project lists. When
 * it is collapsed, none of its rows or counts are visible, so the caller must
 * not start speculative work merely because a project is persisted. This
 * helper owns the ordering and abandonment contract once the caller decides
 * the surface is visible:
 *
 * - one foreground project loads at critical priority;
 * - background projects begin only after the foreground head start (and the
 *   caller's background-window wait) has settled;
 * - closing the surface stops claiming further background projects. Those
 *   never-started projects are reported through `onAbandon` exactly once so
 *   the abandoned work is explicit rather than silently dropped;
 * - requests already in flight are not cancelled here (the shared request
 *   layer owns transport lifetime), and `isLoaded` lets a later re-open skip
 *   projects whose metadata already reached the cache. `loadSessions` also
 *   coalesces in-flight and warm keys, so a re-open cannot duplicate network
 *   work for the same scope.
 */
export async function hydrateStartupSessionLists<T extends StartupSessionProject>(input: {
  foreground?: T
  background: readonly T[]
  /** Whether the owning surface is still visible. Checked before every new request. */
  isVisible: () => boolean
  /** Latest-run fence for rapid open/close/scope switches. Defaults to `isVisible`. */
  isCurrent?: () => boolean
  /** Skip a project whose list already reached the cache. */
  isLoaded?: (project: T) => boolean
  /** Canonical project identity for a project-scoped census, when known. */
  projectID?: (project: T) => string | undefined
  load: (
    project: T,
    options: { priority: StartupSessionLoadPriority; projectID?: string },
  ) => Promise<unknown>
  concurrency?: number
  headStartMs?: number
  /** Wait for the renderer's background window (module preload/idle) before speculative work. */
  beforeBackground?: () => Promise<unknown> | void
  /** Injectable timer used by the foreground head-start race. */
  wait?: (ms: number) => Promise<void>
  onAbandon?: (project: T, phase: StartupSessionHydrationPhase) => void
}): Promise<StartupSessionHydrationResult> {
  const result: StartupSessionHydrationResult = {
    foregroundStarted: false,
    foregroundLoaded: false,
    backgroundStarted: 0,
    backgroundLoaded: 0,
    abandoned: 0,
  }
  const current = () => (input.isCurrent ?? input.isVisible)()
  const loaded = (project: T) => input.isLoaded?.(project) === true
  const abandon = (project: T, phase: StartupSessionHydrationPhase) => {
    result.abandoned += 1
    input.onAbandon?.(project, phase)
  }
  const background = input.background.filter((project) => !loaded(project))

  const foreground = input.foreground && !loaded(input.foreground) ? input.foreground : undefined
  if (!current()) {
    if (foreground) abandon(foreground, "foreground")
    for (const project of background) abandon(project, "background")
    return result
  }

  const load = (project: T, priority: StartupSessionLoadPriority) => {
    const projectID = input.projectID?.(project) || undefined
    return Promise.resolve()
      .then(() => input.load(project, { priority, ...(projectID ? { projectID } : {}) }))
      .then(
        () => true,
        () => false,
      )
  }

  const foregroundLoad = foreground
    ? (() => {
        result.foregroundStarted = true
        return load(foreground, "critical").then((ok) => {
          result.foregroundLoaded = ok
        })
      })()
    : Promise.resolve()

  // The first visible project gets an uncontended head start. A slow/remote
  // foreground must never serialize all background hydration indefinitely.
  if (result.foregroundStarted) {
    const wait =
      input.wait ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          if (typeof window === "undefined") return resolve()
          window.setTimeout(resolve, ms)
        }))
    await Promise.race([foregroundLoad, wait(input.headStartMs ?? 120)])
  } else {
    await foregroundLoad
  }

  if (!current()) {
    await foregroundLoad
    for (const project of background) abandon(project, "background")
    return result
  }

  if (background.length === 0) {
    // The head-start race resolves as soon as either the foreground settles or
    // the bounded wait expires. The reported foreground outcome must still be
    // the authoritative settled result, even when background work began first.
    await foregroundLoad
    return result
  }

  await Promise.resolve(input.beforeBackground?.())
  if (!current()) {
    await foregroundLoad
    for (const project of background) abandon(project, "background")
    return result
  }

  const concurrency = Math.min(Math.max(1, input.concurrency ?? 2), background.length)
  let cursor = 0
  let stopped = false
  const worker = async () => {
    while (true) {
      if (stopped) return
      if (!current()) {
        stopped = true
        return
      }
      const index = cursor++
      const project = background[index]
      if (!project) return
      result.backgroundStarted += 1
      if (await load(project, "background")) result.backgroundLoaded += 1
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))

  if (stopped) {
    for (let index = cursor; index < background.length; index++) {
      const project = background[index]
      if (project) abandon(project, "background")
    }
  }

  await foregroundLoad
  return result
}
