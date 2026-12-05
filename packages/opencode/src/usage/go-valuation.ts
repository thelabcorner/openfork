// Backend valuation for the official OpenCode Go catalog.
//
// Capacity and OXP both consume GoCapacityPrior.cache, but usage analytics
// historically valued OpenCode Go rows from a flat models.dev cost card. That
// drops the catalog's context thresholds, UTC schedules and multipliers. This
// module is the one backend projection that reuses the shared schema decoder
// (`priceTokens`) at the settlement instant, so summaries and OXP model economics
// cannot drift into a second pricing table.
import type { CatalogModel, GoPlan, GoWindow, Tokens } from "@opencode-ai/schema/model-select/go-catalog"
import {
  WINDOW_FRACTIONS,
  isQuotaExempt,
  minimumPlan,
  priceTokens,
} from "@opencode-ai/schema/model-select/go-catalog"
import { barePricingModelID } from "@opencode-ai/schema/model-account-identity"

export const GO_PROVIDER_ID = "opencode-go"

/**
 * Structural subset of `GoCapacityPrior.Snapshot`. Keeping this structural keeps
 * the valuation pure and avoids importing the capacity runtime into usage tests.
 */
export type GoCatalogSnapshot = {
  readonly status: "ok" | "stale" | "error"
  readonly fetchedAt: number
  /** Present on current snapshots; old replay fixtures may only carry per-model entries. */
  readonly catalog?: readonly CatalogModel[]
  readonly models: readonly {
    readonly modelID: string
    readonly catalog?: CatalogModel
    readonly referenceCost?: number
    readonly requests?: Readonly<Record<GoWindow, { readonly standard: number }>>
  }[]
}

export type GoValuationProvenance = {
  readonly source: "opencode-go-catalog"
  readonly status: "ok" | "stale" | "error"
  readonly fetchedAt: number
  readonly catalogModels: number
}

export type GoPrice =
  | {
      readonly kind: "priced"
      readonly cost: number
      readonly quotaExempt: boolean
      /** Catalog-derived cache-read savings when every input is representable. */
      readonly cacheSavings?: number
    }
  | {
      readonly kind: "unknown"
      readonly reason: "model-not-in-catalog" | "unrepresentable"
    }

export type GoValuation = {
  readonly provenance: GoValuationProvenance
  /** Price an exact settled instant; no weekly average or flat fallback. */
  readonly price: (modelID: string, tokens: Tokens, at: number) => GoPrice
}

function catalogIndex(snapshot: GoCatalogSnapshot) {
  const byID = new Map<string, CatalogModel>()
  for (const model of snapshot.catalog ?? []) byID.set(model.id, model)
  for (const prior of snapshot.models) {
    if (prior.catalog) byID.set(prior.catalog.id, prior.catalog)
  }
  return byID
}

export function createGoValuation(snapshot: GoCatalogSnapshot): GoValuation {
  const byID = catalogIndex(snapshot)
  return {
    provenance: {
      source: "opencode-go-catalog",
      status: snapshot.status,
      fetchedAt: snapshot.fetchedAt,
      catalogModels: byID.size,
    },
    price: (modelID, tokens, at) => {
      const model = byID.get(barePricingModelID(modelID))
      if (!model) return { kind: "unknown", reason: "model-not-in-catalog" }
      if (isQuotaExempt(model)) {
        return { kind: "priced", cost: 0, quotaExempt: true, cacheSavings: 0 }
      }
      const cost = priceTokens(model, tokens, at)
      if (cost === undefined) return { kind: "unknown", reason: "unrepresentable" }
      // Compare the same request priced as fresh input at the same context and
      // UTC instant. This keeps conditional pricing and multipliers consistent.
      const cacheSavings =
        tokens.cacheRead > 0
          ? priceTokens(
              model,
              { ...tokens, input: tokens.input + tokens.cacheRead, cacheRead: 0 },
              at,
            )
          : 0
      return {
        kind: "priced",
        cost,
        quotaExempt: false,
        ...(cacheSavings === undefined
          ? {}
          : { cacheSavings: Math.max(0, cacheSavings - cost) }),
      }
    },
  }
}

export type GoCatalogEconomics = GoValuationProvenance & {
  /** Public catalog publishes per-plan allowances; no account plan evidence is assumed. */
  readonly planBasis: "minimum-published"
}

export type GoModelEconomics = {
  readonly modelID: string
  readonly found: boolean
  readonly quotaExempt: boolean
  readonly minimumPlan: GoPlan | null
  /** Minimum published monthly allowance, not an account-specific balance. */
  readonly allowanceUSD: number | null
  readonly windowsUSD: Readonly<Record<GoWindow, number>> | null
  /** Median standardized-workload price; null when the catalog cannot price it. */
  readonly referenceCostUSD: number | null
  /** Standardized-workload requests per window at the minimum published plan. */
  readonly referenceRequests: Readonly<Record<GoWindow, number>> | null
  /** Published base price before context/time overrides; never silently flattened. */
  readonly basePrice: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number | null
    readonly cacheWrite: number | null
  } | null
  /** True when prices can depend on context, UTC schedule or multipliers. */
  readonly conditional: boolean
}

export type GoEconomics = {
  readonly provenance: GoCatalogEconomics
  readonly model: (modelID: string) => GoModelEconomics
}

function windows<T>(value: (window: GoWindow) => T): Readonly<Record<GoWindow, T>> {
  return Object.fromEntries(
    (["5h", "week", "month"] as const).map((window) => [window, value(window)]),
  ) as Readonly<Record<GoWindow, T>>
}

const missing = (modelID: string): GoModelEconomics => ({
  modelID,
  found: false,
  quotaExempt: false,
  minimumPlan: null,
  allowanceUSD: null,
  windowsUSD: null,
  referenceCostUSD: null,
  referenceRequests: null,
  basePrice: null,
  conditional: false,
})

export function buildGoEconomics(snapshot: GoCatalogSnapshot): GoEconomics {
  const byID = catalogIndex(snapshot)
  const priorByID = new Map(snapshot.models.map((prior) => [prior.modelID, prior] as const))
  const provenance: GoCatalogEconomics = {
    source: "opencode-go-catalog",
    status: snapshot.status,
    fetchedAt: snapshot.fetchedAt,
    catalogModels: byID.size,
    planBasis: "minimum-published",
  }
  return {
    provenance,
    model: (modelID) => {
      const id = barePricingModelID(modelID)
      const model = byID.get(id)
      if (!model) return missing(modelID)
      const plan = minimumPlan(model) ?? null
      const allowance = plan ? (model.monthlyUsage?.[plan] ?? null) : null
      const pricing = model.pricing
      const prior = priorByID.get(model.id) ?? priorByID.get(id)
      return {
        modelID,
        found: true,
        quotaExempt: isQuotaExempt(model),
        minimumPlan: plan,
        allowanceUSD: allowance,
        windowsUSD:
          allowance === null
            ? null
            : windows((window) => allowance * WINDOW_FRACTIONS[window]),
        referenceCostUSD: prior?.referenceCost ?? null,
        referenceRequests:
          prior?.requests === undefined
            ? null
            : windows((window) => prior.requests![window].standard),
        basePrice: pricing
          ? {
              input: pricing.input.base.price,
              output: pricing.output.base.price,
              cacheRead: pricing.input.base.read ?? null,
              cacheWrite: pricing.input.base.write ?? null,
            }
          : null,
        conditional: pricing
          ? pricing.input.overrides.length > 0 ||
            pricing.output.overrides.length > 0 ||
            pricing.multipliers.length > 0
          : false,
      }
    },
  }
}
