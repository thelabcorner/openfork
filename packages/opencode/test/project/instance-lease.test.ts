import { beforeEach, describe, expect, test } from "bun:test"
import { InstanceLease } from "@/project/instance-lease"

const DIR_A = "C:\\work\\alpha"
const DIR_B = "C:\\work\\beta"

beforeEach(() => {
  InstanceLease.resetForTests()
})

describe("InstanceLease generation fencing", () => {
  test("a pinned live instance keeps balance state while owners acquire and release", () => {
    const pin = InstanceLease.pin(DIR_A)
    const generation = InstanceLease.generation(DIR_A)
    const first = InstanceLease.acquire(DIR_A, "provide")
    const second = InstanceLease.acquire(DIR_A, "http")
    expect(InstanceLease.active(DIR_A)).toBe(2)
    expect(InstanceLease.balance(DIR_A, generation)).toBe(false)

    expect(InstanceLease.release(first)).toBe("released")
    expect(InstanceLease.release(second)).toBe("released")
    expect(InstanceLease.active(DIR_A)).toBe(0)
    expect(InstanceLease.balance(DIR_A, generation)).toBe(true)

    const stats = InstanceLease.stats()
    expect(stats).toEqual({
      trackedDirectories: 1,
      pinnedDirectories: 1,
      activeLeases: 0,
      fencedDirectories: 0,
      staleReleases: 0,
      unknownReleases: 0,
      staleAcquisitions: 0,
      disposedWhileActive: 0,
    })
    expect(JSON.stringify(stats)).not.toContain(DIR_A)

    expect(InstanceLease.unpin(pin)).toBe(true)
    expect(InstanceLease.stats().trackedDirectories).toBe(0)
    expect(InstanceLease.balance(DIR_A, generation)).toBe(false)
  })

  test("double release and fabricated handles are unknown and never decrement", () => {
    const lease = InstanceLease.acquire(DIR_A, "provide")
    expect(InstanceLease.release(lease)).toBe("released")
    expect(InstanceLease.release(lease)).toBe("unknown")

    const forged = Object.freeze({ directory: DIR_A, generation: InstanceLease.generation(DIR_A), kind: "provide" })
    expect(InstanceLease.release(forged as InstanceLease.InstanceLeaseHandle)).toBe("unknown")

    const stats = InstanceLease.stats()
    expect(stats.activeLeases).toBe(0)
    expect(stats.unknownReleases).toBe(2)
    expect(stats.staleReleases).toBe(0)
    expect(stats.trackedDirectories).toBe(0)
  })

  test("a stale-generation release never decrements a newer epoch", () => {
    const pin = InstanceLease.pin(DIR_A)
    const oldEpoch = InstanceLease.acquire(DIR_A, "provide")
    const oldGeneration = oldEpoch.generation

    const teardown = InstanceLease.fence(DIR_A)
    expect(teardown.generation).toBeGreaterThan(oldGeneration)
    expect(teardown.activeLeases).toBe(1)
    expect(teardown.kinds).toEqual({ provide: 1 })

    const newEpoch = InstanceLease.acquire(DIR_A, "provide")
    expect(newEpoch.generation).toBe(teardown.generation)
    expect(InstanceLease.release(oldEpoch)).toBe("stale")
    expect(InstanceLease.active(DIR_A)).toBe(1)
    expect(InstanceLease.balance(DIR_A, oldGeneration)).toBe(false)
    expect(InstanceLease.balance(DIR_A, newEpoch.generation)).toBe(false)

    expect(InstanceLease.release(newEpoch)).toBe("released")
    expect(InstanceLease.active(DIR_A)).toBe(0)
    expect(InstanceLease.balance(DIR_A, oldGeneration)).toBe(false)
    // The pin keeps the live generation/balance state available while the
    // loaded entry is still cached.
    expect(InstanceLease.balance(DIR_A, newEpoch.generation)).toBe(true)

    const stats = InstanceLease.stats()
    expect(stats.staleReleases).toBe(1)
    expect(stats.disposedWhileActive).toBe(1)
    expect(stats.fencedDirectories).toBe(1)
    expect(InstanceLease.unpin(pin)).toBe(true)
    expect(InstanceLease.stats().trackedDirectories).toBe(0)
  })

  test("a retired entry's unpin cannot remove a newer entry's pin", () => {
    const retiredPin = InstanceLease.pin(DIR_A)
    InstanceLease.fence(DIR_A)
    const currentPin = InstanceLease.pin(DIR_A)
    expect(InstanceLease.unpin(retiredPin)).toBe(true)
    expect(InstanceLease.stats().pinnedDirectories).toBe(1)
    expect(InstanceLease.stats().trackedDirectories).toBe(1)
    expect(InstanceLease.unpin(currentPin)).toBe(true)
    expect(InstanceLease.stats().trackedDirectories).toBe(0)
  })

  test("pruning a retired key cannot alias a recreated directory (ABA safety)", () => {
    const old = InstanceLease.acquire(DIR_A, "provide")
    const oldGeneration = old.generation
    InstanceLease.fence(DIR_A)
    // No pin and no active lease: the key is gone, not tombstoned.
    expect(InstanceLease.stats().trackedDirectories).toBe(0)
    expect(InstanceLease.generation(DIR_A)).toBe(0)

    const recreated = InstanceLease.acquire(DIR_A, "provide")
    expect(recreated.generation).toBeGreaterThan(oldGeneration)
    expect(InstanceLease.release(old)).toBe("stale")
    expect(InstanceLease.active(DIR_A)).toBe(1)
    expect(InstanceLease.release(recreated)).toBe("released")
    expect(InstanceLease.active(DIR_A)).toBe(0)
    expect(InstanceLease.stats().trackedDirectories).toBe(0)
  })

  test("fence reports typed kinds, notifies observers, and observer defects cannot derail teardown", () => {
    const seen: InstanceLease.InstanceLeaseFence[] = []
    const unsubscribe = InstanceLease.onFence((report) => {
      seen.push(report)
      throw new Error("observer defects must be contained")
    })
    const failing = InstanceLease.onFence(() => {
      throw new Error("second observer defect")
    })

    InstanceLease.acquire(DIR_A, "provide")
    InstanceLease.acquire(DIR_A, "http")
    const report = InstanceLease.fence(DIR_A)

    expect(report).toEqual({
      directory: DIR_A,
      generation: report.generation,
      activeLeases: 2,
      kinds: { provide: 1, http: 1 },
    })
    expect(seen).toHaveLength(1)
    expect(InstanceLease.active(DIR_A)).toBe(0)
    expect(InstanceLease.stats().trackedDirectories).toBe(0)

    unsubscribe()
    failing()
    InstanceLease.acquire(DIR_A, "provide")
    InstanceLease.fence(DIR_A)
    expect(seen).toHaveLength(1)
    expect(InstanceLease.stats().disposedWhileActive).toBe(2)
  })

  test("an idle fence is not reported as a live-owner disposal", () => {
    const lease = InstanceLease.acquire(DIR_A, "load")
    expect(InstanceLease.release(lease)).toBe("released")
    const report = InstanceLease.fence(DIR_A)
    expect(report.activeLeases).toBe(0)
    expect(InstanceLease.stats().disposedWhileActive).toBe(0)
  })

  test("a foreign directory's fence never revokes another directory's lease", () => {
    const pin = InstanceLease.pin(DIR_A)
    const lease = InstanceLease.acquire(DIR_A, "provide")
    const generation = lease.generation
    const foreign = InstanceLease.fence(DIR_B)
    expect(foreign.activeLeases).toBe(0)
    expect(InstanceLease.release(lease)).toBe("released")
    expect(InstanceLease.active(DIR_A)).toBe(0)
    expect(InstanceLease.balance(DIR_A, generation)).toBe(true)
    InstanceLease.unpin(pin)
  })

  test("1/3/6 concurrent owners balance to zero only after every release", () => {
    for (const owners of [1, 3, 6]) {
      InstanceLease.resetForTests()
      const pin = InstanceLease.pin(DIR_A)
      const generation = InstanceLease.generation(DIR_A)
      const handles = Array.from({ length: owners }, () => InstanceLease.acquire(DIR_A, "provide"))
      expect(InstanceLease.active(DIR_A)).toBe(owners)
      expect(InstanceLease.balance(DIR_A, generation)).toBe(false)
      for (const [index, handle] of handles.entries()) {
        expect(InstanceLease.release(handle)).toBe("released")
        expect(InstanceLease.balance(DIR_A, generation)).toBe(index === owners - 1)
      }
      expect(InstanceLease.active(DIR_A)).toBe(0)
      InstanceLease.unpin(pin)
    }
  })

  test("100 distinct locations churn to zero keys and zero live-owner disposals", () => {
    const directories = Array.from({ length: 100 }, (_, index) => `C:\\work\\location-${index}`)
    for (const directory of directories) {
      const lease = InstanceLease.acquire(directory, "provide")
      expect(InstanceLease.release(lease)).toBe("released")
    }
    expect(InstanceLease.stats()).toMatchObject({
      trackedDirectories: 0,
      activeLeases: 0,
      staleReleases: 0,
      unknownReleases: 0,
      disposedWhileActive: 0,
    })
    for (const directory of directories) {
      expect(InstanceLease.fence(directory).activeLeases).toBe(0)
    }
    expect(InstanceLease.stats()).toMatchObject({
      trackedDirectories: 0,
      activeLeases: 0,
      fencedDirectories: 100,
      disposedWhileActive: 0,
    })
  })

  test("1k/10k throwaway directories do not retain keys (bounded by live leases/pins)", () => {
    for (const total of [1_000, 10_000]) {
      InstanceLease.resetForTests()
      for (let index = 0; index < total; index++) {
        const directory = `C:\\work\\throwaway-${total}-${index}`
        const lease = InstanceLease.acquire(directory, "provide")
        InstanceLease.release(lease)
      }
      expect(InstanceLease.stats()).toMatchObject({
        trackedDirectories: 0,
        pinnedDirectories: 0,
        activeLeases: 0,
        disposedWhileActive: 0,
      })
    }
  })

  test("acquireAt refuses a retired generation without resurrecting a key", () => {
    const pin = InstanceLease.pin(DIR_A)
    const generation = InstanceLease.generation(DIR_A)
    const lease = InstanceLease.acquireAt(DIR_A, generation, "provide")
    expect(lease).toBeDefined()
    expect(InstanceLease.stats().staleAcquisitions).toBe(0)
    InstanceLease.fence(DIR_A)
    expect(InstanceLease.acquireAt(DIR_A, generation, "provide")).toBeUndefined()
    expect(InstanceLease.stats().staleAcquisitions).toBe(1)
    expect(InstanceLease.active(DIR_A)).toBe(0)
    // A missing state also denies; a stale acquisition cannot create a key.
    expect(InstanceLease.acquireAt(DIR_B, generation, "provide")).toBeUndefined()
    expect(InstanceLease.stats().trackedDirectories).toBe(1)
    expect(InstanceLease.stats().staleAcquisitions).toBe(2)
    InstanceLease.release(lease!)
    InstanceLease.unpin(pin)
    expect(InstanceLease.stats().trackedDirectories).toBe(0)
  })

  test("balance is never authorized for an unknown directory or generation", () => {
    expect(InstanceLease.balance(DIR_A, 1)).toBe(false)
    const pin = InstanceLease.pin(DIR_A)
    const lease = InstanceLease.acquire(DIR_A, "provide")
    expect(InstanceLease.balance(DIR_A, lease.generation + 1)).toBe(false)
    InstanceLease.release(lease)
    expect(InstanceLease.balance(DIR_A, lease.generation)).toBe(true)
    InstanceLease.unpin(pin)
    expect(InstanceLease.balance(DIR_A, lease.generation)).toBe(false)
  })
})
