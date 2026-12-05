import path from "path"
import { Context, Duration, Effect, Layer, Option, Schedule, Schema, Semaphore } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { ModelsDev } from "@opencode-ai/schema/models-dev"
import { Model as ModelContract } from "@opencode-ai/schema/model"
import { Global } from "./global"
import { Flag } from "./flag/flag"
import { Flock } from "./util/flock"
import { Hash } from "./util/hash"
import { FSUtil } from "./fs-util"
import { InstallationUserAgent } from "./installation/version"
import { EventV2 } from "./event"
import { makeGlobalNode } from "./effect/app-node"
import { httpClient } from "./effect/app-node-platform"

export const CatalogModelStatus = Schema.Literals(["alpha", "beta", "deprecated"])
export type CatalogModelStatus = typeof CatalogModelStatus.Type

const InterleavedField = Schema.Union([
  Schema.Literals(["reasoning", "reasoning_content", "reasoning_text"]),
  Schema.String,
])

const USER_AGENT = InstallationUserAgent(Flag.OPENCODE_CLIENT)

const CostTier = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tier: Schema.Struct({
    type: Schema.Literal("context"),
    size: Schema.Finite,
  }),
})

const Cost = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cache_read: Schema.optional(Schema.Finite),
  cache_write: Schema.optional(Schema.Finite),
  tiers: Schema.optional(Schema.Array(CostTier)),
  context_over_200k: Schema.optional(
    Schema.Struct({
      input: Schema.Finite,
      output: Schema.Finite,
      cache_read: Schema.optional(Schema.Finite),
      cache_write: Schema.optional(Schema.Finite),
    }),
  ),
})

const ReasoningOption = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("effort"),
    values: Schema.Array(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("toggle"),
  }),
  Schema.Struct({
    type: Schema.Literal("budget_tokens"),
    min: Schema.optional(Schema.Finite),
    max: Schema.optional(Schema.Finite),
  }),
])

export const Model = Schema.Struct({
  id: Schema.String,
  type: Schema.optional(Schema.Literal("decision")),
  name: Schema.String,
  family: Schema.optional(Schema.String),
  canonical_model_id: Schema.optional(Schema.String),
  primitive: Schema.optional(ModelContract.Primitive),
  release_date: Schema.String,
  attachment: Schema.Boolean,
  reasoning: Schema.Boolean,
  temperature: Schema.Boolean,
  tool_call: Schema.Boolean,
  reasoning_options: Schema.optional(Schema.Array(ReasoningOption)),
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      InterleavedField,
      Schema.Struct({
        field: InterleavedField,
      }),
    ]),
  ),
  cost: Schema.optional(Cost),
  limit: Schema.Struct({
    context: Schema.Finite,
    input: Schema.optional(Schema.Finite),
    output: Schema.Finite,
  }),
  modalities: Schema.optional(
    Schema.Struct({
      input: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
      output: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      modes: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            cost: Schema.optional(Cost),
            provider: Schema.optional(
              Schema.Struct({
                body: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
                headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
  status: Schema.optional(CatalogModelStatus),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
})
export type Model = Schema.Schema.Type<typeof Model>

/**
 * Resolve the computational primitive represented by one models.dev entry.
 *
 * Specialized catalog rows publish their computational class through the model
 * type field. Keep the older provider/model compatibility resolver as a
 * fallback for stale snapshots that predate specialized decision-model catalog
 * ingestion.
 */
export function modelPrimitive(
  providerID: string,
  model: Pick<Model, "id" | "primitive" | "type">,
): ModelContract.Primitive {
  if (model.type === "decision") return "system-one"
  return ModelContract.resolvePrimitive(providerID, model)
}

export const Provider = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.String,
  env: Schema.Array(Schema.String),
  id: Schema.String,
  npm: Schema.optional(Schema.String),
  models: Schema.Record(Schema.String, Model),
})

export type Provider = Schema.Schema.Type<typeof Provider>

export const Event = ModelsDev.Event

declare const OPENCODE_MODELS_DEV: Record<string, Provider> | undefined

export interface Interface {
  /** Read only the local bundled/cache snapshot; never fetch the catalog. */
  readonly getCached: () => Effect.Effect<Record<string, Provider>>
  /**
   * Resolve models.dev metadata for an explicitly selected provider. A cold
   * empty catalog may populate once; a nonempty catalog miss is returned as-is
   * so a typo or configured/custom provider never triggers an unrelated fetch.
   */
  readonly getForSelectedProvider: (providerID: string) => Effect.Effect<Record<string, Provider>>
  readonly get: () => Effect.Effect<Record<string, Provider>>
  readonly getDecisionModels: () => Effect.Effect<Record<string, Model>>
  readonly refresh: (force?: boolean) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelsDev") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const events = yield* EventV2.Service
    const http = HttpClient.filterStatusOk(
      (yield* HttpClient.HttpClient).pipe(
        HttpClient.retryTransient({
          retryOn: "errors-and-responses",
          times: 2,
          schedule: Schedule.exponential(200).pipe(Schedule.jittered),
        }),
      ),
    )

    const source = Flag.OPENCODE_MODELS_URL || "https://models.opencode.ai"
    const filepath = path.join(
      Global.Path.cache,
      source === "https://models.opencode.ai" ? "models.json" : `models-${Hash.fast(source)}.json`,
    )
    const ttl = Duration.minutes(5)
    const lockKey = `models-dev:${filepath}`

    const fresh = Effect.fnUntraced(function* () {
      const stat = yield* fs.stat(filepath).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!stat) return false
      const mtime = Option.getOrElse(stat.mtime, () => new Date(0)).getTime()
      return Date.now() - mtime < Duration.toMillis(ttl)
    })

    const fetchApi = Effect.fn("ModelsDev.fetchApi")(function* () {
      return yield* HttpClientRequest.get(source + "/api.json?type=all").pipe(
        HttpClientRequest.setHeader("User-Agent", USER_AGENT),
        http.execute,
        Effect.flatMap((res) => res.text),
        Effect.timeout("10 seconds"),
      )
    })

    const fetchDecisionModels = Effect.fn("ModelsDev.fetchDecisionModels")(function* () {
      const text = yield* HttpClientRequest.get(source + "/models.json?type=decision").pipe(
        HttpClientRequest.setHeader("User-Agent", USER_AGENT),
        http.execute,
        Effect.flatMap((res) => res.text),
        Effect.timeout("10 seconds"),
      )
      return JSON.parse(text) as Record<string, Model>
    })

    const fetchCatalog = Effect.fn("ModelsDev.fetchCatalog")(function* () {
      const text = yield* fetchApi()
      return JSON.parse(text) as Record<string, Provider>
    })

    const loadFromDisk = fs.readJson(Flag.OPENCODE_MODELS_PATH ?? filepath).pipe(
      Effect.catch((error) => {
        if (
          Flag.OPENCODE_MODELS_PATH === undefined &&
          error._tag === "FileSystemError" &&
          error.method === "readJson"
        ) {
          return fs.remove(filepath, { force: true }).pipe(Effect.ignore, Effect.as(undefined))
        }
        return Effect.succeed(undefined)
      }),
      Effect.map((v) => v as Record<string, Provider> | undefined),
    )

    const loadSnapshot = Effect.sync(() =>
      typeof OPENCODE_MODELS_DEV === "undefined" ? undefined : OPENCODE_MODELS_DEV,
    )

    const [cachedSnapshot, invalidateSnapshot] = yield* Effect.cachedInvalidateWithTTL(
      Effect.gen(function* () {
        const fromDisk = yield* loadFromDisk
        if (fromDisk) return fromDisk
        return (yield* loadSnapshot) ?? {}
      }),
      Duration.infinity,
    )

    const writeCatalog = Effect.fn("ModelsDev.writeCatalog")(function* (catalog: Record<string, Provider>) {
      const text = JSON.stringify(catalog)
      const tempfile = `${filepath}.${process.pid}.${Date.now()}.tmp`
      yield* fs.writeWithDirs(tempfile, text).pipe(
        Effect.andThen(fs.rename(tempfile, filepath)),
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* fs.remove(tempfile, { force: true }).pipe(Effect.ignore)
            return yield* Effect.fail(error)
          }),
        ),
      )
      return catalog
    })

    const populate = Effect.gen(function* () {
      const fromDisk = yield* loadFromDisk
      if (fromDisk) return fromDisk
      const snapshot = yield* loadSnapshot
      if (snapshot) return snapshot
      if (Flag.OPENCODE_DISABLE_MODELS_FETCH) return {}
      // Never hold the cross-process cache lock over outbound network I/O.
      // A silent packet drop must not make every other process waiting for
      // this catalog inherit the network timeout (or a process-wide stall).
      const fetched = yield* fetchCatalog()
      // Flock is cross-process: concurrent opencode CLIs can race on this cache file.
      const catalog = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(lockKey)
          // A concurrent explicit get or periodic refresh may have populated
          // the file while this caller waited for the cross-process lock.
          const disk = yield* loadFromDisk
          if (disk) return disk
          const snapshot = yield* loadSnapshot
          if (snapshot) return snapshot
          return yield* writeCatalog(fetched)
        }),
      )
      yield* invalidateSnapshot
      return catalog
    }).pipe(Effect.withSpan("ModelsDev.populate"), Effect.orDie)

    // Successful metadata is shared. A canceled/failed cold fetch must not
    // cache its Exit forever and poison every later selected-provider demand.
    const populationAdmission = yield* Semaphore.make(1)
    let populated: Record<string, Provider> | undefined
    let populationRevision = 0
    const cachedGet = populationAdmission.withPermits(1)(Effect.gen(function* () {
      if (populated) return populated
      const revision = populationRevision
      const value = yield* populate
      if (revision === populationRevision) populated = value
      return value
    }))
    const invalidate = Effect.sync(() => {
      populationRevision++
      populated = undefined
    })
    const [cachedDecisionModels, invalidateDecisionModels] = yield* Effect.cachedInvalidateWithTTL(
      Flag.OPENCODE_DISABLE_MODELS_FETCH
        ? Effect.succeed({} as Record<string, Model>)
        : fetchDecisionModels().pipe(
            Effect.tapCause((cause) => Effect.logWarning("Failed to fetch models.dev decision metadata", { cause })),
            Effect.catch(() => Effect.succeed({} as Record<string, Model>)),
          ),
      Duration.infinity,
    )
    const getCached = (): Effect.Effect<Record<string, Provider>> => cachedSnapshot
    const get = (): Effect.Effect<Record<string, Provider>> => cachedGet
    const getForSelectedProvider = Effect.fn("ModelsDev.getForSelectedProvider")(function* (providerID: string) {
      const cached = yield* getCached()
      if (
        Object.hasOwn(cached, providerID) ||
        Object.keys(cached).length > 0 ||
        Flag.OPENCODE_DISABLE_MODELS_FETCH
      ) {
        return cached
      }
      return yield* get()
    })
    const getDecisionModels = (): Effect.Effect<Record<string, Model>> => cachedDecisionModels

    const refresh = Effect.fn("ModelsDev.refresh")(function* (force = false) {
      if (!force && (yield* fresh())) return
      // Refresh the remote snapshot before taking the file lock. The lock only
      // protects the short recheck-and-rename commit below.
      yield* fetchCatalog().pipe(
        Effect.flatMap((fetched) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* Flock.effect(lockKey)
              // Re-check under the lock: another process may have refreshed between
              // our outer check and lock acquisition.
              if (!force && (yield* fresh())) return
              yield* writeCatalog(fetched)
              yield* invalidate
              yield* invalidateSnapshot
              yield* invalidateDecisionModels
              yield* events.publish(Event.Refreshed, {})
            }),
          ),
        ),
        Effect.tapCause((cause) => Effect.logError("Failed to fetch models.dev", { cause: cause })),
        Effect.ignore,
      )
    })

    if (!Flag.OPENCODE_DISABLE_MODELS_FETCH && !process.argv.includes("--get-yargs-completions")) {
      // Do not turn service construction into an implicit models.dev request.
      // The first refresh is an explicit selected-provider demand or the TTL
      // check after five minutes; subsequent maintenance remains hourly.
      yield* Effect.sleep(ttl).pipe(
        Effect.andThen(refresh().pipe(Effect.repeat(Schedule.spaced("60 minutes")), Effect.ignore)),
        Effect.forkScoped,
      )
    }

    return Service.of({ getCached, getForSelectedProvider, get, getDecisionModels, refresh })
  }),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [FSUtil.node, EventV2.node, httpClient] })

export * as ModelsDev from "./models-dev"
