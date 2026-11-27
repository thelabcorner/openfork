import { expect } from "bun:test"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { filesystem } from "@opencode-ai/core/effect/app-node-platform"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Layer } from "effect"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { instanceStoreResidencyStats } from "@/project/instance-store-residency"
import { tmpdirScoped } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

let warmupRun: Effect.Effect<void> = Effect.void
const controllableBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ gate: Effect.void, warmup: Effect.suspend(() => warmupRun) }),
)
const it = testEffect(
  LayerNode.compile(
    LayerNode.group([filesystem, FSUtil.node, InstanceStore.node, CrossSpawnSpawner.node]),
    [[InstanceStore.bootstrapNode, controllableBootstrap]],
  ),
)

const setWarmup = (run: Effect.Effect<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      warmupRun = run
    }),
    () =>
      Effect.sync(() => {
        warmupRun = Effect.void
      }),
  )

it.live("100 sequential project opens retain 100 instances until explicit disposal", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const before = instanceStoreResidencyStats()
    const contexts = []
    for (let i = 0; i < 100; i++) {
      const directory = yield* tmpdirScoped()
      contexts.push(yield* store.load({ directory }))
    }
    const after = instanceStoreResidencyStats()
    expect(after.cachedProjects).toBe(before.cachedProjects + 100)
    expect(new Set(contexts.map((ctx) => ctx.directory)).size).toBe(100)
    yield* store.disposeAll()
    expect(instanceStoreResidencyStats()).toEqual(before)
  }), 30_000)

it.live("a completed load is visible while its warmup fiber is still gated", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const store = yield* InstanceStore.Service
    const before = instanceStoreResidencyStats()
    yield* setWarmup(
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
      }),
    )
    const directory = yield* tmpdirScoped()
    const ctx = yield* store.load({ directory })
    yield* Deferred.await(started)
    expect(instanceStoreResidencyStats().cachedProjects).toBe(before.cachedProjects + 1)
    expect(instanceStoreResidencyStats().retainedWarmupFibers).toBe(before.retainedWarmupFibers + 1)
    yield* Deferred.succeed(release, undefined)
    yield* pollWithTimeout(
      Effect.sync(() => {
        const stats = instanceStoreResidencyStats()
        return stats.retainedWarmupFibers === before.retainedWarmupFibers ? (true as const) : undefined
      }),
      "warmup fiber was not released",
    )
    expect(yield* store.load({ directory })).toBe(ctx)
    yield* store.disposeDirectory(directory)
    expect(instanceStoreResidencyStats()).toEqual(before)
  }), 20_000)

it.live("disposing mid-warmup cancels the owner fiber without stalling teardown", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const store = yield* InstanceStore.Service
    const before = instanceStoreResidencyStats()
    yield* setWarmup(
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
      }),
    )
    const directory = yield* tmpdirScoped()
    const first = yield* store.load({ directory })
    yield* Deferred.await(started)
    expect(instanceStoreResidencyStats().retainedWarmupFibers).toBe(before.retainedWarmupFibers + 1)
    yield* store.disposeDirectory(directory).pipe(Effect.timeout("5 seconds"))
    yield* Deferred.succeed(release, undefined).pipe(Effect.ignore)
    expect(instanceStoreResidencyStats()).toEqual(before)
    const second = yield* store.load({ directory })
    expect(second).not.toBe(first)
    yield* store.disposeDirectory(directory)
    expect(instanceStoreResidencyStats()).toEqual(before)
  }), 20_000)

it.live("a foreign-directory owner lease is never revoked by another directory's disposal", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const before = instanceStoreResidencyStats()
    const first = yield* tmpdirScoped()
    const second = yield* tmpdirScoped()
    const ctxFirst = yield* store.load({ directory: first })
    const ctxSecond = yield* store.load({ directory: second })
    expect(instanceStoreResidencyStats().cachedProjects).toBe(before.cachedProjects + 2)
    yield* store.disposeDirectory(first)
    expect(yield* store.load({ directory: second })).toBe(ctxSecond)
    expect(instanceStoreResidencyStats().cachedProjects).toBe(before.cachedProjects + 1)
    yield* store.disposeDirectory(second)
    expect(instanceStoreResidencyStats()).toEqual(before)
    const reloaded = yield* store.load({ directory: first })
    expect(reloaded).not.toBe(ctxFirst)
    yield* store.disposeDirectory(first)
    expect(instanceStoreResidencyStats()).toEqual(before)
  }), 20_000)
