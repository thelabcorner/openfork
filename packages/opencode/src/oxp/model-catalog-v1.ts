import { Cause, Effect, Exit, Layer } from "effect"
import type { ModelsDev } from "@opencode-ai/core/models-dev"
import { OxpModelCatalog } from "./model-catalog"
import { OxpRuntimeV1 } from "./runtime-v1"
import { buildGoEconomics, GO_PROVIDER_ID } from "@/usage/go-valuation"
import { GoCapacityPrior } from "@/capacity/go-prior"

// Deterministic tests must not perform the public catalog's network lifecycle.
// The store already uses the same fail-closed environment markers.
const deterministicTestRuntime = () =>
  process.env.NODE_ENV === "test" ||
  !!process.env.BUN_TEST ||
  !!process.env.OPENCODE_TEST_HOME ||
  !!process.env.VITEST

async function providerModule() {
  return import("@/provider/provider")
}

/**
 * The production provider catalog is instance-owned; bootstrap or plugin
 * failures can prevent even enumeration. The fallback reads the existing
 * Core models.dev cache through the already-owned AppRuntime *without*
 * entering InstanceStore or starting a second provider runtime.
 */
const readCachedOutsideInstance = Effect.tryPromise({
  try: async () => {
    const [{ AppRuntime }, { ModelsDev }] = await Promise.all([
      import("@/effect/app-runtime"),
      import("@opencode-ai/core/models-dev"),
    ])
    return AppRuntime.runPromise(ModelsDev.Service.use((service) => service.getCached()))
  },
  catch: () => new Error("OXP global models.dev cache is unavailable"),
})

const compareModels = (a: OxpModelCatalog.Model, b: OxpModelCatalog.Model) =>
  a.providerName.localeCompare(b.providerName) ||
  a.name.localeCompare(b.name) ||
  a.modelID.localeCompare(b.modelID)

/**
 * Degraded discovery never materializes a credential or claims execution eligibility.
 * The native provider owner still validates every worker model/route at admission.
 */
export function cachedModelCatalog(providers: Record<string, ModelsDev.Provider>): OxpModelCatalog.Model[] {
  const models: OxpModelCatalog.Model[] = []
  for (const [providerID, provider] of Object.entries(providers)) {
    for (const [modelID, model] of Object.entries(provider.models ?? {})) {
      if (model.primitive === "system-one" || model.type === "decision") continue
      if (model.modalities?.output && !model.modalities.output.includes("text")) continue
      models.push({
        providerID,
        providerName: provider.name ?? providerID,
        modelID,
        name: model.name ?? modelID,
        ...(model.family ? { family: model.family } : {}),
        status: model.status ?? "active",
        // Automatic reasoning variants require the native provider transformer.
        // Do not invent them from incomplete cached models.dev metadata.
        variants: [],
      })
    }
  }
  return models.sort(compareModels)
}

/** Explicit fallback contract: provider discovery can degrade, but cancellation never does. */
export function recoverCachedCatalog<E, R>(
  cause: Cause.Cause<Error>,
  readCache: Effect.Effect<Record<string, ModelsDev.Provider>, E, R>,
  signal?: AbortSignal,
  failedStage: "runtime-entry" | "provider-enumeration" = "runtime-entry",
): Effect.Effect<OxpModelCatalog.Snapshot, Error, R> {
  return Effect.gen(function* () {
    if (signal?.aborted || Cause.hasInterrupts(cause)) return yield* Effect.failCause(cause)
    const cacheExit = yield* Effect.exit(readCache)
    // A caller may abort during disk/cache access; neither cancellation nor
    // an interrupted cache fiber is a recoverable catalog failure.
    if (signal?.aborted) return yield* Effect.failCause(cause)
    if (Exit.isFailure(cacheExit)) {
      if (Cause.hasInterrupts(cacheExit.cause)) return yield* Effect.interrupt
      return yield* Effect.fail(new OxpModelCatalog.Unavailable(failedStage, "read-failed"))
    }
    const models = cachedModelCatalog(cacheExit.value)
    if (models.length === 0) return yield* Effect.fail(new OxpModelCatalog.Unavailable(failedStage, "empty"))
    yield* Effect.logWarning(
      "OXP native provider model catalog unavailable; reporting cache metadata without execution eligibility",
    )
    return {
      models,
      degraded: {
        source: "models.dev-cache",
        reason: "provider-runtime-unavailable",
        failedStage,
      },
    } satisfies OxpModelCatalog.Snapshot
  })
}

const list: OxpModelCatalog.Interface["list"] = (target) => {
  let failedStage: "runtime-entry" | "provider-enumeration" = "runtime-entry"
  return OxpRuntimeV1.enter(
    target,
    async () => {
      const { Provider } = await providerModule()
      return Effect.gen(function* () {
        const provider = yield* Provider.Service
        failedStage = "provider-enumeration"
        const providers = yield* provider.list()
        const models: OxpModelCatalog.Model[] = []

        for (const info of Object.values(providers)) {
          for (const model of Object.values(info.models)) {
            if (!Provider.isLanguageModel(model)) continue
            models.push({
              providerID: String(info.id),
              providerName: info.name,
              modelID: String(model.id),
              name: model.name,
              ...(model.family ? { family: model.family } : {}),
              status: String(model.status),
              variants: Object.keys(model.variants ?? {}).sort(),
            })
          }
        }

        models.sort(compareModels)
        // Enrich only when this workspace exposes Go models. Explicit catalog
        // requests participate in the shared refresh/retry gate; peek alone
        // would allow a busy OXP-only client to retain stale rates indefinitely.
        const goRequested = models.some((model) => model.providerID === GO_PROVIDER_ID)
        const goSnapshot = goRequested
          ? deterministicTestRuntime()
            ? GoCapacityPrior.cache.peek()
            : yield* GoCapacityPrior.cache
                .get()
                .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
          : undefined
        const go = goSnapshot ? buildGoEconomics(goSnapshot) : undefined
        const enriched = go
          ? models.map((model): OxpModelCatalog.Model =>
              model.providerID === GO_PROVIDER_ID
                ? { ...model, economics: go.model(model.modelID) }
                : model,
            )
          : models
        return { models: enriched, ...(go ? { economics: go.provenance } : {}) }
      })
    },
    "Native workspace model catalog failed",
  ).pipe(
    Effect.catchCause((cause) =>
      recoverCachedCatalog(cause, readCachedOutsideInstance, target.signal, failedStage),
    ),
  )
}

export const layer = Layer.succeed(
  OxpModelCatalog.Service,
  OxpModelCatalog.Service.of({ list }),
)

export * as OxpModelCatalogV1 from "./model-catalog-v1"