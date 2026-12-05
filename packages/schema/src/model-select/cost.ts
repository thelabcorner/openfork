// Shared cheapness / cost helpers — the single source of truth for "which model
// is cheaper" across the app (§2-3 of cheapness-v2-usage-yield-proposal).
//
// This file intentionally stays tiny: the heavy economics live in the pure
// `model-usage-yield.ts` engine (workload corpus, median, regimes). This shim
// merely exposes the synchronous comparators and display helpers that UI
// components (selector, manage dialog, models panel) need without awaiting a
// fetch, and re-exports the yield engine's public surface for async callers.
//
// For synchronous Solid memos (`Array.sort`) the comparator falls back to the
// pinned 16-tuple corpus so ranking is available immediately; callers that
// already own a live corpus (via `getUsageTables()`) can pass it in to upgrade
// the sort to the current live workload without changing call sites.

import type { ModelCost, PricingRegime, Workload } from "./usage-yield"
import {
  FALLBACK_WORKLOAD_CORPUS,
  FALLBACK_CORPUS_FINGERPRINT,
  PERSONAL_MIN_SAMPLES,
  buildStandardWorkloadCorpus,
  classifyMonetaryClass,
  compareModelsByUsageYield,
  compilePricingRegimes,
  priceWorkloadExpected,
} from "./usage-yield"
import { freeTierOf, hasPublishedPricing, isUnlimitedModel } from "./badges"
import { barePricingModelID } from "../model-account-identity"
import type { UsageProfile } from "./usage-profile"
import { bigramCounts, normalizeModelName, similarityWithCounts } from "./string-similarity"

/**
 * Canonical key for the pricing-fallback maps. Transport decorations (`@wb-`,
 * `@zen-`, `#ctx-<n>`) are routing/context metadata, not part of a model's
 * per-token price: the same model at any context window or account has the
 * same rate. Keying fallbacks by the bare id lets a decorated usage row resolve
 * to its priced sibling for every provider, not just one special case.
 */
const pricingKey = (modelID: string) => barePricingModelID(modelID)

export type { ModelCost, Workload }
export { FALLBACK_WORKLOAD_CORPUS, FALLBACK_CORPUS_FINGERPRINT, classifyMonetaryClass, compareModelsByUsageYield }

export type CheapnessModel = {
  id: string
  name: string
  family?: string
  provider: { id: string; name?: string }
  cost: ModelCost
  /** Context window the model accepts; a typical request above it cannot be served. */
  limit?: { context?: number }
}

// ---------------------------------------------------------------------------
//  Model ranking: cheapest first
//
//  Every model is priced on the SAME request mix: the user's own typical request
//  when it is known, otherwise the standardized coding corpus. That makes one
//  number orderable across models, and it is the same $/request the picker shows
//  as requests per $1, so the order always agrees with the visible figure.
//
//  Ties in price are broken by how well the price is known: recorded (you have
//  used the model) > calculated (the provider's complete price list) > listed
//  (a borrowed price, or a discounted re-read price that was assumed).
//
//  Recorded per-model dollars are deliberately NOT a price. They are what each
//  model cost for the request sizes you sent it, so models are not comparable on
//  them. Using them as the price made the order depend on your request history.
// ---------------------------------------------------------------------------

/** Your own recorded cost per request for one `provider:model`. */
export type RecordedCost = { cost: number; count: number }

export type RankingBasis = {
  /** The request mix every model is priced on. One workload is one typical
   * request; several are reduced to their median. Omitted: the standardized corpus. */
  workloads?: readonly Workload[]
  /** Context-threshold price rows keyed by `provider:model`. */
  thresholdPricing?: Map<string, Array<{ thresholdTokens: number; operator: "<=" | ">"; cost: ModelCost }>>
  /** Borrowed prices for models that publish none of their own. */
  pricingFallback?: Map<string, ModelCost>
  /** Your recorded costs. Only breaks exact price ties; never changes a price. */
  recorded?: ReadonlyMap<string, RecordedCost>
}

export type PriceConfidence = "recorded" | "calculated" | "listed"

const CONFIDENCE_RANK: Record<PriceConfidence, number> = { recorded: 0, calculated: 1, listed: 2 }

/**
 * How well a model's own price is known, strongest evidence first:
 * - recorded: you have used it (at least PERSONAL_MIN_SAMPLES recorded requests).
 * - calculated: the provider publishes a complete price list, including the
 *   discounted re-read price.
 * - listed: the price is borrowed from another provider, or the discounted
 *   re-read price is missing and was assumed to equal the normal input price.
 */
export function priceConfidence(model: CheapnessModel, basis: RankingBasis = {}): PriceConfidence {
  const recorded = basis.recorded?.get(`${model.provider.id}:${model.id}`)
  if (recorded && recorded.count >= PERSONAL_MIN_SAMPLES) return "recorded"
  const cache = model.cost.cache
  if (!hasPublishedPricing(model.cost) || !cache || cache.readAssumed) return "listed"
  return "calculated"
}

/** True when the provider published no discounted re-read price, so the normal input price is used. */
export function readPriceAssumed(cost: { cache?: unknown } | undefined): boolean {
  return (cost?.cache as { readAssumed?: boolean } | undefined)?.readAssumed === true
}

const monetaryTier = { "quota-exempt": 0, "free-limited-known": 1, "free-limited-unknown": 2, paid: 3 } as const

type Rank = {
  /** Monetary class: quota-exempt, then free-known, free-unknown, paid. */
  tier: number
  /** Paid: 0 priced and fits the typical request, 1 priced but the typical
   * request is larger than its context window, 2 unpriced. Free: 0 has an
   * inferred value, 1 none. */
  group: number
  /** Paid: expected $/request. Free with an inferred value: the negated value,
   * so the better deal sorts first. */
  price: number
  confidence: number
  name: string
  id: string
  provider: string
}

function resolveBasis(basis: RankingBasis) {
  const workloads = basis.workloads && basis.workloads.length > 0 ? basis.workloads : FALLBACK_WORKLOAD_CORPUS
  let maxContext = 0
  for (const workload of workloads) if (workload.contextTokens > maxContext) maxContext = workload.contextTokens
  return { workloads, maxContext }
}
type ResolvedBasis = ReturnType<typeof resolveBasis>

/** Expected $/request of the basis request mix under one model's own price row. */
function expectedPrice(
  model: CheapnessModel,
  cost: ModelCost,
  workloads: readonly Workload[],
  thresholds: Array<{ thresholdTokens: number; operator: "<=" | ">"; cost: ModelCost }> | undefined,
): number {
  const regimes = compilePricingRegimes(model as CheapnessModel & { provider: { id: string } }, cost, thresholds)
  return medianPriceForRegimes(workloads, regimes, undefined)
}

function rankOf(model: CheapnessModel, basis: RankingBasis, resolved: ResolvedBasis): Rank {
  const klass = classifyMonetaryClass({ id: model.id, name: model.name, provider: model.provider, cost: model.cost })
  const base = {
    tier: monetaryTier[klass],
    confidence: CONFIDENCE_RANK[priceConfidence(model, basis)],
    name: model.name,
    id: model.id,
    provider: model.provider.id,
  }
  const thresholds = basis.thresholdPricing?.get(`${model.provider.id}:${model.id}`)
  const effective = hasPublishedPricing(model.cost) ? model.cost : basis.pricingFallback?.get(model.id)
  if (klass !== "paid") {
    // A free model costs $0, but a published sibling price still says which free
    // deal is better, so it orders inside its tier. It never changes the tier.
    if (!effective) return { ...base, group: 1, price: 0 }
    const value = expectedPrice(model, effective, resolved.workloads, thresholds)
    if (!Number.isFinite(value)) return { ...base, group: 1, price: 0 }
    return { ...base, group: 0, price: -value }
  }
  if (!effective || !hasPublishedPricing(effective)) return { ...base, group: 2, price: 0 }
  const price = expectedPrice(model, effective, resolved.workloads, thresholds)
  if (!Number.isFinite(price)) return { ...base, group: 2, price: 0 }
  const limit = model.limit?.context ?? 0
  const overflows = limit > 0 && resolved.maxContext > limit
  return { ...base, group: overflows ? 1 : 0, price }
}

function compareRanks(a: Rank, b: Rank): number {
  if (a.tier !== b.tier) return a.tier - b.tier
  if (a.group !== b.group) return a.group - b.group
  if (a.price !== b.price) return a.price < b.price ? -1 : 1
  if (a.confidence !== b.confidence) return a.confidence - b.confidence
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id) || a.provider.localeCompare(b.provider)
}

/** Pairwise form of `sortByCheapness`, on the same basis and the same order. */
export function compareByCheapness(a: CheapnessModel, b: CheapnessModel, basis: RankingBasis = {}): number {
  if (a.provider.id === b.provider.id && a.id === b.id) return 0
  const resolved = resolveBasis(basis)
  return compareRanks(rankOf(a, basis, resolved), rankOf(b, basis, resolved))
}

/** Pre-size the short-lived median buffer: no callback allocation or growing
 * array in the paid ranking hot path. The median owns and mutates this buffer. */
function medianPriceForRegimes(corpus: readonly Workload[], regimes: PricingRegime[], hitRate: number | undefined): number {
  const values = new Array<number>(corpus.length)
  for (let index = 0; index < corpus.length; index++) {
    values[index] = priceWorkloadExpected(corpus[index]!, regimes, hitRate)
  }
  return medianCost(values)
}

/**
 * Expected-linear-time selection for a freshly materialized workload-cost array.
 * Mutates `values`: callers produce this array exclusively for the reduction.
 *
 * Sorting the full corpus used to pay O(K log K) for every model (and clone
 * the array first) although only its central order statistic is needed.
 * Typical K is 16, capped at 64 by the workload builder. A NaN input retains
 * the historical Array.sort comparator behavior instead of poisoning a pivot.
 */
export function medianCost(values: number[]): number {
  if (values.length === 0) return 0
  for (const value of values) {
    if (!Number.isNaN(value)) continue
    values.sort((x, y) => x - y)
    const midpoint = values.length >> 1
    return values.length % 2 === 0 ? (values[midpoint - 1]! + values[midpoint]!) / 2 : values[midpoint]!
  }
  const nth = values.length >> 1
  let left = 0
  let right = values.length - 1
  while (left < right) {
    const pivot = values[(left + right) >> 1]!
    let i = left
    let j = right
    while (i <= j) {
      while (values[i]! < pivot) i++
      while (values[j]! > pivot) j--
      if (i > j) break
      const previous = values[i]!
      values[i] = values[j]!
      values[j] = previous
      i++
      j--
    }
    if (nth <= j) right = j
    else if (nth >= i) left = i
    else break
  }
  const upper = values[nth]!
  if (values.length % 2 !== 0) return upper
  let lower = Number.NEGATIVE_INFINITY
  for (let i = 0; i < nth; i++) if (values[i]! > lower) lower = values[i]!
  return (lower + upper) / 2
}

/**
 * Cheapest first, for a whole list. Each model is priced once and then the list
 * is sorted, so this costs one pricing pass per model, not one per comparison.
 */
export function sortByCheapness(models: CheapnessModel[], basis: RankingBasis = {}): CheapnessModel[] {
  const resolved = resolveBasis(basis)
  const ranked = models.map((model) => ({ model, rank: rankOf(model, basis, resolved) }))
  ranked.sort((a, b) => compareRanks(a.rank, b.rank))
  return ranked.map(({ model }) => model)
}

/**
 * Pricing fallback (§pricing-fallback): same model across providers is ~same
 * cost (except openrouter). Build a map modelId → ModelCost from the first
 * published sibling, preferring non-openrouter sources. Used when a model's
 * own provider has no published pricing — we borrow the sibling's price
 * instead of treating it as unpriced/last.
 */
export function buildPricingFallbackMap(models: CheapnessModel[]): Map<string, ModelCost> {
  const map = new Map<string, ModelCost>()
  const isOpenRouter = (m: CheapnessModel) => m.provider.id === "openrouter"
  for (const m of models) {
    if (!hasPublishedPricing(m.cost)) continue
    const key = pricingKey(m.id)
    const existing = map.get(key)
    if (!existing) {
      map.set(key, m.cost)
      continue
    }
    // Prefer non-openrouter: if current is non-OR, overwrite; if current is OR, never overwrite a non-OR entry.
    if (!isOpenRouter(m)) {
      map.set(key, m.cost)
    }
  }
  return map
}

export type FuzzyPricingMatch = { cost: ModelCost; score: number; donorId: string }

// Multiset signature, not a fuzzy hash: Dice=1 iff both normalized strings
// have exactly the same character-bigram counts. Exact signatures protect
// first-donor/non-OpenRouter tie behavior even for distinct anagram strings.
function bigramSignature(counts: Map<string, number>): string {
  return [...counts].sort((a, b) => a[0].localeCompare(b[0])).map(([gram, count]) => `${gram}:${count}`).join("|")
}

/**
 * Fuzzy pricing fallback: for a model with no published pricing and no exact
 * model-id sibling (`buildPricingFallbackMap` already covers that case), find
 * the best name-matching PAID model — any provider — and borrow its price.
 * Catches free-tier variants that ship under a different id than their paid
 * counterpart (e.g. "hy3" vs "hy3-free"), which exact-id matching can't see.
 *
 * Purely additive to `buildPricingFallbackMap`: never call this in place of
 * it, only to fill gaps it leaves (see `mergePricingFallbacks`, which always
 * prefers an exact match over a fuzzy one). Ties prefer non-openrouter donors,
 * mirroring `buildPricingFallbackMap`'s preference.
 *
 * Computes exact multiset-Dice overlaps using an inverted bigram posting index,
 * without allocating candidate Sets, sorting candidates, or repeatedly
 * intersecting per-donor Maps. For threshold t and query bigram count A,
 * valid donors have B in [tA/(2-t), A(2-t)/t]. Reused typed-array stamps
 * accumulate min(queryCount, donorCount) for every shared bigram; one stable
 * donor-order pass resolves scores and preserves the original tie semantics.
 * This is exact, including duplicated bigrams; there is no recall loss.
 */
export function buildFuzzyPricingFallbackMap(
  models: CheapnessModel[],
  threshold = 0.75,
  exactCovered?: { has(id: string): boolean },
): Map<string, FuzzyPricingMatch> {
  // Exact donor/group deduplication avoids doing the same fuzzy work for each
  // provider replica of a model.
  const donorByKey = new Map<string, CheapnessModel>()
  const queryGroups = new Map<string, CheapnessModel[]>()
  for (const model of models) {
    const published = hasPublishedPricing(model.cost)
    // Exact coverage comes from a fully built published-donor map. A covered
    // unpriced row is dead work even before expensive name normalization.
    // Use the same bare pricing key the exact map is keyed by so a decorated
    // alias is recognised as covered by its bare sibling.
    if (!published && exactCovered?.has(pricingKey(model.id))) continue
    const key = normalizeModelName(model.name || model.id)
    if (!key) continue
    if (published) {
      const current = donorByKey.get(key)
      if (!current || (current.provider.id === "openrouter" && model.provider.id !== "openrouter")) {
        donorByKey.set(key, model)
      }
    } else {
      // The merged consumer always prefers exact-id published prices. A query
      // whose id is already covered cannot contribute to that merged result;
      // skip only the query, never published donors needed by other models.
      // Standalone callers omit exactCovered and retain historical behavior.
      const group = queryGroups.get(key)
      if (group) group.push(model)
      else queryGroups.set(key, [model])
    }
  }
  const result = new Map<string, FuzzyPricingMatch>()
  if (donorByKey.size === 0 || queryGroups.size === 0 || threshold > 1) return result

  const donors = Array.from(donorByKey, ([key, model]) => ({
    key,
    model,
    length: key.length - 1,
    counts: bigramCounts(key),
  }))
  // Most provider catalogs replicate the same model name under both free and
  // paid SKUs. Such queries have a known maximum score of 1; the expensive
  // posting traversal is unnecessary. Only construct signature groups when at
  // least one exact normalized donor exists among the queries. A signature
  // group preserves exhaustive-scan tie behavior, including bigram anagrams.
  let perfectDonors: Map<string, CheapnessModel> | undefined
  let hasDirectDonor = false
  if (Number.isFinite(threshold) && threshold <= 1) {
    for (const query of queryGroups.keys()) {
      if (query.length < 2 || !donorByKey.has(query)) continue
      hasDirectDonor = true
      break
    }
  }
  if (hasDirectDonor) {
    perfectDonors = new Map()
    for (const donor of donors) {
      if (donor.key.length < 2) continue
      const signature = bigramSignature(donor.counts)
      const current = perfectDonors.get(signature)
      if (!current || (current.provider.id === "openrouter" && donor.model.provider.id !== "openrouter")) {
        perfectDonors.set(signature, donor.model)
      }
    }
  }
  // Posting counts encode a multiset, not just existence: repeated bigrams
  // contribute min(queryCount, donorCount) to exact Dice overlap.
  // When every query has an exact normalized donor, the perfect-signature
  // lookup already proves the global maximal Dice score of 1. Constructing a
  // postings index for that catalog would be pure cold-open overhead. Likewise,
  // threshold<=0 must scan even zero-overlap donors, so postings are unused.
  let needPostings = false
  if (threshold > 0) {
    for (const query of queryGroups.keys()) {
      if (query.length < 2 || donorByKey.has(query)) continue
      needPostings = true
      break
    }
  }
  const postings = new Map<string, Array<{ index: number; count: number }>>()
  if (needPostings) {
    for (let index = 0; index < donors.length; index++) {
      for (const [gram, count] of donors[index]!.counts) {
        const list = postings.get(gram)
        if (list) list.push({ index, count })
        else postings.set(gram, [{ index, count }])
      }
    }
  }

  // Reused stamp arrays eliminate one candidate Set + numeric sort + Map scan
  // per query. Traverse donors in original insertion order to preserve exact
  // previous tie-breaking (including OpenRouter/non-OpenRouter preferences).
  const overlaps = new Uint32Array(donors.length)
  const marks = new Uint32Array(donors.length)
  const touched: number[] = []
  let generation = 0
  for (const [query, group] of queryGroups) {
    const counts = bigramCounts(query)
    const queryLength = query.length - 1
    let best: { model: CheapnessModel; score: number } | undefined
    if (perfectDonors && query.length >= 2 && donorByKey.has(query)) {
      const perfect = perfectDonors.get(bigramSignature(counts))
      if (perfect) best = { model: perfect, score: 1 }
    }
    // A perfect score is maximal and cannot be improved by another donor.
    if (!best && threshold <= 0) {
      // Keep the public threshold=0 contract: even a zero-Dice donor can win.
      for (const donor of donors) {
        const score = similarityWithCounts(query, counts, donor.key, donor.counts)
        if (score < threshold) continue
        if (
          !best ||
          score > best.score ||
          (score === best.score && best.model.provider.id === "openrouter" && donor.model.provider.id !== "openrouter")
        ) best = { model: donor.model, score }
      }
    } else if (!best && query.length < 2) {
      const donor = donorByKey.get(query)
      if (donor) best = { model: donor, score: 1 }
    } else if (!best) {
      const minLength = Math.ceil((threshold * queryLength) / (2 - threshold) - 1e-12)
      const maxLength = Math.floor((queryLength * (2 - threshold)) / threshold + 1e-12)
      generation++
      touched.length = 0
      for (const [gram, queryCount] of counts) {
        const list = postings.get(gram)
        if (!list) continue
        for (const posting of list) {
          const candidate = donors[posting.index]!
          if (candidate.length < minLength || candidate.length > maxLength) continue
          if (marks[posting.index] !== generation) {
            marks[posting.index] = generation
            overlaps[posting.index] = 0
            touched.push(posting.index)
          }
          overlaps[posting.index]! += queryCount < posting.count ? queryCount : posting.count
        }
      }
      const sparse = touched.length * 6 < donors.length
      if (sparse) touched.sort((a, b) => a - b)
      const count = sparse ? touched.length : donors.length
      for (let offset = 0; offset < count; offset++) {
        const index = sparse ? touched[offset]! : offset
        if (marks[index] !== generation) continue
        const donor = donors[index]!
        const score = (2 * overlaps[index]!) / (queryLength + donor.length)
        if (score < threshold) continue
        if (
          !best ||
          score > best.score ||
          (score === best.score && best.model.provider.id === "openrouter" && donor.model.provider.id !== "openrouter")
        ) best = { model: donor.model, score }
      }
    }
    if (!best) continue
    for (const model of group) {
      const key = pricingKey(model.id)
      if (!result.has(key)) result.set(key, { cost: best.model.cost, score: best.score, donorId: best.model.id })
    }
  }
  return result
}

// ---------------------------------------------------------------------------
//  Display helpers
// ---------------------------------------------------------------------------

export type EffectiveCost = { cost: ModelCost; borrowed: boolean; fuzzyScore?: number }

/**
 * Resolves a model's cost for display/ranking: its own published pricing if
 * present, otherwise the exact-id fallback, otherwise the fuzzy-name fallback
 * (exact always wins over fuzzy). `borrowed` is true whenever the cost did
 * not come from the model's own published pricing — callers use it to render
 * the "~" inferred-price prefix. `fuzzyScore` is only set when the fuzzy map
 * supplied the match, so callers can show a confidence hint if desired.
 *
 * The single shared implementation of the "effective cost" idiom that used
 * to be duplicated inline at every price-display call site in
 * dialog-select-model.tsx — extending the fallback maps (e.g. adding fuzzy
 * matching) now upgrades every one of those call sites, and the usage page's
 * valuation views, at once.
 */
export function resolveEffectiveCost(
  model: { id: string; cost: ModelCost },
  exactFallback?: Map<string, ModelCost>,
  fuzzyFallback?: Map<string, FuzzyPricingMatch>,
): EffectiveCost {
  if (hasPublishedPricing(model.cost)) return { cost: model.cost, borrowed: false }
  const key = pricingKey(model.id)
  const exact = exactFallback?.get(key)
  if (exact) return { cost: exact, borrowed: true }
  const fuzzy = fuzzyFallback?.get(key)
  if (fuzzy) return { cost: fuzzy.cost, borrowed: true, fuzzyScore: fuzzy.score }
  return { cost: model.cost, borrowed: false }
}

/** Merges an exact-id fallback map with a fuzzy-name fallback map, exact
 * always taking priority for any id present in both. */
export function mergePricingFallbacks(
  exact: Map<string, ModelCost> | undefined,
  fuzzy: Map<string, FuzzyPricingMatch> | undefined,
): Map<string, ModelCost> | undefined {
  if (!fuzzy || fuzzy.size === 0) return exact
  const merged = new Map(exact ?? [])
  for (const [id, entry] of fuzzy) if (!merged.has(id)) merged.set(id, entry.cost)
  return merged.size > 0 ? merged : undefined
}

/**
 * Whether a model should be treated as "free" for badge purposes (§10, §19).
 * Thin wrapper over `freeTierOf`, the single owner of free-tier
 * classification, so the badge cannot diverge from the yield ranking
 * (`classifyMonetaryClass`).
 */
export function isFreeModel(model: {
  id: string
  name?: string
  provider: { id: string }
  cost?: { input?: number; output?: number }
}): boolean {
  if (isUnlimitedModel(model)) return true
  return freeTierOf(model) !== undefined
}

/**
 * True when we have enough pricing data to produce a finite yield (§25).
 * Image-gen models (all zero) return false → sorted last, shown as "—".
 */
export function hasPricingForYield(cost: ModelCost | undefined): boolean {
  if (!cost) return false
  return hasPublishedPricing(cost) || cost.cache.read > 0
}

/**
 * Build a live workload corpus from Go profiles (§5.1-7). Pass the result's
 * `.corpus` into `compareByCheapness` to upgrade the sort from fallback to
 * live without changing the comparator contract.
 */
export function corpusFromProfiles(profiles: UsageProfile[]) {
  return buildStandardWorkloadCorpus(profiles)
}
