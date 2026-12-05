// Loads the official public OpenCode Go catalog and projects the portion of
// text-token pricing the browser-safe model selector can represent.
//
// The decoder/evaluator is owned by `./go-catalog` and shared with the server
// capacity service. This module only owns the browser transport policy
// (credentials-free fetch, cache, single-flight, bounded retry, last-good stale
// retention) and the conservative projection into the legacy `PricingEntry` shape.
//
// The retired GitHub `go.mdx` request-profile table is no longer published.
// Profile consumers fall back to the standardized workload corpus instead of a
// stale or fabricated profile snapshot.

import { barePricingModelID } from "../model-account-identity"
import {
  GO_CATALOG_URL,
  decodeCatalog,
  type CatalogModel,
  type PriceOverride,
  type Term,
} from "./go-catalog"

export type UsageProfile = { input: number; cached: number; output: number }
export type UsagePricing = { input: number; output: number; cache: { read: number; write: number } }
type ProfileEntry = { names: string[]; profile: UsageProfile }
export type PricingEntry = {
  names: string[]
  pricing: UsagePricing
  /** Legacy dual-row context tier, e.g. Qwen <=256K vs >256K. */
  threshold?: { operator: "<=" | ">"; tokens: number }
  /** Legacy DeepSeek-style peak vs off-peak row label. */
  timeRegime?: "peak" | "off-peak"
}

type PricingCacheEntry = {
  version: 2
  source: string
  fetchedAt: number
  entries: PricingEntry[]
}

type ModelIdentity = { name: string; family?: string; id: string }
type Tiers = Array<{
  thresholdTokens: number
  operator: "<=" | ">"
  cost: { input: number; output: number; cache: { read: number; write: number } }
}>

const CACHE_VERSION = 2 as const
const PRICING_CACHE_KEY = "openfork.go-catalog-pricing.v1"
const LEGACY_PRICING_CACHE_KEY = "openfork.go-pricing-table.v1"
const LEGACY_PROFILE_CACHE_KEY = "opencode.go-usage-profile.v1"
const CACHE_TTL_MS = 60 * 60 * 1000
const MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000
const RETRY_AFTER_FAILURE_MS = 60 * 1000
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000
const SHRINK_FLOOR = 8
const SHRINK_RATIO = 0.5
const MAX_CONTEXT_PROBE = 4_000_000

let memoryCache: PricingCacheEntry | undefined
let catalogInflight: Promise<PricingEntry[]> | undefined
let retryAfterFailure = 0
let legacyCachesMigrated = false

const finiteRate = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0

const validCacheTimestamp = (time: number) =>
  Number.isFinite(time) && time > 0 && time <= Date.now() + MAX_FUTURE_SKEW_MS

function validPricingEntry(entry: unknown): entry is PricingEntry {
  if (!entry || typeof entry !== "object") return false
  const row = entry as Partial<PricingEntry>
  if (
    !Array.isArray(row.names) ||
    row.names.length === 0 ||
    !row.names.every((name) => typeof name === "string" && name.length > 0)
  ) return false
  const pricing = row.pricing
  if (!pricing || !finiteRate(pricing.input) || !finiteRate(pricing.output)) return false
  const cache = pricing.cache
  if (!cache || !finiteRate(cache.read) || !finiteRate(cache.write)) return false
  if (row.threshold !== undefined) {
    const threshold = row.threshold
    if (!threshold || (threshold.operator !== "<=" && threshold.operator !== ">") || !finiteRate(threshold.tokens))
      return false
  }
  if (row.timeRegime !== undefined && row.timeRegime !== "peak" && row.timeRegime !== "off-peak") return false
  return true
}

function validPricingEntries(entries: unknown): entries is PricingEntry[] {
  return Array.isArray(entries) && entries.length > 0 && entries.every(validPricingEntry)
}

function migrateLegacyCaches() {
  if (legacyCachesMigrated) return
  legacyCachesMigrated = true
  if (typeof localStorage === "undefined") return
  try {
    localStorage.removeItem(LEGACY_PRICING_CACHE_KEY)
    localStorage.removeItem(LEGACY_PROFILE_CACHE_KEY)
  } catch {
    // best-effort migration only
  }
}

function readPricingCache(): PricingCacheEntry | undefined {
  if (memoryCache) return memoryCache
  if (typeof localStorage === "undefined") return undefined
  migrateLegacyCaches()
  try {
    const raw = localStorage.getItem(PRICING_CACHE_KEY)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Partial<PricingCacheEntry>
    if (
      parsed?.version !== CACHE_VERSION ||
      parsed?.source !== GO_CATALOG_URL ||
      typeof parsed?.fetchedAt !== "number" ||
      !validCacheTimestamp(parsed.fetchedAt) ||
      !validPricingEntries(parsed.entries)
    ) {
      localStorage.removeItem(PRICING_CACHE_KEY)
      return undefined
    }
    memoryCache = parsed as PricingCacheEntry
    return memoryCache
  } catch {
    try {
      localStorage.removeItem(PRICING_CACHE_KEY)
    } catch {
      // best-effort corruption cleanup only
    }
    return undefined
  }
}

function writePricingCache(entry: PricingCacheEntry) {
  memoryCache = entry
  if (typeof localStorage === "undefined") return
  migrateLegacyCaches()
  try {
    localStorage.setItem(PRICING_CACHE_KEY, JSON.stringify(entry))
  } catch {
    // quota/private-mode failure cannot prevent in-memory use of the table
  }
}

const isFresh = (entry: PricingCacheEntry) => Date.now() - entry.fetchedAt < CACHE_TTL_MS

function staleEntries(entry: PricingCacheEntry | undefined): PricingEntry[] {
  if (!entry) return []
  return Date.now() - entry.fetchedAt > MAX_STALE_MS ? [] : entry.entries
}

type TermRates = { price: number; read: number; write: number }

function mergeTerm(term: Term, override?: PriceOverride): TermRates | undefined {
  const base = term.base
  const value = override?.value
  const price = value?.price ?? base.price
  if (!finiteRate(price)) return undefined
  const read = value?.read ?? base.read
  const write = value?.write ?? base.write
  // Cache dimensions are optional in the public catalog. Never turn a missing
  // cache price into a free one: fall back to the effective fresh-input rate,
  // matching the shared token-cost conservative fallback.
  return {
    price,
    read: finiteRate(read) ? read : price,
    write: finiteRate(write) ? write : price,
  }
}

function pricingView(
  inputTerm: Term,
  outputTerm: Term,
  inputOverride?: PriceOverride,
  outputOverride?: PriceOverride,
): UsagePricing | undefined {
  const input = mergeTerm(inputTerm, inputOverride)
  const output = mergeTerm(outputTerm, outputOverride)
  if (!input || !output) return undefined
  return { input: input.price, output: output.price, cache: { read: input.read, write: input.write } }
}

function scalePricing(pricing: UsagePricing, factor: number): UsagePricing | undefined {
  if (!Number.isFinite(factor) || factor <= 0) return undefined
  const input = pricing.input * factor
  const output = pricing.output * factor
  const read = pricing.cache.read * factor
  const write = pricing.cache.write * factor
  if (![input, output, read, write].every(finiteRate)) return undefined
  return { input, output, cache: { read, write } }
}

// Recover the threshold of an authoritative decoded predicate by probing it.
// The legacy row shape can only express `context <= X` and `context > X`, so a
// predicate that is not exactly that context-only upper set must be rejected
// rather than flattened into a free or single-rate row.
function contextThreshold(when: PriceOverride["when"], upper: number): number | undefined {
  if (when.time) return undefined
  const matches = (context: number) => when.test({ context, day: 0, minute: 0 })
  if (matches(0) || !matches(upper)) return undefined
  let low = 0
  let high = upper
  while (low + 1 < high) {
    const middle = low + Math.floor((high - low) / 2)
    if (matches(middle)) high = middle
    else low = middle
  }
  const first = high
  const threshold = first - 1
  if (threshold < 0 || matches(threshold) || !matches(first)) return undefined
  const below = [0, Math.floor(threshold / 2), threshold]
  if (below.some((context) => matches(context))) return undefined
  const above = [first, first + 1, Math.min(upper, first + 1000), upper]
  if (above.some((context) => !matches(context))) return undefined
  for (const context of [0, threshold, first, upper]) {
    const expected = matches(context)
    for (const day of [0, 3, 6]) {
      for (const minute of [0, 60, 600, 1439]) {
        if (when.test({ context, day, minute }) !== expected) return undefined
      }
    }
  }
  return threshold
}

function isPureTimeRegime(when: PriceOverride["when"]): boolean {
  if (!when.time) return false
  const contexts = [0, 1, 1_000, 100_000, 1_000_000, MAX_CONTEXT_PROBE]
  let hits = 0
  let samples = 0
  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      for (const minute of [0, 30]) {
        const at = (context: number) => when.test({ context, day, minute: hour * 60 + minute })
        const atZero = at(0)
        if (contexts.some((context) => at(context) !== atZero)) return false
        if (atZero) hits++
        samples++
      }
    }
  }
  return hits > 0 && hits < samples
}

function priceRows(model: CatalogModel): PricingEntry[] {
  const pricing = model.pricing
  if (!pricing || model.type !== "chat") return []
  const names = [model.id]
  const inputOverrides = pricing.input.overrides
  const outputOverrides = pricing.output.overrides
  const multipliers = pricing.multipliers

  if (multipliers.length > 0) {
    // A context override combined with a time multiplier is not representable
    // in the legacy row shape. Omit instead of flattening the regimes.
    if (inputOverrides.length > 0 || outputOverrides.length > 0) return []
    if (multipliers.length !== 1) return []
    const multiplier = multipliers[0]
    if (!isPureTimeRegime(multiplier.when)) return []
    const base = pricingView(pricing.input, pricing.output)
    if (!base) return []
    if (multiplier.factor === 1) return [{ names, pricing: base }]
    const scaled = scalePricing(base, multiplier.factor)
    if (!scaled) return []
    const conditioned = multiplier.factor > 1 ? "peak" : "off-peak"
    const other = conditioned === "peak" ? "off-peak" : "peak"
    return [
      { names, pricing: base, timeRegime: other },
      { names, pricing: scaled, timeRegime: conditioned },
    ]
  }

  if (inputOverrides.length === 0 && outputOverrides.length === 0) {
    const flat = pricingView(pricing.input, pricing.output)
    return flat ? [{ names, pricing: flat }] : []
  }

  // A dual-row tier needs one override on each term with the same threshold.
  if (inputOverrides.length !== 1 || outputOverrides.length !== 1) return []
  const upper = Math.max(model.contextLimit ?? 0, MAX_CONTEXT_PROBE)
  const threshold = contextThreshold(inputOverrides[0].when, upper)
  const outputThreshold = contextThreshold(outputOverrides[0].when, upper)
  if (threshold === undefined || outputThreshold === undefined || threshold !== outputThreshold) return []
  const base = pricingView(pricing.input, pricing.output)
  const over = pricingView(pricing.input, pricing.output, inputOverrides[0], outputOverrides[0])
  if (!base || !over) return []
  return [
    { names, pricing: base, threshold: { operator: "<=", tokens: threshold } },
    { names, pricing: over, threshold: { operator: ">", tokens: threshold } },
  ]
}

function pricingRowsFromCatalog(models: CatalogModel[]): PricingEntry[] {
  const rows: PricingEntry[] = []
  for (const model of models) rows.push(...priceRows(model))
  return rows
}

async function fetchCatalogRows(): Promise<PricingEntry[]> {
  // The public endpoint answers GET with `Access-Control-Allow-Origin: *` and
  // requires no credentials; omit them explicitly so a renderer fetch can never
  // attach account material.
  const response = await fetch(GO_CATALOG_URL, {
    method: "GET",
    headers: { Accept: "application/json" },
    credentials: "omit",
    cache: "no-store",
  })
  if (!response.ok) throw new Error(`OpenCode Go catalog request failed: ${response.status}`)
  const raw = JSON.parse(await response.text()) as unknown
  return pricingRowsFromCatalog(decodeCatalog(raw))
}

function suspiciouslyShrunken(next: PricingEntry[], previous: PricingCacheEntry | undefined) {
  if (!previous || previous.entries.length < SHRINK_FLOOR) return false
  return next.length < Math.floor(previous.entries.length * SHRINK_RATIO)
}

async function loadPricingRows(previous: PricingCacheEntry | undefined): Promise<PricingEntry[]> {
  try {
    const rows = await fetchCatalogRows()
    if (!validPricingEntries(rows)) throw new Error("OpenCode Go catalog contained no usable text pricing")
    if (suspiciouslyShrunken(rows, previous)) throw new Error("OpenCode Go catalog shrank unexpectedly")
    writePricingCache({ version: CACHE_VERSION, source: GO_CATALOG_URL, fetchedAt: Date.now(), entries: rows })
    retryAfterFailure = 0
    return rows
  } catch {
    retryAfterFailure = Date.now() + RETRY_AFTER_FAILURE_MS
    return staleEntries(previous)
  }
}

export type UsageTables = { profile: ProfileEntry[]; pricing: PricingEntry[] }

export async function getUsageTables(): Promise<UsageTables> {
  const cached = readPricingCache()
  if (cached && isFresh(cached)) return { profile: [], pricing: cached.entries }
  if (Date.now() < retryAfterFailure && !catalogInflight) {
    return { profile: [], pricing: staleEntries(cached) }
  }
  if (!catalogInflight) {
    catalogInflight = loadPricingRows(cached).finally(() => {
      catalogInflight = undefined
    })
  }
  const pricing = await catalogInflight
  return { profile: [], pricing }
}

export async function getUsageProfileTable(): Promise<ProfileEntry[]> {
  // The public Go request-profile document is retired. Consumers use the
  // standardized workload corpus; the loader must not fabricate profile rows.
  migrateLegacyCaches()
  return []
}

export async function getUsagePricingTable(): Promise<PricingEntry[]> {
  const cached = readPricingCache()
  if (cached && isFresh(cached)) return cached.entries
  return (await getUsageTables()).pricing
}

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "")

function candidateKeys(model: ModelIdentity) {
  const id = model.id ? normalize(barePricingModelID(model.id)) : ""
  const name = model.name ? normalize(model.name) : ""
  const family = model.family ? normalize(model.family) : ""
  return { id, name, family }
}

// Exact matching is ID-only: catalog rows are emitted with exact IDs, and a
// display name can collide with a sibling's normalized ID.
const exactCandidates = (keys: ReturnType<typeof candidateKeys>) => (keys.id ? [keys.id] : [])

const fuzzyCandidates = (keys: ReturnType<typeof candidateKeys>) =>
  [keys.family, keys.name, keys.id].filter((key) => key.length > 0)

export function matchUsageProfile(entries: ProfileEntry[], model: ModelIdentity): UsageProfile | undefined {
  const candidates = fuzzyCandidates(candidateKeys(model))
  for (const entry of entries) {
    for (const rawName of entry.names) {
      const key = normalize(rawName)
      if (key && candidates.some((candidate) => candidate === key || candidate.includes(key) || key.includes(candidate)))
        return entry.profile
    }
  }
  return undefined
}

export function matchUsagePricing(entries: PricingEntry[], model: ModelIdentity): UsagePricing | undefined {
  const keys = candidateKeys(model)
  for (const target of exactCandidates(keys)) {
    for (const entry of entries) {
      if (entry.names.some((name) => normalize(name) === target)) return entry.pricing
    }
  }
  const candidates = fuzzyCandidates(keys)
  for (const entry of entries) {
    for (const rawName of entry.names) {
      const key = normalize(rawName)
      if (key && candidates.some((candidate) => candidate === key || candidate.includes(key) || key.includes(candidate)))
        return entry.pricing
    }
  }
  return undefined
}

export type ThresholdIndex = Array<{ entry: PricingEntry; keys: string[] }>

export function prepareThresholdIndex(entries: PricingEntry[]): ThresholdIndex {
  return entries
    .filter((entry) => !entry.timeRegime && !!entry.threshold)
    .map((entry) => ({ entry, keys: entry.names.map(normalize).filter((key): key is string => !!key) }))
}

function tierOf(entry: PricingEntry): Tiers[number] {
  return {
    thresholdTokens: entry.threshold!.tokens,
    operator: entry.threshold!.operator,
    cost: {
      input: entry.pricing.input,
      output: entry.pricing.output,
      cache: { read: entry.pricing.cache.read, write: entry.pricing.cache.write },
    },
  }
}

export function collectThresholdPricingFromIndex(index: ThresholdIndex, model: ModelIdentity): Tiers | undefined {
  if (index.length === 0) return undefined
  const keys = candidateKeys(model)
  let matched: Tiers | undefined
  // Exact catalog IDs (after stripping transport decorations) win over fuzzy
  // names so `glm-5.3` cannot contribute rows to `glm-5.3-flash`, and names
  // that are prefixes of siblings cannot create a third ambiguous match.
  for (const target of exactCandidates(keys)) {
    const rows = index.filter((row) => row.keys.includes(target))
    if (rows.length === 0) continue
    matched = rows.map((row) => tierOf(row.entry))
    break
  }
  if (!matched) {
    const candidates = fuzzyCandidates(keys)
    if (candidates.length === 0) return undefined
    matched = []
    for (const { entry, keys: rowKeys } of index) {
      const hit = rowKeys.some((key) =>
        candidates.some((candidate) => candidate === key || candidate.includes(key) || key.includes(candidate)),
      )
      if (!hit) continue
      matched.push(tierOf(entry))
      if (matched.length > 2) return undefined
    }
  }
  if (matched.length !== 2) return undefined
  matched.sort((a, b) => a.thresholdTokens - b.thresholdTokens)
  if (
    matched[0].operator !== "<=" ||
    matched[1].operator !== ">" ||
    matched[0].thresholdTokens !== matched[1].thresholdTokens
  )
    return undefined
  return matched
}

/** Convenience wrapper for callers that match a single model once. */
export function collectThresholdPricing(entries: PricingEntry[], model: ModelIdentity): Tiers | undefined {
  return collectThresholdPricingFromIndex(prepareThresholdIndex(entries), model)
}
