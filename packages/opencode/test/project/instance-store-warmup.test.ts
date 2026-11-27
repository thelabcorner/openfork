import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstanceStore } from "@/project/instance-store"
import { instanceStoreResidencyStats } from "@/project/instance-store-residency"
import { testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(LayerNode.compile(CrossSpawnSpawner.node), testInstanceStoreLayer))

it.live("releases a completed per-project warmup fiber without discarding the reusable instance", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const store = yield* InstanceStore.Service
    const before = instanceStoreResidencyStats()
    const first = yield* store.load({ directory })
    yield* Effect.sleep("20 millis")
    const after = instanceStoreResidencyStats()
    expect(after.cachedProjects).toBe(before.cachedProjects + 1)
    expect(after.retainedWarmupFibers).toBe(before.retainedWarmupFibers)
    expect(yield* store.load({ directory })).toBe(first)
  }),
)

it.live("a load disposed immediately after ready cannot resurrect a retired warmup", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const store = yield* InstanceStore.Service
    const before = instanceStoreResidencyStats()
    yield* store.load({ directory })
    yield* store.disposeDirectory(directory)
    yield* Effect.sleep("20 millis")
    expect(instanceStoreResidencyStats()).toEqual(before)
  }),
)

it.live("completed warmups do not accumulate while retaining several reusable project contexts", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const before = instanceStoreResidencyStats()
    for (let i = 0; i < 6; i++) {
      const directory = yield* tmpdirScoped()
      yield* store.load({ directory })
      yield* Effect.sleep("20 millis")
      expect(instanceStoreResidencyStats().retainedWarmupFibers).toBe(before.retainedWarmupFibers)
    }
    expect(instanceStoreResidencyStats().cachedProjects).toBe(before.cachedProjects + 6)
    yield* store.disposeAll()
    expect(instanceStoreResidencyStats()).toEqual(before)
  }),
)