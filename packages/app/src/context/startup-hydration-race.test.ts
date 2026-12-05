import { describe, expect, test } from "bun:test"
import {
  createStartupBackgroundWindow,
  createStartupChatLoadGuard,
  createStartupSessionHydrationController,
  type StartupResourceScheduler,
} from "./startup-session-hydration"

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** Deterministic scheduler that keeps raw callbacks even after cancel, so a
 * stale frame that was already queued at the browser level can be fired on
 * demand. This is exactly the race the coordinator reproduced. */
function fakeScheduler() {
  let next = 1
  const frames = new Map<number, () => void>()
  const idles = new Map<number, () => void>()
  const timeouts = new Map<number, () => void>()
  const created = { frame: [] as number[], idle: [] as number[], timeout: [] as number[] }
  const cancelled = { frame: [] as number[], idle: [] as number[], timeout: [] as number[] }
  const scheduler: StartupResourceScheduler = {
    frame: (cb) => {
      const h = next++
      frames.set(h, cb)
      created.frame.push(h)
      return h
    },
    cancelFrame: (h) => {
      cancelled.frame.push(h)
    },
    idle: (cb) => {
      const h = next++
      idles.set(h, cb)
      created.idle.push(h)
      return h
    },
    cancelIdle: (h) => {
      cancelled.idle.push(h)
    },
    timeout: (cb) => {
      const h = next++
      timeouts.set(h, cb)
      created.timeout.push(h)
      return h
    },
    cancelTimeout: (h) => {
      cancelled.timeout.push(h)
    },
  }
  return {
    scheduler,
    created,
    cancelled,
    fireFrame: (h: number) => frames.get(h)?.(),
    fireIdle: (h: number) => idles.get(h)?.(),
    fireTimeout: (h: number) => timeouts.get(h)?.(),
  }
}

describe("generation-owned background window (stale scheduler race)", () => {
  test("a stale module continuation never schedules a frame; release cancels only its own", async () => {
    const sched = fakeScheduler()
    const cancels = new Map<number, () => void>()
    let visible = true
    let moduleResolve!: () => void
    const modulePromise = new Promise<void>((resolve) => {
      moduleResolve = resolve
    })
    let moduleAwaits = 0

    const controller = createStartupSessionHydrationController({
      isVisible: () => visible,
      isReady: () => true,
      onRelease: (token) => {
        const cancel = cancels.get(token)
        if (cancel) {
          cancels.delete(token)
          cancel()
        }
      },
      run: async ({ isCurrent, isVisible, token }) => {
        if (isVisible()) {
          moduleAwaits += 1
          await modulePromise
        }
        // isCurrent recheck after the module await (the race boundary).
        if (!isCurrent()) return
        const win = createStartupBackgroundWindow({
          isVisible: () => visible,
          isCurrent,
          scheduler: sched.scheduler,
        })
        cancels.set(token, win.cancel)
        await win.wait()
      },
    })

    const a = controller.request() // A starts, awaits shared module
    visible = false
    controller.release() // close while A is pending
    visible = true
    const b = controller.request() // B starts, awaits the same module
    expect(moduleAwaits).toBe(2)

    moduleResolve() // both continuations resume
    await flush()
    await a
    // A is stale: it must not have created a frame. Only B owns one frame.
    expect(sched.created.frame).toHaveLength(1)
    const bFrame = sched.created.frame[0]!

    visible = false
    controller.release() // close B: cancel only B's frame
    expect(sched.cancelled.frame).toEqual([bFrame])

    // A browser frame that was already queued still fires; the released
    // window's own guard must refuse to schedule an idle callback while hidden.
    sched.fireFrame(bFrame)
    expect(sched.created.idle).toHaveLength(0)
    await b
  })

  test("two concurrent windows own independent handles; no shared-slot overwrite", async () => {
    const sched = fakeScheduler()
    let currentA = true
    let currentB = true
    const winA = createStartupBackgroundWindow({
      isVisible: () => true,
      isCurrent: () => currentA,
      scheduler: sched.scheduler,
    })
    const pA = winA.wait()
    const frameA = sched.created.frame[0]!
    const winB = createStartupBackgroundWindow({
      isVisible: () => true,
      isCurrent: () => currentB,
      scheduler: sched.scheduler,
    })
    const pB = winB.wait()
    const frameB = sched.created.frame[1]!
    expect(frameA).not.toBe(frameB)
    expect(sched.created.frame).toHaveLength(2)

    winA.cancel() // cancel A only
    expect(sched.cancelled.frame).toEqual([frameA])

    // A's already-queued frame fires while released: no idle for A.
    sched.fireFrame(frameA)
    expect(sched.created.idle).toHaveLength(0)
    // B's frame still schedules its own idle.
    sched.fireFrame(frameB)
    expect(sched.created.idle).toHaveLength(1)
    const idleB = sched.created.idle[0]!

    winB.cancel()
    expect(sched.cancelled.idle).toEqual([idleB])
    sched.fireIdle(idleB) // released window ignores late idle
    await Promise.all([pA, pB])
  })
})

describe("canonical chat load guard (retry race)", () => {
  test("a failed attempt retries once, then stops at maxAttempts", async () => {
    const sched = fakeScheduler()
    let visible = true
    let target: { worktree: string; projectID?: string } = { worktree: "/a", projectID: "pa" }
    const calls: Array<{ worktree: string; attempt: number }> = []
    let failures = 1
    const guard = createStartupChatLoadGuard({
      isVisible: () => visible,
      currentTarget: () => target,
      scheduler: sched.scheduler,
      load: async (t) => {
        calls.push({ worktree: t.worktree, attempt: t.attempt })
        if (failures-- > 0) throw new Error("transient")
      },
    })

    guard.start(target)
    await flush()
    expect(calls).toEqual([{ worktree: "/a", attempt: 0 }])
    expect(sched.created.timeout).toHaveLength(1)

    sched.fireTimeout(sched.created.timeout[0]!)
    await flush()
    expect(calls).toEqual([
      { worktree: "/a", attempt: 0 },
      { worktree: "/a", attempt: 1 },
    ])
    expect(sched.created.timeout).toHaveLength(1) // no further retry after success
  })

  test("a resize before the retry fires invalidates the stale callback", async () => {
    const sched = fakeScheduler()
    let visible = true
    const calls: string[] = []
    const guard = createStartupChatLoadGuard({
      isVisible: () => visible,
      currentTarget: () => ({ worktree: "/a", projectID: "pa" }),
      scheduler: sched.scheduler,
      load: async (t) => {
        calls.push(t.worktree)
        throw new Error("transient")
      },
    })

    guard.start({ worktree: "/a", projectID: "pa" })
    await flush()
    expect(calls).toEqual(["/a"])
    const retry = sched.created.timeout[0]!

    visible = false // narrow resize hides the chat surface
    guard.invalidate()
    sched.fireTimeout(retry) // stale callback fires anyway
    await flush()
    expect(calls).toEqual(["/a"]) // no second load
    expect(sched.cancelled.timeout).toContain(retry)
  })

  test("A -> B -> A project switch: only the latest generation's retry loads A", async () => {
    const sched = fakeScheduler()
    let visible = true
    let current: { worktree: string; projectID?: string } = { worktree: "/a", projectID: "pa" }
    const calls: Array<{ worktree: string; projectID?: string }> = []
    const guard = createStartupChatLoadGuard({
      isVisible: () => visible,
      currentTarget: () => current,
      scheduler: sched.scheduler,
      load: async (t) => {
        calls.push({ worktree: t.worktree, projectID: t.projectID })
        throw new Error("transient")
      },
    })

    guard.start({ worktree: "/a", projectID: "pa" })
    await flush()
    const retryA1 = sched.created.timeout[0]!

    current = { worktree: "/b", projectID: "pb" }
    guard.start({ worktree: "/b", projectID: "pb" })
    await flush()
    const retryB = sched.created.timeout[1]!

    current = { worktree: "/a", projectID: "pa" }
    guard.start({ worktree: "/a", projectID: "pa" })
    await flush()
    const retryA2 = sched.created.timeout[2]!

    // Fire the two stale retries: they must not call load.
    sched.fireTimeout(retryA1)
    sched.fireTimeout(retryB)
    await flush()
    expect(calls).toEqual([
      { worktree: "/a", projectID: "pa" },
      { worktree: "/b", projectID: "pb" },
      { worktree: "/a", projectID: "pa" },
    ])

    // The latest generation's retry loads the correct current target.
    sched.fireTimeout(retryA2)
    await flush()
    expect(calls.at(-1)).toEqual({ worktree: "/a", projectID: "pa" })
    expect(calls).toHaveLength(4)
  })

  test("dispose before the load microtask prevents any transport call", async () => {
    const sched = fakeScheduler()
    let loaded = 0
    const guard = createStartupChatLoadGuard({
      isVisible: () => true,
      currentTarget: () => ({ worktree: "/a" }),
      scheduler: sched.scheduler,
      load: async () => {
        loaded += 1
      },
    })
    guard.start({ worktree: "/a" })
    guard.dispose() // cleanup lands before the microtask boundary
    await flush()
    expect(loaded).toBe(0)
    expect(sched.created.timeout).toHaveLength(0)
  })
})

describe("controller generation ownership", () => {
  test("onRelease receives only the released token and stale isCurrent is fenced", async () => {
    const released: number[] = []
    const contexts: Array<{ token: number; isCurrent: () => boolean }> = []
    const controller = createStartupSessionHydrationController({
      isVisible: () => true,
      isReady: () => true,
      onRelease: (token) => released.push(token),
      run: (context) => {
        contexts.push(context)
        return Promise.resolve()
      },
    })
    await controller.request() // token 1
    controller.release() // releases token 1
    await controller.request() // token 2
    expect(released).toEqual([1, 2])
    expect(contexts.map((c) => c.token)).toEqual([1, 3])
    expect(contexts[0]!.isCurrent()).toBe(false)
    expect(contexts[1]!.isCurrent()).toBe(true)
  })
})
