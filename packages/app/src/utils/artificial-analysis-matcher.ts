import { splitModelIDForProvider } from "./model-account-identity"
import { bigramCounts, similarityWithCounts } from "./string-similarity"

export type IntelligenceReferenceModel = { slug: string; name: string; creator: string; intelligenceIndex: number }
export type ModelIdentity = {
  id: string
  name: string
  provider: { id: string }
  canonicalModelID?: string
  api?: { id: string }
}

// Creator namespaces, not serving-provider aliases.
const CREATOR_ALIASES = new Map([
  ["qwen", "alibaba"],
  ["xai", "spacexai"],
  ["moonshotai", "kimi"],
  ["moonshot", "kimi"],
  ["zhipuai", "zai"],
  ["zhipu", "zai"],
  ["metallama", "meta"],
  ["reflectionai", "reflection"],
])
const EFFORTS = ["non-reasoning", "reasoning", "minimal", "low", "medium", "high", "xhigh", "max"] as const
type Effort = (typeof EFFORTS)[number]
const PROFILE = /\s*\((non-reasoning|none|reasoning|minimal|low|medium|high|xhigh|max)(?:,\s*default fallback)?\)\s*$/i

// Keep numeric boundaries: 4.10 != 41.0 != 4.1. "+" is a model tier.
const keyOf = (value: string) =>
  (value.toLowerCase().replace(/\+/g, " plus ").match(/[a-z]+|\d+/g) ?? []).join("-")
const creatorKey = (value: string) => {
  const key = keyOf(value).replace(/-/g, "")
  return CREATOR_ALIASES.get(key) ?? key
}

function identityKeys(value: string, creator: string): string[] {
  const key = keyOf(value)
  if (!key) return []
  if (!creator) return [key]
  const tokens = key.split("-")
  let stripped: string | undefined
  for (let i = 1; i < tokens.length; i++) {
    if (creatorKey(tokens.slice(0, i).join("-")) === creator) stripped = tokens.slice(i).join("-")
  }
  return stripped ? [key, stripped] : [key]
}

function displayIdentity(value: string) {
  const profile = value.match(PROFILE)
  const label = profile?.[1]?.toLowerCase()
  const effort = (label === "none" ? "non-reasoning" : label) as Effort | undefined
  return { value: profile ? value.slice(0, profile.index).trim() : value, effort }
}

// Preserve ordered words and contiguous numeric runs. Permit moving a
// version within a name (Claude 4.5 Haiku vs Claude Haiku 4.5), never
// changing the generation, size, qualifier, or creator.
function signature(key: string): string {
  return (key.match(/[a-z]+/g) ?? []).join("-") + ":" + (key.match(/\d+(?:-\d+)*/g) ?? []).join("/")
}

function validDateSuffix(suffix: string) {
  const date = suffix.match(/^(?:(\d{4})-?)?(\d{2})-?(\d{2})$/)
  if (!date) return false
  const year = date[1] ? Number(date[1]) : 2000
  const month = Number(date[2])
  const day = Number(date[3])
  return year >= 2000 && year <= 2099 && month >= 1 && month <= 12 &&
    day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}
function datedRefinement(specific: string, base: string) {
  return !!base && specific.startsWith(base + "-") && validDateSuffix(specific.slice(base.length + 1))
}
function sameRepresentation(a: string, b: string) {
  return a === b || signature(a) === signature(b)
}
function inferredCreator(value: string, creators: ReadonlySet<string>) {
  const tokens = keyOf(value).split("-")
  let result = ""
  for (let i = 1; i < tokens.length; i++) {
    const key = creatorKey(tokens.slice(0, i).join("-"))
    if (creators.has(key)) result = key
  }
  return result
}
function qualified(value: string) {
  const parts = value.trim().split("/")
  if (parts.length > 2 || parts.some((part) => !part.trim())) return
  return { model: parts.at(-1)!, creator: parts.length === 2 ? creatorKey(parts[0]!) : "" }
}

type Candidate = { row: IntelligenceReferenceModel; creator: string; release: string; effort?: Effort; reference: boolean }
type Hit = { candidate: Candidate; effort?: Effort }
type Alias = { key: string; counts: Map<string, number>; hit: Hit }
type Match = { release: string; effort?: Effort }
type Lookup = Match | null | undefined // null = ambiguity; undefined = absence
export type IntelligenceIndex = {
  exact: ReadonlyMap<string, readonly Hit[]>
  signatures: ReadonlyMap<string, readonly Alias[]>
  releases: ReadonlyMap<string, readonly Candidate[]>
  creators: ReadonlySet<string>
  memo: Map<string, IntelligenceReferenceModel | undefined>
}
function append<T>(map: Map<string, T[]>, key: string, value: T) {
  if (!key) return
  const entries = map.get(key)
  if (entries) entries.push(value)
  else map.set(key, [value])
}
export function indexIntelligence(models: readonly IntelligenceReferenceModel[]): IntelligenceIndex {
  const exact = new Map<string, Hit[]>()
  const signatures = new Map<string, Alias[]>()
  const releases = new Map<string, Candidate[]>()
  const creators = new Set<string>()
  for (const row of models) {
    if (!Number.isFinite(row.intelligenceIndex) || row.intelligenceIndex < 0) continue
    const creator = creatorKey(row.creator)
    const display = displayIdentity(row.name)
    const nameKeys = identityKeys(display.value, creator)
    const slug = keyOf(row.slug.split("/").at(-1) ?? "")
    const name = nameKeys.at(-1)
    if (!creator || !slug || !name) continue
    creators.add(creator)
    // Treat a slug suffix as an effort only when the independently labeled
    // AA profile and base release agree. Qwen Max is a product, not an effort.
    const suffix = display.effort ? "-" + display.effort : ""
    const baseSlug = suffix && slug.endsWith(suffix) ? slug.slice(0, -suffix.length) : slug
    const compatible = (a: string, b: string) => sameRepresentation(a, b) || datedRefinement(a, b)
    const explicitProfile = !!suffix && baseSlug !== slug &&
      !nameKeys.some((key) => identityKeys(slug, creator).some((other) => compatible(key, other))) &&
      nameKeys.some((key) => identityKeys(baseSlug, creator).some((other) => compatible(key, other)))
    const release = creator + "/" + name
    const candidate: Candidate = { row, creator, release, effort: display.effort, reference: !explicitProfile }
    append(releases, release, candidate)
    const hit: Hit = { candidate }
    for (const key of new Set([...nameKeys, ...identityKeys(explicitProfile ? baseSlug : slug, creator)])) {
      append(exact, key, hit)
      append(signatures, signature(key), { key, counts: bigramCounts(key), hit })
    }
    if (explicitProfile) {
      const profileHit: Hit = { candidate, effort: display.effort }
      for (const key of identityKeys(slug, creator)) append(exact, key, profileHit)
    }
  }
  return { exact, signatures, releases, creators, memo: new Map() }
}
function resolveHits(hits: readonly Hit[]): Lookup {
  const first = hits[0]
  if (!first) return
  if (hits.some((hit) => hit.candidate.release !== first.candidate.release)) return null
  const efforts = new Set(hits.map((hit) => hit.effort))
  if (efforts.size > 1 && !efforts.has(undefined)) return null
  return { release: first.candidate.release, effort: efforts.size === 1 ? first.effort : undefined }
}
// Numeric and lexical signature is a hard admission gate. Dice only ranks
// compatible representations; competing releases abstain.
function lookup(index: IntelligenceIndex, value: string, creator: string, fuzzy = true): Lookup {
  const keys = identityKeys(value, creator)
  const allowed = (hit: Hit) => !creator || hit.candidate.creator === creator
  const exact = keys.flatMap((key) => index.exact.get(key) ?? []).filter(allowed)
  if (exact.length) return resolveHits(exact)
  if (!creator || !fuzzy) return
  const hits: Hit[] = []
  for (const key of keys) {
    const aliases = index.signatures.get(signature(key))
    if (!aliases) continue
    const counts = bigramCounts(key)
    for (const alias of aliases) {
      if (allowed(alias.hit) && similarityWithCounts(key, counts, alias.key, alias.counts) >= 0.75) hits.push(alias.hit)
    }
  }
  return resolveHits(hits)
}
// Verified specific release crosswalk, not a generic size-stripping rule.
// Models.dev reflection/beam-1.0-501b-a23b is AA's Beam 1.0.
// Exact release crosswalks: never generalize away parameter counts, dates,
// instruction tuning, or version suffixes. Values are AA slugs, not scores.
const RELEASE_ALIASES = new Map([
  ["reflection/beam-1-0-501-b-a-23-b", "reflection-beam"],
  // https://artificialanalysis.ai/models/nemotron-3-5-super-vl
  ["nvidia/nemotron-3-5-super-vl-120-b-a-12-b", "nemotron-3-5-super-vl"],
  // https://docs.mistral.ai/models/mistral-small-4
  ["mistral/mistral-small-2603", "mistral-small-4"],
  // https://models.dev/models/mistral/mistral-medium-2604/
  ["mistral/mistral-medium-2604", "mistral-medium-3-5"],
  // https://huggingface.co/google/gemma-4-31B-it
  ["google/gemma-4-31-b-it", "gemma-4-31b"],
  // https://huggingface.co/google/gemma-4-E4B-it
  ["google/gemma-4-e-4-b-it", "gemma-4-e4b"],
  // https://docs.cohere.com/v1/docs/north-mini-code-1.0
  ["cohere/north-mini-code-1-0", "north-mini-code"],
  // https://docs.cohere.com/v1/docs/command-a-plus
  ["cohere/command-a-plus-05-2026", "command-a-plus"],
  // https://dev.meta.ai/docs/muse-wonder
  ["meta/muse-wonder-1-0", "muse-wonder"],
  // https://dev.meta.ai/models/muse-ember
  ["meta/muse-ember-1-0", "muse-ember"],
  // https://artificialanalysis.ai/models/muse-glimmer
  ["meta/muse-glimmer-30-b", "muse-glimmer"],
])

function selectBenchmark(index: IntelligenceIndex, match: Match, requested?: Effort): IntelligenceReferenceModel | undefined {
  if (requested && match.effort && requested !== match.effort) return
  const rows = index.releases.get(match.release)
  if (!rows?.length) return
  const effort = requested ?? match.effort
  let eligible = effort ? rows.filter((row) => row.effort === effort) : rows.filter((row) => row.reference)
  if (!effort && !eligible.length) {
    const rank = (row: Candidate) => row.effort ? EFFORTS.indexOf(row.effort) : -1
    const highest = Math.max(...rows.map(rank))
    eligible = rows.filter((row) => rank(row) === highest)
  }
  const row = eligible[0]?.row
  return row && eligible.every((entry) => entry.row.slug === row.slug &&
    entry.row.creator === row.creator && entry.row.name === row.name &&
    entry.row.intelligenceIndex === row.intelligenceIndex) ? row : undefined
}
function planNeutral(value: string, provider: string) {
  // Preview, beta, latest and product tiers remain part of release identity.
  return keyOf(value).replace(provider === "opencode-go" || provider === "opencode"
    ? /(?:-(?:free|unlimited|contributor))+$/
    : /(?:-(?:free|unlimited))+$/, "")
}
function canonicalKey(value: string, creator: string) {
  return identityKeys(value, creator).at(-1) ?? ""
}
function contradicts(a: string, b: string) {
  if (!a || !b || sameRepresentation(a, b) || datedRefinement(a, b) || datedRefinement(b, a)) return false
  const aa = a.split("-"), bb = b.split("-")
  if (aa[0] !== bb[0] || aa.length === 1 || bb.length === 1) return false
  return true
}
function resolveCanonical(model: ModelIdentity, index: IntelligenceIndex) {
  const identity = qualified(model.canonicalModelID!)
  if (!identity?.creator || !index.creators.has(identity.creator)) return
  let match = lookup(index, identity.model, identity.creator, false)
  if (match === undefined) {
    const alias = RELEASE_ALIASES.get(identity.creator + "/" + keyOf(identity.model))
    match = alias ? lookup(index, alias, identity.creator, false) : lookup(index, identity.model, identity.creator)
  }
  if (!match) return
  const display = displayIdentity(model.name)
  const named = display.effort ? lookup(index, display.value, identity.creator, false) : undefined
  return selectBenchmark(index, match, named?.release === match.release ? display.effort : undefined)
}
function resolveLegacy(model: ModelIdentity, baseID: string, index: IntelligenceIndex) {
  const base = qualified(baseID)
  if (!base || (base.creator && !index.creators.has(base.creator))) return
  const api = model.api?.id ? qualified(model.api.id.replace(/#ctx-\d+$/, "")) : undefined
  // Non-creator SDK path prefixes cannot establish a creator constraint.
  const secondary = api && (!api.creator || index.creators.has(api.creator)) ? api : undefined
  if (base.creator && secondary?.creator && base.creator !== secondary.creator) return
  const display = displayIdentity(model.name)
  const inferred = new Set([base.model, display.value, secondary?.model ?? ""]
    .map((value) => inferredCreator(value, index.creators)).filter(Boolean))
  const explicit = base.creator || secondary?.creator
  if (!explicit && inferred.size > 1) return
  const providerCreator = creatorKey(model.provider.id)
  const creator = explicit || [...inferred][0] || (index.creators.has(providerCreator) ? providerCreator : "")
  const label = planNeutral(display.value, model.provider.id)
  const ids = [...new Set([base.model, secondary?.model].filter((id): id is string => !!id))]
    .map((id) => planNeutral(id, model.provider.id))
  const idMatches = ids.map((id) => ({ id, match: lookup(index, id, creator) }))
  const named = lookup(index, label, creator)
  if (named === null || idMatches.some((entry) => entry.match === null)) return
  const known = idMatches.filter((entry): entry is { id: string; match: Match } => !!entry.match)
  const labelKey = canonicalKey(label, creator)
  if (named) {
    for (const entry of idMatches) {
      const idKey = canonicalKey(entry.id, creator)
      if (entry.match?.release === named.release || datedRefinement(labelKey, idKey)) continue
      if (entry.match || contradicts(idKey, labelKey) || (base.creator && !sameRepresentation(idKey, labelKey))) return
    }
    const efforts = new Set([display.effort, named.effort, ...known.filter((entry) =>
      entry.match.release === named.release).map((entry) => entry.match.effort)].filter(Boolean))
    if (efforts.size > 1) return
    return selectBenchmark(index, named, [...efforts][0] as Effort | undefined)
  }
  const first = known[0]
  if (!first || known.some((entry) => entry.match.release !== first.match.release)) return
  const idKey = canonicalKey(first.id, creator)
  // An explicitly dated unscored label must not inherit an older alias.
  if (datedRefinement(labelKey, idKey) || contradicts(idKey, labelKey)) return
  for (const entry of idMatches) {
    if (!entry.match && contradicts(canonicalKey(entry.id, creator), idKey)) return
  }
  const efforts = new Set(known.map((entry) => entry.match.effort).filter(Boolean))
  if (efforts.size > 1) return
  return selectBenchmark(index, first.match, [...efforts][0] as Effort | undefined)
}
export function resolveIntelligenceForModel(model: ModelIdentity, index: IntelligenceIndex | undefined): IntelligenceReferenceModel | undefined {
  if (!index) return
  const baseID = splitModelIDForProvider(model.id, model.provider.id).baseModelID.replace(/#ctx-\d+$/, "")
  const memoKey = JSON.stringify([model.canonicalModelID, model.api?.id, model.provider.id, baseID, model.name])
  if (index.memo.has(memoKey)) return index.memo.get(memoKey)
  const result = model.canonicalModelID !== undefined ? resolveCanonical(model, index) : resolveLegacy(model, baseID, index)
  if (index.memo.size >= 20_000) index.memo.clear()
  index.memo.set(memoKey, result)
  return result
}
export function intelligenceForModel(model: ModelIdentity, index: IntelligenceIndex | undefined): number | undefined {
  return resolveIntelligenceForModel(model, index)?.intelligenceIndex
}
