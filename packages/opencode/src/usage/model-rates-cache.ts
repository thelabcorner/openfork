import type { ModelsDev } from "@opencode-ai/core/models-dev"
import { buildRates, type ModelRates } from "./valuation"
import { createGoValuation, type GoCatalogSnapshot, type GoValuation } from "./go-valuation"

/**
 * Memoize rate projection by the authoritative immutable catalog snapshot.
 * ModelsDev.get() returns the same snapshot until refresh invalidates it,
 * then publishes a different object. Never memoize across different objects
 * and never suppress the source's refresh / network lifecycle.
 */
export function makeUsageRatesCache() {
  let catalog: Record<string, ModelsDev.Provider> | undefined
  let rates: Map<string, ModelRates> | undefined
  return (next: Record<string, ModelsDev.Provider>): Map<string, ModelRates> => {
    if (next !== catalog || !rates) {
      catalog = next
      rates = buildRates(next)
    }
    return rates
  }
}

/**
 * Memoize Go valuation by the immutable capacity snapshot. `cache.get()`
 * publishes a new snapshot object on refresh; the same snapshot always reuses
 * one decoded model index.
 */
export function makeGoValuationCache() {
  let snapshot: GoCatalogSnapshot | undefined
  let valuation: GoValuation | undefined
  return (next: GoCatalogSnapshot): GoValuation => {
    if (next !== snapshot || !valuation) {
      snapshot = next
      valuation = createGoValuation(next)
    }
    return valuation
  }
}

