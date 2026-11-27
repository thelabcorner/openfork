import { expect } from "bun:test"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { filesystem } from "@opencode-ai/core/effect/app-node-platform"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceLease } from "@/project/instance-lease"
import { InstanceStore } from "@/project/instance-store"
import { instanceStoreResidencyStats } from "@/project/instance-store-residency"
import { tmpdirScoped } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

let gateRun: Effect.Effect<void> = Effect.void
const controllableBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ gate: Effect.suspend(() => gateRun), warmup: Effect.void }),
)
const it = testEffect(
  LayerNode.compile(
    LayerNode.group([filesystem, FSUtil.node, InstanceStore.node, CrossSpawnSpawner.node]),
    [[InstanceStore.bootstrapNode, controllableBootstrap]],
  ),
)

const setGate = (run: Effect.Effect<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      gateRun = run
    }),
    () =>
      Effect.sync(() => {
        gateRun = Effect.void
      }),
  )

const waitForActive = (directory: string, count: number) =>
  pollWithTimeout(
    Effect.sync(() => (InstanceLease.active(directory) === count ? (true as const) : undefined)),
    `expected ${count} active lease(s) for ${directory}`,
  )

it.live("a caller interruption does not hide a still-booting load from teardown", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const before = InstanceLease.stats()
    const started = yield* Deferred.make<void>()
    const releaseGate = yield* Deferred.make<void>()
    yield* setGate(
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(releaseGate)
      }),
    )
    const directory = yield* tmpdirScoped()
    const load = yield* store.load({ directory }).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    expect(InstanceLease.active(directory)).toBe(1)

    // The caller goes away while the forked boot continues.
    yield* Fiber.interrupt(load)
    expect(InstanceLease.active(directory)).toBe(1)

    const dispose = yield* store.disposeDirectory(directory).pipe(Effect.forkScoped)
    yield* Deferred.succeed(releaseGate, undefined)
    yield* Fiber.join(dispose).pipe(Effect.timeout("5 seconds"))
    yield* pollWithTimeout(
      Effect.sync(() => (InstanceLease.active(directory) === 0 ? (true as const) : undefined)),
      "boot lease was not released after teardown",
    )
    expect(InstanceLease.stats().trackedDirectories).toBe(before.trackedDirectories)
    yield* store.disposeAll()
  }), 20_000)

it.live("reload during a gated boot fences once after the previous boot settles", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const before = InstanceLease.stats()
    const started = yield* Deferred.make<void>()
    const releaseGate = yield* Deferred.make<void>()
    yield* setGate(
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(releaseGate)
      }),
    )
    const directory = yield* tmpdirScoped()
    const reports: InstanceLease.InstanceLeaseFence[] = []
    const unsubscribe = InstanceLease.onFence((report) => reports.push(report))
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))

    const firstLoad = yield* store.load({ directory }).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    expect(InstanceLease.active(directory)).toBe(1)
    const reloadFiber = yield* store.reload({ directory }).pipe(Effect.forkScoped)
    yield* Deferred.succeed(releaseGate, undefined)

    const [first, reloaded] = yield* Effect.all([Fiber.join(firstLoad), Fiber.join(reloadFiber)], {
      concurrency: "unbounded",
    })
    expect(reloaded).not.toBe(first)
    expect(reports.filter((report) => report.directory === directory)).toHaveLength(1)
    expect(InstanceLease.active(directory)).toBe(0)
    expect(InstanceLease.stats().pinnedDirectories).toBe(before.pinnedDirectories + 1)
    yield* store.disposeAll()
    expect(InstanceLease.stats().trackedDirectories).toBe(before.trackedDirectories)
  }), 20_000)

it.live("dispose racing a reload converges without retaining keys", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const before = InstanceLease.stats()
    const started = yield* Deferred.make<void>()
    const releaseGate = yield* Deferred.make<void>()
    yield* setGate(
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(releaseGate)
      }),
    )
    const directory = yield* tmpdirScoped()
    const firstLoad = yield* store.load({ directory }).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    const reloadFiber = yield* store.reload({ directory }).pipe(Effect.forkScoped)
    const disposeFiber = yield* store.disposeDirectory(directory).pipe(Effect.forkScoped)
    yield* Deferred.succeed(releaseGate, undefined)
    yield* Effect.all([Fiber.join(firstLoad), Fiber.join(reloadFiber), Fiber.join(disposeFiber)], {
      concurrency: "unbounded",
    }).pipe(Effect.timeout("10 seconds"))
    expect(InstanceLease.active(directory)).toBe(0)
    // Whichever entry won the race, an explicit follow-up teardown must leave
    // no key or pin behind.
    yield* store.disposeDirectory(directory)
    expect(InstanceLease.stats().trackedDirectories).toBe(before.trackedDirectories)
    yield* store.disposeAll()
    expect(InstanceLease.stats().trackedDirectories).toBe(before.trackedDirectories)
  }), 20_000)

it.live("load owns a lease across the bootstrap gate and releases it on completion", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const before = InstanceLease.stats()
    const started = yield* Deferred.make<void>()
    const releaseGate = yield* Deferred.make<void>()
    yield* setGate(
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(releaseGate)
      }),
    )
    const directory = yield* tmpdirScoped()
    const load = yield* store.load({ directory }).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    expect(InstanceLease.active(directory)).toBe(1)
    expect(InstanceLease.stats().activeLeases).toBe(before.activeLeases + 1)
    yield* Deferred.succeed(releaseGate, undefined)
    yield* Fiber.join(load)
    expect(InstanceLease.active(directory)).toBe(0)
    expect(InstanceLease.stats().staleReleases).toBe(before.staleReleases)
    expect(InstanceLease.stats().pinnedDirectories).toBe(before.pinnedDirectories + 1)
    yield* store.disposeAll()
    expect(InstanceLease.stats().trackedDirectories).toBe(before.trackedDirectories)
  }), 20_000)

it.live("provide releases on success, typed failure, defect and interruption", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const directory = yield* tmpdirScoped()
    yield* store.provide({ directory }, Effect.succeed(1))
    expect(InstanceLease.active(directory)).toBe(0)

    yield* store.provide({ directory }, Effect.fail(new Error("typed failure"))).pipe(Effect.exit)
    expect(InstanceLease.active(directory)).toBe(0)

    yield* store.provide({ directory }, Effect.die(new Error("defect"))).pipe(Effect.exit)
    expect(InstanceLease.active(directory)).toBe(0)

    const hold = yield* Deferred.make<void>()
    const fiber = yield* store.provide({ directory }, Deferred.await(hold)).pipe(Effect.forkScoped)
    yield* waitForActive(directory, 1)
    yield* Fiber.interrupt(fiber)
    expect(InstanceLease.active(directory)).toBe(0)
    yield* store.disposeAll()
  }), 20_000)

it.live("scope interruption releases every active provide lease", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const directory = yield* tmpdirScoped()
    const before = InstanceLease.stats()
    const hold = yield* Deferred.make<void>()
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forEach(
          Array.from({ length: 3 }),
          () => store.provide({ directory }, Deferred.await(hold)).pipe(Effect.forkScoped),
          { concurrency: "unbounded" },
        )
        yield* waitForActive(directory, 3)
      }),
    )
    expect(InstanceLease.active(directory)).toBe(0)
    expect(InstanceLease.stats().activeLeases).toBe(before.activeLeases)
    yield* store.disposeAll()
    expect(InstanceLease.stats().trackedDirectories).toBe(before.trackedDirectories)
  }), 20_000)

it.live("explicit dispose proceeds under a live owner and reports the fenced generation", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const directory = yield* tmpdirScoped()
    const reports: InstanceLease.InstanceLeaseFence[] = []
    const unsubscribe = InstanceLease.onFence((report) => reports.push(report))
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))

    const before = InstanceLease.stats()
    const hold = yield* Deferred.make<void>()
    const fiber = yield* store.provide({ directory }, Deferred.await(hold)).pipe(Effect.forkScoped)
    yield* waitForActive(directory, 1)
    const generation = InstanceLease.generation(directory)

    // Must not block or wait for the owner. Existing explicit-teardown
    // behavior is preserved; only a typed observation is added.
    yield* store.disposeDirectory(directory).pipe(Effect.timeout("5 seconds"))
    const report = reports.find((item) => item.directory === directory && item.activeLeases === 1)
    expect(report).toBeDefined()
    expect(report!.generation).toBeGreaterThan(generation)
    expect(report!.kinds).toEqual({ provide: 1 })
    expect(InstanceLease.active(directory)).toBe(0)
    expect(InstanceLease.balance(directory, generation)).toBe(false)

    yield* Deferred.succeed(hold, undefined)
    yield* Fiber.join(fiber)
    const afterRelease = InstanceLease.stats()
    // The retired key may already be pruned (dispose removed the pin), so the
    // late release is rejected as unknown or stale. Either way it must not
    // decrement the current epoch.
    expect(afterRelease.staleReleases + afterRelease.unknownReleases).toBeGreaterThan(
      before.staleReleases + before.unknownReleases,
    )
    expect(InstanceLease.active(directory)).toBe(0)
    // dispose removed the cached entry and its pin, so the retired key was
    // dropped; balance denies an unknown generation.
    expect(InstanceLease.generation(directory)).toBe(0)
    expect(InstanceLease.balance(directory, report!.generation)).toBe(false)
    expect(InstanceLease.stats().trackedDirectories).toBe(before.trackedDirectories)

    // The next population creates a fresh generation and a new pin.
    yield* store.load({ directory })
    expect(InstanceLease.generation(directory)).toBeGreaterThan(report!.generation)
    expect(InstanceLease.balance(directory, InstanceLease.generation(directory))).toBe(true)
    yield* store.disposeAll()
    expect(InstanceLease.stats().trackedDirectories).toBe(before.trackedDirectories)
  }), 20_000)

it.live("reload fences the previous epoch and stale releases cannot decrement the new one", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const directory = yield* tmpdirScoped()
    const first = yield* store.load({ directory })
    const firstGeneration = InstanceLease.generation(directory)

    const reports: InstanceLease.InstanceLeaseFence[] = []
    const unsubscribe = InstanceLease.onFence((report) => reports.push(report))
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))

    const hold = yield* Deferred.make<void>()
    const oldOwner = yield* store.provide({ directory }, Deferred.await(hold)).pipe(Effect.forkScoped)
    yield* waitForActive(directory, 1)

    const reloaded = yield* store.reload({ directory })
    expect(reloaded).not.toBe(first)
    const fenceReport = reports.find((item) => item.directory === directory && item.activeLeases === 1)
    expect(fenceReport).toBeDefined()
    expect(fenceReport!.generation).toBeGreaterThan(firstGeneration)
    // The new population pins a fresh epoch after the retired key was pruned;
    // generations remain globally monotonic even without a retained key.
    const newGeneration = InstanceLease.generation(directory)
    expect(newGeneration).toBeGreaterThan(fenceReport!.generation)

    const newHold = yield* Deferred.make<void>()
    const newOwner = yield* store.provide({ directory }, Deferred.await(newHold)).pipe(Effect.forkScoped)
    yield* waitForActive(directory, 1)
    expect(InstanceLease.balance(directory, newGeneration)).toBe(false)

    yield* Deferred.succeed(hold, undefined)
    yield* Fiber.join(oldOwner)
    // The old release was stale: the new epoch's owner must remain counted.
    expect(InstanceLease.active(directory)).toBe(1)
    expect(InstanceLease.balance(directory, newGeneration)).toBe(false)

    yield* Deferred.succeed(newHold, undefined)
    yield* Fiber.join(newOwner)
    expect(InstanceLease.active(directory)).toBe(0)
    expect(InstanceLease.balance(directory, newGeneration)).toBe(true)
    yield* store.disposeAll()
  }), 20_000)

it.live("provide under repeated explicit dispose churn never leaks a false-zero owner", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const before = InstanceLease.stats()
    const directory = yield* tmpdirScoped()
    for (let index = 0; index < 25; index++) {
      yield* Effect.all(
        [
          store.provide({ directory }, Effect.void),
          store.disposeDirectory(directory),
        ],
        { concurrency: "unbounded" },
      )
      expect(InstanceLease.active(directory)).toBe(0)
    }
    yield* store.disposeAll()
    expect(InstanceLease.stats().activeLeases).toBe(before.activeLeases)
    expect(InstanceLease.stats().trackedDirectories).toBe(before.trackedDirectories)
  }), 30_000)

it.live("1/3/6 concurrent provides balance to zero only after every settlement", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    for (const owners of [1, 3, 6]) {
      const directory = yield* tmpdirScoped()
      const hold = yield* Deferred.make<void>()
      const fibers = yield* Effect.forEach(
        Array.from({ length: owners }),
        () => store.provide({ directory }, Deferred.await(hold)).pipe(Effect.forkScoped),
        { concurrency: "unbounded" },
      )
      yield* waitForActive(directory, owners)
      expect(InstanceLease.balance(directory, InstanceLease.generation(directory))).toBe(false)
      yield* Deferred.succeed(hold, undefined)
      yield* Effect.forEach(fibers, (fiber) => Fiber.join(fiber), { concurrency: "unbounded" })
      expect(InstanceLease.active(directory)).toBe(0)
      expect(InstanceLease.balance(directory, InstanceLease.generation(directory))).toBe(true)
      yield* store.disposeDirectory(directory)
    }
    yield* store.disposeAll()
  }), 30_000)

it.live("1/3/6 distinct locations retain one value and one owner slot each, then close to zero", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    for (const locations of [1, 3, 6]) {
      const baseline = instanceStoreResidencyStats()
      const leaseBaseline = InstanceLease.stats()
      const directories: string[] = []
      for (let index = 0; index < locations; index++) {
        const directory = yield* tmpdirScoped()
        directories.push(directory)
        yield* store.load({ directory })
      }
      expect(instanceStoreResidencyStats().cachedProjects).toBe(baseline.cachedProjects + locations)
      expect(InstanceLease.stats().activeLeases).toBe(0)
      expect(InstanceLease.stats().trackedDirectories).toBe(leaseBaseline.trackedDirectories + locations)

      const hold = yield* Deferred.make<void>()
      const fibers = yield* Effect.forEach(
        directories,
        (directory) => store.provide({ directory }, Deferred.await(hold)).pipe(Effect.forkScoped),
        { concurrency: "unbounded" },
      )
      yield* pollWithTimeout(
        Effect.sync(() => (InstanceLease.stats().activeLeases === locations ? (true as const) : undefined)),
        `expected exactly ${locations} active leases`,
      )
      for (const directory of directories) {
        expect(InstanceLease.balance(directory, InstanceLease.generation(directory))).toBe(false)
      }

      yield* Deferred.succeed(hold, undefined)
      yield* Effect.forEach(fibers, (fiber) => Fiber.join(fiber), { concurrency: "unbounded" })
      expect(InstanceLease.stats().activeLeases).toBe(0)
      for (const directory of directories) {
        expect(InstanceLease.balance(directory, InstanceLease.generation(directory))).toBe(true)
        yield* store.disposeDirectory(directory)
      }
      expect(instanceStoreResidencyStats().cachedProjects).toBe(baseline.cachedProjects)
      expect(InstanceLease.stats().trackedDirectories).toBe(leaseBaseline.trackedDirectories)
    }
    yield* store.disposeAll()
  }), 60_000)

it.live("100 distinct locations hold one lease per open and return to zero after disposeAll", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const beforeStore = instanceStoreResidencyStats()
    const beforeLease = InstanceLease.stats()
    let peak = beforeLease.activeLeases

    for (let index = 0; index < 100; index++) {
      const directory = yield* tmpdirScoped()
      yield* store.provide(
        { directory },
        Effect.sync(() => {
          peak = Math.max(peak, InstanceLease.stats().activeLeases)
        }),
      )
    }

    expect(peak).toBe(beforeLease.activeLeases + 1)
    expect(instanceStoreResidencyStats().cachedProjects).toBe(beforeStore.cachedProjects + 100)
    expect(InstanceLease.stats().activeLeases).toBe(beforeLease.activeLeases)
    expect(InstanceLease.stats().trackedDirectories).toBe(beforeLease.trackedDirectories + 100)
    expect(InstanceLease.stats().disposedWhileActive).toBe(beforeLease.disposedWhileActive)

    yield* store.disposeAll()
    expect(instanceStoreResidencyStats().cachedProjects).toBe(beforeStore.cachedProjects)
    expect(InstanceLease.stats().activeLeases).toBe(beforeLease.activeLeases)
    expect(InstanceLease.stats().trackedDirectories).toBe(beforeLease.trackedDirectories)
    expect(InstanceLease.stats().pinnedDirectories).toBe(beforeLease.pinnedDirectories)
    expect(InstanceLease.stats().staleReleases).toBe(beforeLease.staleReleases)
    expect(InstanceLease.stats().unknownReleases).toBe(beforeLease.unknownReleases)
  }), 60_000)
