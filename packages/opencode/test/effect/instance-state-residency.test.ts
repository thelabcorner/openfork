import { expect } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { instanceStateResidencyStats } from "@/project/instance-state-residency"
import { disposeAllInstancesEffect, provideInstanceEffect, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(LayerNode.compile(CrossSpawnSpawner.node), testInstanceStoreLayer))

const access = <A, E>(state: InstanceState.InstanceState<A, E>, dir: string) =>
  InstanceState.get(state).pipe(provideInstanceEffect(dir))

it.live("InstanceState residency counters follow per-directory values and reset with the owner scope", () =>
  Effect.gen(function* () {
    const before = instanceStateResidencyStats()
    yield* Effect.scoped(
      Effect.gen(function* () {
        const state = yield* InstanceState.make((ctx) => Effect.succeed(ctx.directory))
        expect(instanceStateResidencyStats().activeCaches).toBe(before.activeCaches + 1)
        const first = yield* tmpdirScoped()
        const second = yield* tmpdirScoped()
        yield* access(state, first)
        expect(instanceStateResidencyStats().residentDirectoryValues).toBe(before.residentDirectoryValues + 1)
        yield* access(state, first)
        expect(instanceStateResidencyStats().residentDirectoryValues).toBe(before.residentDirectoryValues + 1)
        yield* access(state, second)
        expect(instanceStateResidencyStats().residentDirectoryValues).toBe(before.residentDirectoryValues + 2)
        yield* InstanceState.invalidate(state).pipe(provideInstanceEffect(second))
        expect(instanceStateResidencyStats().residentDirectoryValues).toBe(before.residentDirectoryValues + 1)
        yield* disposeAllInstancesEffect
        expect(instanceStateResidencyStats().residentDirectoryValues).toBe(before.residentDirectoryValues)
      }),
    )
    expect(instanceStateResidencyStats()).toEqual(before)
  }), 20_000)

it.live("100 distinct directories retain 100 scoped service values until explicit disposal", () =>
  Effect.gen(function* () {
    const before = instanceStateResidencyStats()
    yield* Effect.scoped(
      Effect.gen(function* () {
        let inits = 0
        const state = yield* InstanceState.make((ctx) =>
          Effect.sync(() => {
            inits += 1
            return ctx.directory
          }),
        )
        for (let i = 0; i < 100; i++) {
          const directory = yield* tmpdirScoped()
          expect(yield* access(state, directory)).toBe(directory)
        }
        expect(instanceStateResidencyStats().residentDirectoryValues).toBe(before.residentDirectoryValues + 100)
        expect(inits).toBe(100)
        yield* disposeAllInstancesEffect
        expect(instanceStateResidencyStats().residentDirectoryValues).toBe(before.residentDirectoryValues)
      }),
    )
    expect(instanceStateResidencyStats()).toEqual(before)
  }), 30_000)

it.live("an interrupted first waiter leaves the detached lookup owning the cached value", () =>
  Effect.gen(function* () {
    const before = instanceStateResidencyStats()
    yield* Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let inits = 0
        const state = yield* InstanceState.make(() =>
          Effect.gen(function* () {
            inits += 1
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return "resident"
          }),
        )
        const directory = yield* tmpdirScoped()
        const first = yield* access(state, directory).pipe(Effect.forkScoped)
        yield* Deferred.await(started)
        yield* Fiber.interrupt(first)
        yield* Deferred.succeed(release, undefined)
        expect(yield* access(state, directory)).toBe("resident")
        expect(inits).toBe(1)
        expect(instanceStateResidencyStats().residentDirectoryValues).toBe(before.residentDirectoryValues + 1)
        yield* disposeAllInstancesEffect
        expect(instanceStateResidencyStats().residentDirectoryValues).toBe(before.residentDirectoryValues)
      }),
    )
    expect(instanceStateResidencyStats()).toEqual(before)
  }), 20_000)
