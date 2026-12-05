// Public OpenCode Go economics, independent of workspace credentials and usage
// meters. See https://opencode.ai/docs/console/api/models and /console/go/.
//
// This module is deliberately browser-safe and pure: it decodes the official
// public catalog and evaluates prices/allowances. It owns ONE semantic
// implementation shared by the renderer and the server capacity service. The
// server re-exports this module from src/capacity/go-catalog.ts; do not fork the
// decoder or the price evaluator.
//
// All rates are USD / million tokens; allowances are model-specific USD
// equivalents of ONE shared plan resource, not independent model balances.
export const GO_CATALOG_URL = "https://opencode.ai/inference/go/v1/models"
// Cold-cache acceptance floor. The live catalog publishes dozens of metered
// chat models, so a handful is already a partial/truncated payload. This is
// intentionally a floor, not a pin: ordinary model additions/retirements stay
// supported, and warm refreshes additionally compare against last-good size.
export const MIN_METERED_CHAT_PRIORS = 3
export const GO_PLANS = ["go", "go-plus", "go-teams"] as const
export type GoPlan = (typeof GO_PLANS)[number]
export type GoWindow = "5h" | "week" | "month"
export const WINDOW_FRACTIONS: Readonly<Record<GoWindow, number>> = { "5h": 0.2, week: 0.5, month: 1 }
export type Tokens = {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
}

type ObjectValue = Record<string, unknown>
const object = (v: unknown): ObjectValue | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as ObjectValue) : undefined
const rate = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined
const positive = (v: unknown): number | undefined => {
  const n = rate(v)
  return n !== undefined && n > 0 ? n : undefined
}
const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const
type Conditions = {
  readonly context: number
  readonly day: number
  readonly minute: number
}
type Predicate = (c: Conditions) => boolean
type CompiledCondition = { test: Predicate; boundaries: number[]; time: boolean }
const MINUTES_PER_DAY = 1440
const MINUTES_PER_WEEK = 10080
function minuteOfDay(v: unknown): number | undefined {
  if (typeof v !== "string" || !/^\d{2}:\d{2}$/.test(v)) return undefined
  const [h, m] = v.split(":").map(Number)
  if (h === 24 && m === 0) return MINUTES_PER_DAY
  return h! < 24 && m! < 60 ? h! * 60 + m! : undefined
}
function compare(key: string, left: number, right: number): boolean {
  switch (key) {
    case "gt": return left > right
    case "gte": return left >= right
    case "lt": return left < right
    case "lte": return left <= right
    default: return false
  }
}
// Unknown predicates are not treated as flat or off-peak. Current catalog
// supports conjunction, disjunction, context thresholds, UTC weekdays/hours.
function condition(raw: unknown, depth = 0): CompiledCondition | undefined {
  const spec = object(raw)
  if (!spec || !Object.keys(spec).length || depth > 8) return undefined
  const checks: Predicate[] = []
  const boundaries: number[] = []
  let time = false
  for (const [key, value] of Object.entries(spec)) {
    if (key === "all" || key === "any") {
      if (!Array.isArray(value) || !value.length || value.length > 32) return undefined
      const items = value.map((v) => condition(v, depth + 1))
      if (items.some((v) => !v)) return undefined
      const children = items as CompiledCondition[]
      checks.push((c) => key === "all" ? children.every((v) => v.test(c)) : children.some((v) => v.test(c)))
      for (const child of children) boundaries.push(...child.boundaries)
      time ||= children.some((v) => v.time)
      continue
    }
    const clauses = object(value)
    if (!clauses || !Object.keys(clauses).length) return undefined
    if (key === "utc_days") {
      if (Object.keys(clauses).length !== 1 || !Array.isArray(clauses.in) || !clauses.in.length ||
          !clauses.in.every((v) => typeof v === "string" && (days as readonly string[]).includes(v))) return undefined
      const included = new Set(clauses.in)
      checks.push((c) => included.has(days[c.day]))
      time = true
    } else if (key === "context" || key === "utc_hours") {
      for (const [op, threshold] of Object.entries(clauses)) {
        if (!["gt", "gte", "lt", "lte"].includes(op)) return undefined
        const n = key === "context" ? rate(threshold) : minuteOfDay(threshold)
        if (n === undefined || !Number.isInteger(n)) return undefined
        if (key === "utc_hours") {
          boundaries.push(n + (op === "gt" || op === "lte" ? 1 : 0))
          time = true
        }
        checks.push((c) => compare(op, key === "context" ? c.context : c.minute, n))
      }
    } else return undefined
  }
  return { test: (c) => checks.every((v) => v(c)), boundaries, time }
}
export type Price = { price: number; read?: number; write?: number }
export type PriceOverride = { when: CompiledCondition; value: Partial<Price> }
export type Term = { base: Price; overrides: PriceOverride[] }
export type Multiplier = { when: CompiledCondition; factor: number }
export type Pricing = { input: Term; output: Term; multipliers: Multiplier[]; boundaries: number[] }

function writeRate(v: unknown): number | undefined {
  const scalar = rate(v)
  if (scalar !== undefined) return scalar
  const map = object(v)
  if (!map || !Object.keys(map).length || Object.keys(map).length > 16) return undefined
  const values = Object.entries(map)
  if (values.some(([key, value]) => !/^[1-9]\d*[smhd]$/.test(key) || rate(value) === undefined)) return undefined
  // The durable token ledger does not record cache TTL. Never silently use
  // the cheapest duration: charge the highest published duration rate.
  return Math.max(...values.map(([, value]) => rate(value)!))
}
function price(raw: ObjectValue, partial: boolean): Partial<Price> | undefined {
  const result: Partial<Price> = {}
  if ("price" in raw) {
    const n = rate(raw.price)
    if (n === undefined) return undefined
    result.price = n
  } else if (!partial) return undefined
  if ("cache" in raw) {
    const cache = object(raw.cache)
    if (!cache || Object.keys(cache).some((k) => !["read", "write"].includes(k))) return undefined
    if ("read" in cache) {
      const n = rate(cache.read)
      if (n === undefined) return undefined
      result.read = n
    }
    if ("write" in cache) {
      const n = writeRate(cache.write)
      if (n === undefined) return undefined
      result.write = n
    }
  }
  return result
}
function term(raw: unknown): Term | undefined {
  const spec = object(raw)
  if (!spec || Object.keys(spec).some((k) => !["price", "cache", "overrides"].includes(k))) return undefined
  const base = price(spec, false)
  if (!base || base.price === undefined) return undefined
  const overrides: PriceOverride[] = []
  if ("overrides" in spec) {
    if (!Array.isArray(spec.overrides) || spec.overrides.length > 32) return undefined
    for (const entry of spec.overrides) {
      const row = object(entry)
      if (!row || Object.keys(row).some((k) => !["when", "price", "cache"].includes(k))) return undefined
      const when = condition(row.when)
      const value = price(row, true)
      if (!when || !value || !Object.keys(value).length) return undefined
      overrides.push({ when, value })
    }
  }
  return { base: base as Price, overrides }
}
function pricing(raw: unknown): Pricing | undefined {
  const spec = object(raw)
  const text = object(spec?.text)
  if (!text || !spec) return undefined
  const input = term(text.input)
  const output = term(text.output)
  if (!input || !output) return undefined
  const multipliers: Multiplier[] = []
  if ("multipliers" in spec) {
    if (!Array.isArray(spec.multipliers) || spec.multipliers.length > 32) return undefined
    for (const entry of spec.multipliers) {
      const row = object(entry)
      if (!row || Object.keys(row).some((k) => !["when", "factor"].includes(k))) return undefined
      const when = condition(row.when)
      const factor = positive(row.factor)
      if (!when || factor === undefined) return undefined
      multipliers.push({ when, factor })
    }
  }
  const dayBoundaries = new Set([0, MINUTES_PER_DAY])
  for (const entry of [...input.overrides, ...output.overrides, ...multipliers]) {
    for (const n of entry.when.boundaries) if (n > 0 && n < MINUTES_PER_DAY) dayBoundaries.add(n)
  }
  const boundaries = new Set<number>([0, MINUTES_PER_WEEK])
  for (let day = 0; day < 7; day++) {
    for (const n of dayBoundaries) boundaries.add(day * MINUTES_PER_DAY + n)
  }
  if (boundaries.size > 1024) return undefined
  return { input, output, multipliers, boundaries: [...boundaries].sort((a,b) => a-b) }
}

export type CatalogModel = {
  readonly id: string
  readonly name: string
  readonly type: string
  readonly monthlyUsage?: Readonly<Record<GoPlan, number>> | null
  readonly pricing?: Pricing
  readonly training?: boolean
  readonly zdr?: boolean
  readonly limitedRegions?: boolean
  readonly contextLimit?: number
}
function allowance(raw: unknown): CatalogModel["monthlyUsage"] {
  if (raw === null) return null
  const spec = object(raw)
  if (!spec) return undefined
  const values = GO_PLANS.map((plan) => positive(spec[plan]))
  if (values.some((v) => v === undefined)) return undefined
  return Object.fromEntries(GO_PLANS.map((p, i) => [p, values[i]!])) as Record<GoPlan, number>
}
export function decodeCatalog(raw: unknown): CatalogModel[] {
  const spec = object(raw)
  if (spec?.object !== "list" || !Array.isArray(spec.data) || !spec.data.length || spec.data.length > 1000) {
    throw new Error("Invalid OpenCode Go model list")
  }
  const seen = new Set<string>()
  const models = spec.data.map((entry): CatalogModel => {
    const row = object(entry)
    if (!row || typeof row.id !== "string" || !row.id.trim() || row.id.length > 256 || seen.has(row.id)) {
      throw new Error("Malformed or duplicate OpenCode Go model identity")
    }
    seen.add(row.id)
    const go = object(row.go)
    const monthlyUsage = allowance(go?.monthly_usage)
    const parsedPricing = pricing(row.cost)
    return {
      id: row.id,
      name: typeof row.name === "string" && row.name ? row.name : row.id,
      type: typeof row.type === "string" ? row.type : "unknown",
      ...(monthlyUsage === undefined ? {} : { monthlyUsage }),
      ...(parsedPricing ? { pricing: parsedPricing } : {}),
      ...(typeof go?.training === "boolean" ? { training: go.training } : {}),
      ...(typeof go?.zdr === "boolean" ? { zdr: go.zdr } : {}),
      ...(typeof go?.limited_regions === "boolean" ? { limitedRegions: go.limited_regions } : {}),
      ...(positive(object(row.limit)?.context) !== undefined ? { contextLimit: positive(object(row.limit)?.context) } : {}),
    }
  })
  // Upstream explicitly documents that models.dev enrichment may disappear
  // while the IDs still remain. Such a success is not a fresh economics snapshot.
  if (!models.some((m) => m.type === "chat" && m.monthlyUsage && m.pricing)) {
    throw new Error("Go model list contains no usable metered chat economics")
  }
  return models
}
export function minimumPlan(model: CatalogModel): GoPlan | undefined {
  const limits = model.monthlyUsage
  if (!limits) return undefined
  return GO_PLANS.reduce((a, b) => limits[a] <= limits[b] ? a : b)
}
export function windowBudget(model: CatalogModel, window: GoWindow, plan?: GoPlan): number | undefined {
  const selected = plan ?? minimumPlan(model)
  const amount = selected && model.monthlyUsage?.[selected]
  return typeof amount === "number" ? amount * WINDOW_FRACTIONS[window] : undefined
}

function select(term: Term, c: Conditions): Price | undefined {
  const matches = term.overrides.filter((row) => row.when.test(c))
  // Overlapping overrides have no locally proven precedence. Fail closed.
  if (matches.length > 1) return undefined
  return { ...term.base, ...matches[0]?.value }
}
function costAt(p: Pricing, tokens: Tokens, c: Conditions): number | undefined {
  const input = select(p.input, c)
  const output = select(p.output, c)
  if (!input || !output || (tokens.cacheRead > 0 && input.read === undefined) ||
      (tokens.cacheWrite > 0 && input.write === undefined)) return undefined
  const factor = p.multipliers.filter((v) => v.when.test(c)).reduce((a, v) => a * v.factor, 1)
  const total = (tokens.input * input.price + tokens.cacheRead * (input.read ?? 0) +
    tokens.cacheWrite * (input.write ?? 0) + (tokens.output + tokens.reasoning) * output.price) * factor / 1_000_000
  return rate(total)
}
export function priceTokens(model: CatalogModel, tokens: Tokens, at?: number): number | undefined {
  const p = model.pricing
  if (!p || Object.values(tokens).some((n) => rate(n) === undefined)) return undefined
  const context = tokens.input + tokens.cacheRead + tokens.cacheWrite
  // A workload that cannot fit the published model context cannot be
  // compared with a supported request or silently priced as one.
  if (!Number.isFinite(context) || (model.contextLimit !== undefined && context > model.contextLimit)) return undefined
  if (at !== undefined) {
    const date = new Date(at)
    if (!Number.isFinite(date.getTime())) return undefined
    return costAt(p, tokens, { context, day: date.getUTCDay(), minute: date.getUTCHours()*60 + date.getUTCMinutes() })
  }
  // The expected cost of a future request uses the full published weekly
  // schedule. Price a piecewise-constant interval once, not 10080 times.
  let total = 0
  for (let i = 0; i + 1 < p.boundaries.length; i++) {
    const start = p.boundaries[i]!, end = p.boundaries[i+1]!
    const value = costAt(p, tokens, { context, day: Math.floor(start / MINUTES_PER_DAY), minute: start % MINUTES_PER_DAY })
    if (value === undefined) return undefined
    total += value * (end-start) / MINUTES_PER_WEEK
  }
  return rate(total)
}
export function isQuotaExempt(model: CatalogModel): boolean {
  const p = model.pricing
  if (model.monthlyUsage !== null || !p) return false
  return [p.input, p.output].every((t) =>
    [t.base, ...t.overrides.map((o) => o.value)].every((v) =>
      Object.values(v).every((n) => n === 0))) &&
    // An explicit zero read/write is not required for a model with no such
    // pricing dimension. A settlement with unpriceable tokens still fails closed.
    p.multipliers.every((m) => Number.isFinite(m.factor))
}
