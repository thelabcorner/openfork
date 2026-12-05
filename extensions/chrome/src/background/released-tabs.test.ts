import { describe, expect, test } from "bun:test"
import { ReleasedTabGuard, type TabGuardStorage } from "./released-tabs"

function fixture() {
  const data = new Map<string, unknown>()
  const storage: TabGuardStorage = {
    get: async (key) => key === null ? Object.fromEntries(data) : data.has(key) ? { [key]: data.get(key) } : {},
    set: async (items) => { for (const [key, value] of Object.entries(items)) data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
  return { data, storage }
}

describe("Chrome released-tab no-reclaim guard", () => {
  test("survives a fresh service-worker object using the same session storage", async () => {
    const { storage } = fixture()
    const before = new ReleasedTabGuard(storage)
    await before.mark(12)
    const newWorker = new ReleasedTabGuard(storage)
    expect(await newWorker.isBlocked(12)).toBe(true)
    expect(await newWorker.isBlocked(13)).toBe(false)
    await newWorker.clear(12)
    expect(await before.isBlocked(12)).toBe(false)
  })

  test("storage read errors fail closed instead of granting a reclaim", async () => {
    const broken = new ReleasedTabGuard({
      get: async () => { throw new Error("storage offline") },
      set: async () => undefined,
      remove: async () => undefined,
    })
    expect(await broken.isBlocked(12)).toBe(true)
  })

  test("overlapping release and explicit human reassignment serialize in invocation order", async () => {
    const { data } = fixture()
    let releaseWrite: (() => void) | undefined
    const guard = new ReleasedTabGuard({
      get: async (key) => key === null ? Object.fromEntries(data) : data.has(key) ? { [key]: data.get(key) } : {},
      set: async (values) => {
        if (values["openfork:human-release:12"] === true)
          await new Promise<void>((resolve) => { releaseWrite = resolve })
        for (const [key, value] of Object.entries(values)) data.set(key, value)
      },
      remove: async (key) => { data.delete(key) },
    })
    const released = guard.mark(12)
    const cleared = guard.clear(12)
    for (let i = 0; i < 50 && !releaseWrite; i++) await Bun.sleep(2)
    expect(releaseWrite).toBeDefined()
    releaseWrite!()
    await Promise.all([released, cleared])
    expect(await guard.isBlocked(12)).toBe(false)
  })
})

function persistentFixture() {
  const session = fixture()
  const local = fixture()
  return {
    session,
    local,
    guard: () => new ReleasedTabGuard(session.storage, local.storage),
    afterBrowserRestart: () => {
      session.data.clear()
      return new ReleasedTabGuard(session.storage, local.storage)
    },
  }
}

describe("Chrome cold-restart handoff provenance", () => {
  test("migrates unresolved session-only releases before the next full Chrome restart", async () => {
    const f = persistentFixture()
    f.session.data.set("openfork:human-release:12", true)
    f.session.data.set("unrelated:flag", true)
    const migrated = f.guard()
    expect(await migrated.isBlocked(12)).toBe(true)
    expect(await migrated.isBlocked(13)).toBe(false)
    expect(f.local.data.get("openfork:human-release:unresolved-v1")).toEqual([12])
    expect(await f.afterBrowserRestart().isBlocked(13)).toBe(true)
  })
  test("unresolved releases quarantine all tab IDs after full restart", async () => {
    const f = persistentFixture()
    const before = f.guard()
    expect(await before.isBlocked(12)).toBe(false)
    await before.mark(12)
    expect(await before.isBlocked(12)).toBe(true)
    expect(await before.isBlocked(13)).toBe(false)
    const after = f.afterBrowserRestart()
    // The restored tab may get a new ID; the old ID might be reused.
    expect(await after.isBlocked(12)).toBe(true)
    expect(await after.isBlocked(99)).toBe(true)
    expect(await after.isBlocked(13)).toBe(true)
    await after.assign(99)
    expect(await after.isBlocked(99)).toBe(false)
    expect(await after.isBlocked(12)).toBe(true)
    await after.mark(13)
    expect(f.local.data.get("openfork:human-release:unresolved-v1")).toEqual([12])
    await after.forget(99)
    expect(await after.isBlocked(99)).toBe(true)
    expect(await f.afterBrowserRestart().isBlocked(99)).toBe(true)
  })

  test("MV3 worker restart retains exact release; resolution clears journal before browser restart", async () => {
    const f = persistentFixture()
    await f.guard().mark(12)
    const newWorker = f.guard()
    expect(await newWorker.isBlocked(12)).toBe(true)
    expect(await newWorker.isBlocked(13)).toBe(false)
    await newWorker.assign(12)
    expect(await f.afterBrowserRestart().isBlocked(12)).toBe(false)
  })

  test("concurrent releases retain both tombstones after one is cleared", async () => {
    const f = persistentFixture()
    const guard = f.guard()
    await Promise.all([guard.mark(12), guard.mark(13)])
    await guard.assign(12)
    expect(await guard.isBlocked(12)).toBe(false)
    expect(await guard.isBlocked(13)).toBe(true)
    const rebooted = f.afterBrowserRestart()
    expect(await rebooted.isBlocked(12)).toBe(true)
    expect(await rebooted.isBlocked(13)).toBe(true)
  })

  test("durable write failure prevents reporting release completion", async () => {
    const f = persistentFixture()
    const broken = new ReleasedTabGuard(f.session.storage, {
      ...f.local.storage,
      set: async () => { throw new Error("disk full") },
    })
    await expect(broken.mark(12)).rejects.toThrow("disk full")
    expect(await broken.isBlocked(12)).toBe(false)
  })

  test("durable-first release survives crash before session flag is written", async () => {
    const f = persistentFixture()
    const broken = new ReleasedTabGuard({
      ...f.session.storage,
      set: async (values) => {
        if (values["openfork:human-release:12"] === true) throw new Error("worker killed")
        await f.session.storage.set(values)
      },
    }, f.local.storage)
    await expect(broken.mark(12)).rejects.toThrow("worker killed")
    expect(await broken.isBlocked(12)).toBe(true)
    expect(await f.afterBrowserRestart().isBlocked(99)).toBe(true)
  })

  test("failed durable cleanup cannot silently authorize a claim", async () => {
    const f = persistentFixture()
    const brokenLocal = {
      ...f.local.storage,
      remove: async () => { throw new Error("local cleanup failed") },
    }
    const guard = new ReleasedTabGuard(f.session.storage, brokenLocal)
    await guard.mark(12)
    await expect(guard.assign(12)).rejects.toThrow("local cleanup failed")
    expect(await guard.isBlocked(12)).toBe(true)
    expect(await f.afterBrowserRestart().isBlocked(99)).toBe(true)
  })

  test("corrupt or unreadable persistent journal fails closed", async () => {
    const f = persistentFixture()
    f.local.data.set("openfork:human-release:unresolved-v1", ["bad-id"])
    expect(await f.guard().isBlocked(12)).toBe(true)
    const broken = new ReleasedTabGuard(f.session.storage, {
      get: async () => { throw new Error("storage unavailable") },
      set: async () => undefined,
      remove: async () => undefined,
    })
    expect(await broken.isBlocked(12)).toBe(true)
  })
})
