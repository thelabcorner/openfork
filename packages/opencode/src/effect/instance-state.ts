import { Effect, Fiber, Option, ScopedCache, Scope } from "effect"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceRef, WorkspaceRef } from "./instance-ref"
import { registerDisposer } from "./instance-registry"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { registerInstanceStateSampler } from "@/project/instance-state-residency"

const TypeId = "~opencode/InstanceState"

export interface InstanceState<A, E = never, R = never> {
  readonly [TypeId]: typeof TypeId
  readonly cache: ScopedCache.ScopedCache<string, A, E, R>
}

const ownerScopes = new WeakMap<object, Scope.Scope>()

export const context = Effect.gen(function* () {
  const ctx = yield* InstanceRef
  if (!ctx) return yield* Effect.die(new Error("InstanceRef not provided"))
  return ctx
})

export const workspaceID = Effect.gen(function* () {
  return (yield* WorkspaceRef) ?? WorkspaceContext.workspaceID
})

export const directory = Effect.map(context, (ctx) => ctx.directory)

export const make = <A, E = never, R = never>(
  init: (ctx: InstanceContext) => Effect.Effect<A, E, R | Scope.Scope>,
): Effect.Effect<InstanceState<A, E, Exclude<R, Scope.Scope>>, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope
    const cache = yield* ScopedCache.make<string, A, E, R>({
      capacity: Number.POSITIVE_INFINITY,
      lookup: () =>
        Effect.gen(function* () {
          return yield* init(yield* context)
        }),
    })

    const off = registerDisposer((directory) => Effect.runPromise(ScopedCache.invalidate(cache, directory)))
    yield* Effect.addFinalizer(() => Effect.sync(off))
    const offResidency = registerInstanceStateSampler(() => ({
      activeCaches: 1,
      residentDirectoryValues: Effect.runSync(ScopedCache.size(cache)),
    }))
    yield* Effect.addFinalizer(() => Effect.sync(offResidency))
    ownerScopes.set(cache, scope)

    return {
      [TypeId]: TypeId,
      cache,
    }
  })

export const get = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    const dir = yield* directory
    // Effect beta.83 runs a missing ScopedCache lookup in the first caller's
    // fiber. If that caller is interrupted, the interrupted exit is published
    // to every waiter sharing the entry. Detach only cache misses into the
    // InstanceState owner scope so request cancellation interrupts the waiter,
    // not shared initialization. getOption reuses (and waits on) an existing
    // in-flight entry but does not start a missing lookup.
    const cached = yield* ScopedCache.getOption(self.cache, dir)
    if (Option.isSome(cached)) return cached.value
    const scope = ownerScopes.get(self.cache)
    if (!scope) return yield* Effect.die(new Error("InstanceState owner scope is unavailable"))
    const lookup = yield* ScopedCache.get(self.cache, dir).pipe(
      Effect.forkIn(scope, { startImmediately: true }),
    )
    return yield* Fiber.join(lookup)
  })

export const use = <A, E, R, B>(self: InstanceState<A, E, R>, select: (value: A) => B) => Effect.map(get(self), select)

export const useEffect = <A, E, R, B, E2, R2>(
  self: InstanceState<A, E, R>,
  select: (value: A) => Effect.Effect<B, E2, R2>,
) => Effect.flatMap(get(self), select)

export const has = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.has(self.cache, yield* directory)
  })

export const invalidate = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.invalidate(self.cache, yield* directory)
  })

export * as InstanceState from "./instance-state"
