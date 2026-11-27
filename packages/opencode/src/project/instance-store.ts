import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { makeGlobalNode, Node } from "@opencode-ai/core/effect/app-node"
import { GlobalBus } from "@/bus/global"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { InstanceRef } from "@/effect/instance-ref"
import { disposeInstance as runDisposers } from "@/effect/instance-registry"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { type InstanceContext } from "./instance-context"
import { InstanceBootstrap } from "./bootstrap-service"
import * as Project from "./project"
import { registerInstanceStoreSampler } from "./instance-store-residency"
import { InstanceLease, type InstanceLeasePin } from "./instance-lease"

export interface LoadInput {
  directory: string
  worktree?: string
  project?: Project.Info
  attribution?: {
    caller: string
    route?: string
    reason?: string
  }
}

export interface Interface {
  readonly load: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly reload: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly dispose: (ctx: InstanceContext) => Effect.Effect<void>
  readonly disposeDirectory: (directory: string) => Effect.Effect<void>
  readonly disposeAll: () => Effect.Effect<void>
  readonly provide: <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/InstanceStore") {}

export const use = serviceUse(Service)

interface Entry {
  readonly deferred: Deferred.Deferred<InstanceContext>
  /** Cached-instance lifetime pin; released when this entry is removed. */
  pin?: InstanceLeasePin
}

// Effect beta.83 completes Deferreds by invoking parked resumes inline from
// the producer. Give genuinely parked InstanceStore callers a scheduler turn
// before their route/teardown continuation runs; already-completed cache hits
// stay synchronous and only pay the completion-state read.
const awaitDeferred = <A, E>(deferred: Deferred.Deferred<A, E>) =>
  Effect.gen(function* () {
    const wasPending = !(yield* Deferred.isDone(deferred))
    return yield* Deferred.await(deferred).pipe(
      Effect.tap(() => (wasPending ? Effect.yieldNow : Effect.void)),
    )
  })

const layer: Layer.Layer<Service, never, Project.Service | InstanceBootstrap.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const project = yield* Project.Service
    const bootstrap = yield* InstanceBootstrap.Service
    const scope = yield* Scope.Scope
    const cache = new Map<string, Entry>()
    // Exact generation of each successfully pinned context. `provide` uses it to
    // refuse to count a retired context as an owner of a newer instance.
    const contextEpochs = new WeakMap<InstanceContext, number>()
    // Warmup fibers per directory. Disposal must interrupt these BEFORE
    // invalidating service caches: ScopedCache.invalidate closes the entry
    // scope, which joins any in-flight lookup fiber — without this interrupt,
    // disposing a still-warming instance stalls until its slowest init lands.
    const warmups = new Map<string, Fiber.Fiber<void>>()
    const unregisterSampler = registerInstanceStoreSampler(() => ({
      cachedProjects: cache.size,
      retainedWarmupFibers: warmups.size,
    }))
    yield* Effect.addFinalizer(() => Effect.sync(unregisterSampler))

    const boot = (input: LoadInput & { directory: string }) =>
      Effect.gen(function* () {
        const ctx: InstanceContext =
          input.project && input.worktree
            ? {
                directory: input.directory,
                worktree: input.worktree,
                project: input.project,
              }
            : yield* project.fromDirectory(input.directory).pipe(
                Effect.map((result) => ({
                  directory: input.directory,
                  worktree: result.sandbox,
                  project: result.project,
                })),
              )
        yield* bootstrap.gate.pipe(Effect.provideService(InstanceRef, ctx))
        return ctx
      }).pipe(Effect.withSpan("InstanceStore.boot"))

    const removeEntry = (directory: string, entry: Entry) =>
      Effect.sync(() => {
        if (cache.get(directory) !== entry) return false
        cache.delete(directory)
        if (entry.pin) {
          InstanceLease.unpin(entry.pin)
          entry.pin = undefined
        }
        return true
      })

    const startWarmup = (directory: string, ctx: InstanceContext, entry: Entry) =>
      Effect.gen(function* () {
        // Deferred resolution makes the instance visible before we reach this
        // point. Disposal/reload may have replaced it in the meantime; never
        // start a detached warmup for an instance already retired.
        if (cache.get(directory) !== entry) return
        const fiber = yield* bootstrap.warmup.pipe(
          Effect.provideService(InstanceRef, ctx),
          Effect.catchCause((cause) => Effect.logWarning("instance warmup failed", { cause })),
          Effect.forkIn(scope),
        )
        if (cache.get(directory) !== entry) {
          yield* Fiber.interrupt(fiber)
          return
        }
        warmups.set(directory, fiber)
        // The map is for cancellation of IN-FLIGHT initializations, not a
        // historical registry of completed Fiber objects and their retained
        // continuations. Observe completion after installing the map entry so
        // even a synchronously-completed warmup cannot leave a stale handle.
        yield* Fiber.await(fiber).pipe(
          Effect.andThen(Effect.sync(() => {
            if (warmups.get(directory) === fiber) warmups.delete(directory)
          })),
          Effect.forkIn(scope),
        )
      })

    const stopWarmup = (directory: string) =>
      Effect.gen(function* () {
        const fiber = warmups.get(directory)
        if (!fiber) return
        warmups.delete(directory)
        yield* Fiber.interrupt(fiber)
      })

    const completeLoad = (directory: string, input: LoadInput, entry: Entry) =>
      // The load lease belongs to the forked boot, not to the caller awaiting
      // the deferred. An interrupted caller must never make a still-booting
      // instance look idle, and disposal must observe the boot owner until this
      // fiber settles (success, typed failure, defect or interruption).
      Effect.sync(() => InstanceLease.acquire(directory, "load")).pipe(
        Effect.flatMap((lease) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(boot({ ...input, directory }))
            if (Exit.isFailure(exit)) {
              yield* removeEntry(directory, entry)
              yield* Deferred.done(entry.deferred, exit).pipe(Effect.asVoid)
              return
            }
            // Requests stop waiting here: eager service warmup keeps running on a
            // detached fiber after the Deferred resolves, so first paint no longer
            // queues behind it. Services also materialize lazily via
            // InstanceState.get on first use, so nothing functional depends on
            // warmup having run. Disposal interrupts the fiber (stopWarmup) before
            // invalidating caches so teardown never waits out a slow init.
            // Keep lease generation/balance state alive only while this loaded
            // context remains cached. The pin is not an owner lease and does not
            // block teardown; it is removed with this entry. If a reload/dispose
            // replaced the entry while boot was in flight, do not pin the retired
            // entry.
            if (cache.get(directory) === entry) {
              entry.pin = InstanceLease.pin(directory)
              contextEpochs.set(exit.value, entry.pin.generation)
            }
            yield* Deferred.done(entry.deferred, exit).pipe(Effect.asVoid)
            yield* startWarmup(directory, exit.value, entry)
          }).pipe(Effect.ensuring(Effect.sync(() => void InstanceLease.release(lease)))),
        ),
      )

    const emitDisposed = (input: { directory: string; project?: string }) =>
      Effect.sync(() => {
        const event = {
          directory: input.directory,
          project: input.project,
          workspace: WorkspaceContext.workspaceID,
          payload: {
            type: "server.instance.disposed",
            properties: {
              directory: input.directory,
            },
          },
        } satisfies Parameters<typeof GlobalBus.emit>[1]
        // The dedicated channel wakes V2 instance streams without making the
        // high-frequency native-event bridge broadcast through the generic
        // legacy channel solely for a disposal filter.
        GlobalBus.emit("instance.disposed", event)
        GlobalBus.emit("event", event)
      })

    // Fence the directory generation before any service invalidation. Owners
    // from the retired generation are reported through the typed lease
    // observable and can never be mistaken for owners of a newer instance.
    // Fencing never waits for or blocks teardown.
    const fenceInstance = Effect.fnUntraced(function* (directory: string) {
      const report = InstanceLease.fence(directory)
      if (report.activeLeases === 0) return
      yield* Effect.logWarning("instance disposed while owner leases are active", {
        directory: report.directory,
        generation: report.generation,
        activeLeases: report.activeLeases,
        kinds: report.kinds,
      })
    })

    const disposeContext = Effect.fn("InstanceStore.disposeContext")(function* (ctx: InstanceContext) {
      yield* Effect.logInfo("disposing instance", { directory: ctx.directory })
      yield* fenceInstance(ctx.directory)
      // Kill warmup first — ScopedCache.invalidate joins in-flight lookups, so
      // invalidating while warmup is still materializing would stall teardown
      // for as long as the slowest init takes.
      yield* stopWarmup(ctx.directory)
      yield* Effect.promise(() => runDisposers(ctx.directory))
      yield* emitDisposed({ directory: ctx.directory, project: ctx.project.id })
    })

    const disposeEntry = Effect.fnUntraced(function* (directory: string, entry: Entry, ctx: InstanceContext) {
      if (cache.get(directory) !== entry) return false
      yield* disposeContext(ctx)
      if (cache.get(directory) !== entry) return false
      cache.delete(directory)
      if (entry.pin) {
        InstanceLease.unpin(entry.pin)
        entry.pin = undefined
      }
      return true
    })

    const load = (input: LoadInput): Effect.Effect<InstanceContext> => {
      const directory = FSUtil.resolve(input.directory)
      // The load lease lives in completeLoad (the forked boot), not here: the
      // caller's await can be interrupted while boot continues, and that boot
      // must remain observable to teardown. A cache-hit load does no bootstrap
      // and therefore acquires no lease; post-load use is owned by `provide`.
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = cache.get(directory)
          if (existing) return yield* restore(awaitDeferred(existing.deferred))

          const entry: Entry = { deferred: Deferred.makeUnsafe<InstanceContext>() }
          cache.set(directory, entry)
          yield* Effect.gen(function* () {
            yield* Effect.logInfo("creating instance", {
              directory,
              explicitLocation: input.attribution ? true : undefined,
              caller: input.attribution?.caller ?? "unspecified",
              route: input.attribution?.route,
              reason: input.attribution?.reason,
            })
            yield* completeLoad(directory, input, entry)
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          return yield* restore(awaitDeferred(entry.deferred))
        }),
      ).pipe(Effect.withSpan("InstanceStore.load"))
    }

    const reload = (input: LoadInput): Effect.Effect<InstanceContext> => {
      const directory = FSUtil.resolve(input.directory)
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const previous = cache.get(directory)
          const entry: Entry = { deferred: Deferred.makeUnsafe<InstanceContext>() }
          cache.set(directory, entry)
          yield* Effect.gen(function* () {
            yield* Effect.logInfo("reloading instance", { directory: directory })
          if (previous) {
            yield* awaitDeferred(previous.deferred).pipe(Effect.ignore)
            yield* fenceInstance(directory)
            if (previous.pin) {
              InstanceLease.unpin(previous.pin)
              previous.pin = undefined
            }
            yield* stopWarmup(directory)
            yield* Effect.promise(() => runDisposers(directory))
            yield* emitDisposed({ directory, project: input.project?.id })
          }
            yield* completeLoad(directory, input, entry)
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          return yield* restore(awaitDeferred(entry.deferred))
        }),
      ).pipe(Effect.withSpan("InstanceStore.reload"))
    }

    const dispose = Effect.fn("InstanceStore.dispose")(function* (ctx: InstanceContext) {
      const entry = cache.get(ctx.directory)
      if (!entry) return yield* disposeContext(ctx)

      const exit = yield* awaitDeferred(entry.deferred).pipe(Effect.exit)
      if (Exit.isFailure(exit)) return yield* removeEntry(ctx.directory, entry).pipe(Effect.asVoid)
      if (exit.value !== ctx) return
      yield* disposeEntry(ctx.directory, entry, ctx).pipe(Effect.asVoid)
    })

    const disposeDirectory = Effect.fn("InstanceStore.disposeDirectory")(function* (input: string) {
      const directory = FSUtil.resolve(input)
      const entry = cache.get(directory)
      if (!entry) return
      const exit = yield* awaitDeferred(entry.deferred).pipe(Effect.exit)
      if (Exit.isFailure(exit)) return yield* removeEntry(directory, entry).pipe(Effect.asVoid)
      yield* disposeEntry(directory, entry, exit.value).pipe(Effect.asVoid)
    })

    const disposeAllOnce = Effect.fnUntraced(function* () {
      yield* Effect.logInfo("disposing all instances")
      yield* Effect.forEach(
        [...cache.entries()],
        (item) =>
          Effect.gen(function* () {
            const exit = yield* awaitDeferred(item[1].deferred).pipe(Effect.exit)
            if (Exit.isFailure(exit)) {
              yield* Effect.logWarning("instance dispose failed", { key: item[0], cause: exit.cause })
              yield* removeEntry(item[0], item[1])
              return
            }
            yield* disposeEntry(item[0], item[1], exit.value)
          }),
        { discard: true },
      )
    })

    const cachedDisposeAll = yield* Effect.cachedWithTTL(disposeAllOnce(), Duration.zero)
    const disposeAll = Effect.fn("InstanceStore.disposeAll")(function* () {
      return yield* cachedDisposeAll
    })

    const provide = <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      // The effect may run only with a lease bound to the exact generation of
      // the context it receives. A reload/dispose between load and acquire is
      // retried against a fresh load instead of counting a stale context as an
      // owner of the newer instance. Each retry makes progress because a
      // successful load pins a new generation; the loop is interruptible and
      // never blocks teardown.
      const attempt = (): Effect.Effect<A, E, R> =>
        load(input).pipe(
          Effect.flatMap((ctx) =>
            Effect.sync(() => {
              const epoch = contextEpochs.get(ctx)
              if (epoch === undefined) return undefined
              const lease = InstanceLease.acquireAt(ctx.directory, epoch, "provide")
              return lease ? { ctx, lease } : undefined
            }).pipe(
              Effect.flatMap((acquired) =>
                acquired
                  ? effect.pipe(
                      Effect.provideService(InstanceRef, acquired.ctx),
                      Effect.ensuring(Effect.sync(() => void InstanceLease.release(acquired.lease))),
                    )
                  : Effect.yieldNow.pipe(Effect.andThen(Effect.suspend(attempt))),
              ),
            ),
          ),
        )
      return attempt()
    }

    yield* Effect.addFinalizer(() => disposeAll().pipe(Effect.ignore))

    return Service.of({
      load,
      reload,
      dispose,
      disposeDirectory,
      disposeAll,
      provide,
    })
  }),
)

export const bootstrapNode = LayerNode.unbound(InstanceBootstrap.Service, Node.tags.values.global)

export const node = makeGlobalNode({
  service: Service,
  layer: layer,
  deps: [Project.node, bootstrapNode],
})

export * as InstanceStore from "./instance-store"
