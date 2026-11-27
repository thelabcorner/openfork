import { DirectoryCatalog } from "@/directory/catalog"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Context, Effect, Exit, Layer, Schema, SynchronizedRef } from "effect"
import * as ACPError from "./error"

export type ModelOption = DirectoryCatalog.ModelOption

export type ModeOption = DirectoryCatalog.ModeOption

export type ModelVariants = DirectoryCatalog.ModelVariants

export type DefaultModel = DirectoryCatalog.DefaultModel

export type CommandOption = DirectoryCatalog.CommandOption

export type PickerModel = DirectoryCatalog.PickerModel

export type PickerProvider = DirectoryCatalog.PickerProvider

export type Snapshot = DirectoryCatalog.PickerSnapshot

export interface LoaderInterface {
  readonly load: (directory: string) => Effect.Effect<Snapshot, ACPError.Error>
}

export interface Interface {
  readonly get: (directory: string) => Effect.Effect<Snapshot, ACPError.Error>
  readonly refresh: (directory: string) => Effect.Effect<Snapshot, ACPError.Error>
  readonly variants: (snapshot: Snapshot, model: DefaultModel) => ModelVariants | undefined
}

export class Loader extends Context.Service<Loader, LoaderInterface>()("@opencode/ACPDirectoryLoader") {}

export class Service extends Context.Service<Service, Interface>()("@opencode/ACPDirectory") {}

export const modelKey = DirectoryCatalog.modelKey

export const variants = DirectoryCatalog.variantsOf

/** Build a picker snapshot from the full in-process metadata. */
export const build = DirectoryCatalog.pick

/** Validate a schema-decoded Tier-2 wire snapshot before ACP consumes it. */
export const fromSnapshot = (input: unknown): Snapshot =>
  Schema.decodeUnknownSync(DirectoryCatalog.PickerSnapshotSchema)(input) as Snapshot

export const fromMetadata = DirectoryCatalog.pickMetadata

export const loaderLayer = Layer.effect(
  Loader,
  Effect.gen(function* () {
    const catalog = yield* DirectoryCatalog.Service

    return Loader.of({
      load: Effect.fn("ACPDirectoryLoader.load")(function* (directory) {
        const metadata = yield* catalog.get(directory).pipe(
          Effect.mapError(
            (error) =>
              new ACPError.ServiceFailureError({
                safeMessage: error.safeMessage,
                ...(error.service !== undefined ? { service: error.service } : {}),
                ...(error.errorName !== undefined ? { errorName: error.errorName } : {}),
              }),
          ),
        )
        return fromMetadata(metadata)
      }),
    })
  }),
)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const loader = yield* Loader
    const snapshots = yield* SynchronizedRef.make(new Map<string, Effect.Effect<Snapshot, ACPError.Error>>())

    const cached = Effect.fnUntraced(function* (directory: string) {
      return yield* SynchronizedRef.modifyEffect(
        snapshots,
        Effect.fnUntraced(function* (items) {
          const current = items.get(directory)
          if (current) return [current, items] as const
          const next = yield* Effect.cached(
            loader.load(directory).pipe(
              Effect.tapError(() =>
                SynchronizedRef.update(snapshots, (state) => {
                  // A superseded in-flight failure must never evict a newer
                  // refresh result for this directory.
                  if (state.get(directory) !== next) return state
                  const updated = new Map(state)
                  updated.delete(directory)
                  return updated
                }),
              ),
            ),
          )
          return [next, new Map(items).set(directory, next)] as const
        }),
      )
    })

    const get = Effect.fn("ACPDirectory.get")(function* (directory: string) {
      let generation = yield* cached(directory)
      // A get started before a refresh must not complete with superseded
      // model/agent/permission configuration. Observe which generation owns
      // the cache AFTER awaiting the loader, including its error path.
      // Bounded attempts avoid infinite loops under a refresh storm.
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = yield* generation.pipe(Effect.exit)
        const latest = (yield* SynchronizedRef.get(snapshots)).get(directory)
        if (latest && latest !== generation) {
          generation = latest
          continue
        }
        if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
        return result.value
      }
      return yield* new ACPError.ServiceFailureError({
        safeMessage: "Directory configuration changed repeatedly during loading",
      })
    })

    const refresh = Effect.fn("ACPDirectory.refresh")(function* (directory: string) {
      return yield* SynchronizedRef.modifyEffect(
        snapshots,
        Effect.fnUntraced(function* (items) {
          const next = yield* Effect.cached(
            loader.load(directory).pipe(
              Effect.tapError(() =>
                SynchronizedRef.update(snapshots, (state) => {
                  // Refresh uses a new generation. Old refresh failures are
                  // not allowed to evict the currently installed generation.
                  if (state.get(directory) !== next) return state
                  const updated = new Map(state)
                  updated.delete(directory)
                  return updated
                }),
              ),
            ),
          )
          return [next, new Map(items).set(directory, next)] as const
        }),
      ).pipe(Effect.flatten)
    })

    return Service.of({
      get,
      refresh,
      variants,
    })
  }),
)

export const loaderNode = LayerNode.make({
  service: Loader,
  layer: loaderLayer,
  deps: [DirectoryCatalog.node],
})

export const node = LayerNode.make({ service: Service, layer, deps: [loaderNode] })

export * as Directory from "./directory"
