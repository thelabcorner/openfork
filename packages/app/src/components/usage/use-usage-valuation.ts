import { createMemo, type Accessor } from "solid-js"
import { useQuery } from "@tanstack/solid-query"
import { useServerSDK } from "@/context/server-sdk"
import {
  buildFuzzyPricingFallbackMap,
  buildPricingFallbackMap,
  mergePricingFallbacks,
  resolveEffectiveCost,
  type CheapnessModel,
  type EffectiveCost,
} from "@/utils/model-cost"
import { barePricingModelID } from "@/utils/model-account-identity"
import { computeSubsidy, type SubsidyReport, type SubsidyUsageRow } from "@/utils/usage-subsidy"

export type ValuationProvider = {
  id: string
  name?: string
  models: Record<
    string,
    | {
        id?: string
        name?: string
        family?: string
        cost?: Partial<CheapnessModel["cost"]>
      }
    | undefined
  >
}

export type UsageValuation = {
  catalog: Accessor<CheapnessModel[]>
  catalogByKey: Accessor<Map<string, CheapnessModel>>
  exactFallback: Accessor<ReturnType<typeof buildPricingFallbackMap> | undefined>
  fuzzyFallback: Accessor<ReturnType<typeof buildFuzzyPricingFallbackMap> | undefined>
  /** Exact-then-fuzzy merged map, in the shape `sortByCheapness` expects. */
  mergedFallback: Accessor<Map<string, import("@/utils/model-cost").ModelCost> | undefined>
  /** Free/subsidised usage valued against the merged fallback chain. */
  subsidy: Accessor<SubsidyReport>
  /** Best-known rate card for a usage row, with `borrowed` set when inferred. */
  effectiveCostFor: (providerID: string, modelID: string) => EffectiveCost
  /** Catalog display name for a usage row, falling back to the raw model id. */
  nameFor: (providerID: string, modelID: string) => string
  /** False while the provider catalog is empty — nothing can be priced, and
   * callers must say so rather than render a confident $0. */
  catalogReady: Accessor<boolean>
}

/** Provider catalogs are user-extensible (custom providers, v1 configs), so a
 * model can arrive with a partial or absent cost block. Everything downstream
 * reads `cache.read`/`cache.write` unconditionally, so normalise once here. */
function normalizeCost(cost: Partial<CheapnessModel["cost"]> | undefined): CheapnessModel["cost"] {
  return {
    input: cost?.input ?? 0,
    output: cost?.output ?? 0,
    cache: {
      read: cost?.cache?.read ?? 0,
      write: cost?.cache?.write ?? 0,
      ...(cost?.cache?.readAssumed ? { readAssumed: true } : {}),
    },
  }
}

function mergeProviders(global: Iterable<ValuationProvider>, scoped: readonly ValuationProvider[]) {
  const merged = new Map<string, ValuationProvider>()
  for (const provider of [...global, ...scoped]) {
    const previous = merged.get(provider.id)
    merged.set(
      provider.id,
      previous ? { ...previous, ...provider, models: { ...previous.models, ...provider.models } } : provider,
    )
  }
  return [...merged.values()]
}

function toCatalog(providers: readonly ValuationProvider[]): CheapnessModel[] {
  return providers.flatMap((provider) =>
    Object.entries(provider.models).flatMap(([modelID, model]) =>
      model
        ? [
            {
              id: model.id ?? modelID,
              // Catalogs append this routing marker; it is not part of the
              // model's identity and makes fuzzy sibling matching less useful.
              name: (model.name ?? model.id ?? modelID).replace("(latest)", "").trim(),
              family: model.family,
              provider: { id: provider.id, name: provider.name },
              cost: normalizeCost(model.cost),
            },
          ]
        : [],
    ),
  )
}

function sameIdentities(
  previous: readonly { providerID: string; modelID: string }[],
  next: ReadonlyMap<string, { providerID: string; modelID: string }>,
) {
  return (
    previous.length === next.size &&
    previous.every((item) => next.has(`${item.providerID}\u0000${item.modelID}`))
  )
}

/**
 * Shared pricing/valuation state for aggregate usage and session context.
 *
 * The global catalog is observed directly instead of through the global store
 * snapshot. This matters on directory-agnostic routes such as /usage: the
 * store can still be empty while its deferred provider query already has data.
 * A session may additionally supply its directory-scoped providers so custom
 * models remain identifiable and priceable.
 */
export function createUsageValuation(
  rows: Accessor<readonly SubsidyUsageRow[]>,
  scopedProviders: Accessor<readonly ValuationProvider[]> = () => [],
  options: { globalCatalog?: boolean; enabled?: Accessor<boolean> } = {},
): UsageValuation {
  const serverSDK = useServerSDK()
  const pricingQuery = useQuery(() => ({
    queryKey: [serverSDK().scope, "usage", "pricing-catalog"],
    enabled: options.globalCatalog !== false && (options.enabled?.() ?? true),
    staleTime: 5 * 60_000,
    queryFn: async () =>
      (await serverSDK().client.usage.pricingCatalog({ throwOnError: true })).data ?? { models: [] },
  }))

  const catalog = createMemo(() => {
    const map = new Map<string, CheapnessModel>()
    if (options.globalCatalog !== false) {
      for (const model of pricingQuery.data?.models ?? []) {
        map.set(`${model.providerID}:${model.modelID}`, {
          id: model.modelID,
          name: model.name.replace("(latest)", "").trim(),
          family: model.family,
          provider: { id: model.providerID, name: model.providerName },
          cost: model.cost,
        })
      }
    }
    // Explicit workspace providers override the process-global pricing entry
    // for that exact identity. Session detail views therefore preserve custom
    // workspace naming/rates without making directory-agnostic Usage depend on
    // workspace provider initialization.
    for (const model of toCatalog(mergeProviders([], scopedProviders()))) {
      map.set(`${model.provider.id}:${model.id}`, model)
    }
    return [...map.values()]
  })

  const catalogByKey = createMemo(() => {
    const map = new Map<string, CheapnessModel>()
    for (const model of catalog()) map.set(`${model.provider.id}:${model.id}`, model)
    return map
  })

  const exactFallback = createMemo(() => {
    const list = catalog()
    if (list.length === 0) return undefined
    const map = buildPricingFallbackMap(list)
    return map.size > 0 ? map : undefined
  })

  // Token totals change throughout a streaming turn, but the identities that
  // need price inference usually do not. Preserve the prior array when those
  // identities are unchanged so fuzzy matching stays off the streaming path.
  const usedModels = createMemo((previous: readonly { providerID: string; modelID: string }[]) => {
    const unique = new Map<string, { providerID: string; modelID: string }>()
    for (const row of rows()) unique.set(`${row.providerID}\u0000${row.modelID}`, row)
    // Skip O(u log u) sorting and reference churn on every streaming usage
    // update unless the distinct model identities actually changed.
    if (sameIdentities(previous, unique)) return previous
    return [...unique.values()].sort(
      (a, b) => a.providerID.localeCompare(b.providerID) || a.modelID.localeCompare(b.modelID),
    )
  }, [])

  const fuzzyFallback = createMemo(() => {
    const list = catalog()
    if (list.length === 0) return undefined

    // The full catalog is a useful donor pool, but only models that appear in
    // the current view need to be fuzzy-match queries. Building the old
    // all-unpriced × all-paid matrix was both unnecessary and very expensive.
    const paid = list.filter((model) => model.cost.input > 0 || model.cost.output > 0)
    const targets = usedModels().flatMap(({ providerID, modelID }) => {
      const bareID = barePricingModelID(modelID)
      const model =
        catalogByKey().get(`${providerID}:${modelID}`) ?? catalogByKey().get(`${providerID}:${bareID}`)
      if (model && (model.cost.input > 0 || model.cost.output > 0)) return []
      if (exactFallback()?.has(bareID)) return []
      return [
        model ?? {
          // Use the bare id so the fuzzy result map (keyed by bare pricing id)
          // is looked up successfully by resolveEffectiveCost for this row.
          id: bareID,
          name: bareID,
          provider: { id: providerID },
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        },
      ]
    })
    if (paid.length === 0 || targets.length === 0) return undefined
    const map = buildFuzzyPricingFallbackMap([...paid, ...targets])
    return map.size > 0 ? map : undefined
  })

  const mergedFallback = createMemo(() => mergePricingFallbacks(exactFallback(), fuzzyFallback()))

  const subsidy = createMemo<SubsidyReport>(() =>
    computeSubsidy({
      rows: rows(),
      catalogByKey: catalogByKey(),
      exactFallback: exactFallback(),
      fuzzyFallback: fuzzyFallback(),
    }),
  )

  const resolveModel = (providerID: string, modelID: string): CheapnessModel =>
    catalogByKey().get(`${providerID}:${modelID}`) ?? {
      id: modelID,
      name: modelID,
      provider: { id: providerID },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    }

  return {
    catalog,
    catalogByKey,
    exactFallback,
    fuzzyFallback,
    mergedFallback,
    subsidy,
    effectiveCostFor: (providerID, modelID) =>
      resolveEffectiveCost(resolveModel(providerID, modelID), exactFallback(), fuzzyFallback()),
    nameFor: (providerID, modelID) => resolveModel(providerID, modelID).name || modelID,
    catalogReady: () => catalog().length > 0,
  }
}
