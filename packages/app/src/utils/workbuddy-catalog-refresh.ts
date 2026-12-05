import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"
import { splitMultiAccountModelID } from "./model-account-identity"
import { authTokenFromCredentials } from "./server"
import type { ForkServer } from "./fork-client"

export type WorkBuddyPublishedRate = {
  credits: number
  creditsFree: boolean
  creditsLabel: string
  promotionLabel?: string
  promotionExpiresAt?: number
  promotionBaseCredits?: number
  promotionBaseFree?: boolean
  promotionBaseLabel?: string
}

export type WorkBuddyQuotaRate = {
  rate?: number | null
  rateFree?: boolean
  rateLabel?: string | null
  promotionLabel?: string | null
}

/** Rate/promotion selection is deterministic and independently testable.
 * Fresh authoritative promotion state takes precedence over stale quota data
 * or a measured rate from a prior (possibly paid) pricing period.
 */
export function projectWorkBuddyRate(
  catalog?: WorkBuddyPublishedRate,
  quota?: WorkBuddyQuotaRate,
  observed?: number,
): { rate: number; free: boolean; label: string; personalized: boolean; promotion?: string } | undefined {
  if (catalog) {
    // The current authoritative catalog supersedes historical observed rates
    // and stale quota promotions. An ambiguous auto-account rate is explicitly
    // represented as unknown, even if a prior account once measured spend.
    if (!catalog.creditsFree && (catalog.credits <= 0 || !catalog.creditsLabel)) return undefined
    return {
      rate: catalog.creditsFree ? 0 : catalog.credits,
      free: catalog.creditsFree,
      label: catalog.creditsLabel,
      personalized: false,
      ...(catalog.promotionLabel ? { promotion: catalog.promotionLabel } : {}),
    }
  }
  if (!quota) return undefined
  const published = quota.rate ?? 0
  const promotion = quota.promotionLabel ?? undefined
  const free = quota.rateFree === true || (published <= 0 && !!promotion)
  if (!free && published <= 0 && observed === undefined) return undefined
  return {
    rate: free ? 0 : (observed ?? published),
    free,
    label: quota.rateLabel ?? "",
    personalized: !free && observed !== undefined,
    ...(promotion ? { promotion } : {}),
  }
}

export type WorkBuddyCatalogRefreshResult = {
  providerID: string
  status: "fresh" | "cached" | "degraded" | "failed" | "retry-after" | "unavailable"
  modelCount: number
  lastSuccessAt?: number
  rates?: Record<string, WorkBuddyPublishedRate>
  diagnostics?: {
    checkedAccounts: number
    lastCheckedAt?: number
    global: Record<string, number>
    enterprise: Record<string, number>
    cachedEnterpriseAccounts: number
  }
}

/**
 * The generic picker has no selected provider until the user chooses a row.
 * Read its reactive model list only while the picker is open. A boolean memo
 * prevents model-list revision events from feeding refresh/invalidation loops,
 * yet observes WorkBuddy arriving after a cold bootstrap.
 */
export function pickerHasWorkBuddy(
  selectedProvider: string | undefined,
  models: () => readonly { provider: { id: string } }[] | undefined,
): boolean {
  if (selectedProvider) return selectedProvider === "workbuddy"
  return models()?.some((item) => item.provider.id === "workbuddy") ?? false
}

/** Even "cached" can be newer than this renderer's initial passive models. */
export function shouldSyncWorkBuddyProviderCatalog(status: WorkBuddyCatalogRefreshResult["status"]): boolean {
  return status === "fresh" || status === "cached" || status === "degraded"
}

const [ratesVersion, setRatesVersion] = createSignal(0)
const rateSnapshots = new Map<string, Record<string, WorkBuddyPublishedRate>>()
const rateSourceVerifiedAt = new Map<string, number>()
const UNKNOWN_PUBLISHED_RATE: WorkBuddyPublishedRate = Object.freeze({ credits: 0, creditsFree: false, creditsLabel: "" })
// An unreachable catalog must not advertise an indefinitely stale "Free now"
// badge or a free rate inferred from an old quota snapshot.
const RATE_TRUST_MS = 5 * 60_000
const MAX_RATE_LOCATIONS = 32

export function nextWorkBuddyPromotionExpiry(
  rates: Record<string, WorkBuddyPublishedRate> | undefined,
  now: number,
): number | undefined {
  if (!rates) return undefined
  let soonest = Infinity
  for (const rate of Object.values(rates)) {
    const expiry = rate.promotionExpiresAt
    if (expiry !== undefined && Number.isFinite(expiry) && expiry > now && expiry < soonest)
      soonest = expiry
  }
  return Number.isFinite(soonest) ? soonest : undefined
}

/** Earliest promotional or whole-catalog trust boundary. */
export function nextWorkBuddyRateDeadline(
  rates: Record<string, WorkBuddyPublishedRate> | undefined,
  verifiedAt: number | undefined,
  now: number,
): number | undefined {
  // Without a verified last-good timestamp no published free-rate claim
  // is trusted, so neither a promotion nor a periodic wakeup is necessary.
  if (verifiedAt === undefined || !Number.isFinite(verifiedAt)) return undefined
  const trust = verifiedAt + RATE_TRUST_MS
  if (now >= trust) return undefined
  const promotion = nextWorkBuddyPromotionExpiry(rates, now)
  return promotion === undefined ? trust : Math.min(promotion, trust)
}

/**
 * One timer per active model selector, set precisely for its next known
 * promotion expiry rather than once per row or every second. Re-arm when the
 * server publishes a new catalog revision or the picker changes workspace.
 */
export function useWorkBuddyPromotionClock(
  server: Accessor<ForkServer>,
  directory: Accessor<string | undefined>,
  enabled: Accessor<boolean>,
): Accessor<number> {
  const [epoch, advance] = createSignal(0)
  createEffect(() => {
    if (!enabled()) return
    epoch()
    ratesVersion()
    const location = directory()
    if (!location) return
    const key = `${server().url}\u0000${location}`
    const rates = rateSnapshots.get(key)
    const now = Date.now()
    const expiry = nextWorkBuddyRateDeadline(rates, rateSourceVerifiedAt.get(key), now)
    if (expiry === undefined) return
    const timer = setTimeout(() => advance((value) => value + 1), Math.min(2_147_483_647, Math.max(1, expiry - now)))
    onCleanup(() => clearTimeout(timer))
  })
  return () => {
    epoch()
    return Date.now()
  }
}

function verifiedRates(raw: unknown): Record<string, WorkBuddyPublishedRate> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const out: Record<string, WorkBuddyPublishedRate> = Object.create(null)
  for (const [id, value] of Object.entries(raw)) {
    if (!id || id.length > 256 || !value || typeof value !== "object" || Array.isArray(value)) continue
    const item = value as Record<string, unknown>
    if (typeof item.credits !== "number" || !Number.isFinite(item.credits) || item.credits < 0) continue
    if (typeof item.creditsFree !== "boolean" || typeof item.creditsLabel !== "string") continue
    out[id] = {
      credits: item.credits,
      creditsFree: item.creditsFree,
      creditsLabel: item.creditsLabel,
      ...(typeof item.promotionLabel === "string" ? { promotionLabel: item.promotionLabel } : {}),
      ...(typeof item.promotionExpiresAt === "number" && Number.isFinite(item.promotionExpiresAt)
        ? { promotionExpiresAt: item.promotionExpiresAt } : {}),
      ...(typeof item.promotionBaseCredits === "number" && Number.isFinite(item.promotionBaseCredits) && item.promotionBaseCredits >= 0
        ? { promotionBaseCredits: item.promotionBaseCredits } : {}),
      ...(typeof item.promotionBaseFree === "boolean" ? { promotionBaseFree: item.promotionBaseFree } : {}),
      ...(typeof item.promotionBaseLabel === "string" ? { promotionBaseLabel: item.promotionBaseLabel } : {}),
    }
  }
  return out
}

export function workBuddyPublishedRateFor(
  server: ForkServer,
  directory: string | undefined,
  modelID: string,
  now = Date.now(),
): WorkBuddyPublishedRate | undefined {
  // One reactive revision for server updates; the caller can pass the app's
  // shared clock so a promotion expires visibly even while the picker stays
  // open without another network request or a per-row timer.
  ratesVersion()
  if (!directory) return undefined
  const key = `${server.url}\u0000${directory}`
  const rates = rateSnapshots.get(key)
  if (!rates) return undefined
  const checkedAt = rateSourceVerifiedAt.get(key)
  const effectiveNow = Math.max(now, Date.now())
  if (checkedAt === undefined || effectiveNow >= checkedAt + RATE_TRUST_MS)
    return UNKNOWN_PUBLISHED_RATE
  const split = splitMultiAccountModelID(modelID)
  const base = split.baseModelID.replace(/#ctx-\d+$/, "")
  const item = rates[split.accountID ? `${base}@${split.accountID}` : base] ?? UNKNOWN_PUBLISHED_RATE
  if (item.promotionExpiresAt === undefined || effectiveNow < item.promotionExpiresAt) return item
  // Never fall back to an old quota snapshot when the last good catalog
  // explicitly says a promotion has expired. Use the proven base rate if
  // available; otherwise return a non-free unknown sentinel.
  return {
    credits: item.promotionBaseCredits ?? 0,
    creditsFree: item.promotionBaseFree ?? false,
    creditsLabel: item.promotionBaseLabel ?? "",
  }
}

const pending = new Map<string, Promise<WorkBuddyCatalogRefreshResult>>()
const refreshedAt = new Map<string, number>()
const successfulResults = new Map<string, WorkBuddyCatalogRefreshResult>()
const retryAfter = new Map<string, number>()
// Only coalesce immediate reopen; the provider process owns the 5-minute TTL.
// A long renderer cache would hide account switches and fresh promotions.
const TTL_MS = 2_000
const FAILURE_BACKOFF_MS = 30_000

/**
 * Demand-driven, nonblocking refresh from the explicitly located provider owner.
 * First paint continues to use the locally cached catalog. Calls for the same
 * server/workspace share one request; a failed call never invalidates the UI.
 */
export function refreshWorkBuddyCatalog(
  server: ForkServer,
  directory: string | undefined,
): Promise<WorkBuddyCatalogRefreshResult> {
  if (!directory) return Promise.resolve({ providerID: "workbuddy", status: "unavailable", modelCount: 0 })
  const key = `${server.url}\u0000${directory}`
  const running = pending.get(key)
  if (running) return running
  const now = Date.now()
  if (now - (refreshedAt.get(key) ?? -Infinity) < TTL_MS) {
    const last = successfulResults.get(key)
    if (last) return Promise.resolve({
      ...last,
      status: last.status === "degraded" ? "degraded" : "cached",
    })
    return Promise.resolve({ providerID: "workbuddy", status: "cached", modelCount: 0, lastSuccessAt: refreshedAt.get(key) })
  }
  if (now < (retryAfter.get(key) ?? 0))
    return Promise.resolve({ providerID: "workbuddy", status: "retry-after", modelCount: 0, lastSuccessAt: refreshedAt.get(key) })

  const credentials: Record<string, string> = server.password
    ? { Authorization: `Basic ${authTokenFromCredentials({ username: server.username, password: server.password })}` }
    : {}
  const run = (async (): Promise<WorkBuddyCatalogRefreshResult> => {
    try {
      const response = await fetch(
        `${server.url}/provider/workbuddy/catalog/refresh?directory=${encodeURIComponent(directory)}`,
        { method: "POST", headers: credentials, signal: AbortSignal.timeout(35_000) },
      )
      if (!response.ok) throw new Error(`WorkBuddy catalog refresh HTTP ${response.status}`)
      const data = (await response.json()) as WorkBuddyCatalogRefreshResult
      if (data.providerID !== "workbuddy" || !["fresh", "cached", "degraded", "failed", "retry-after", "unavailable"].includes(data.status))
        throw new Error("Invalid WorkBuddy catalog refresh response")
      if (data.status === "fresh" || data.status === "cached" || data.status === "degraded") {
        refreshedAt.delete(key)
        refreshedAt.set(key, Date.now())
        successfulResults.delete(key)
        successfulResults.set(key, data)
        retryAfter.delete(key)
        const rates = verifiedRates(data.rates)
        // A successful authoritative response with an empty rate map clears
        // prior promotions (account changes); an old server lacking this field
        // cannot preserve a potentially misleading "Free now" badge.
        rateSnapshots.delete(key)
        rateSnapshots.set(key, rates ?? Object.create(null))
        // The backend's last successful discovery time is the only authority
        // for freshness. Reopening an already cached server response must not
        // extend the period during which "Free now" is advertised.
        const verifiedAt = typeof data.lastSuccessAt === "number" &&
          Number.isFinite(data.lastSuccessAt) &&
          data.lastSuccessAt > 0 && data.lastSuccessAt <= Date.now()
          ? data.lastSuccessAt : undefined
        rateSourceVerifiedAt.delete(key)
        if (verifiedAt !== undefined) rateSourceVerifiedAt.set(key, verifiedAt)
        while (rateSnapshots.size > MAX_RATE_LOCATIONS) rateSnapshots.delete(rateSnapshots.keys().next().value!)
        while (rateSourceVerifiedAt.size > MAX_RATE_LOCATIONS)
          rateSourceVerifiedAt.delete(rateSourceVerifiedAt.keys().next().value!)
        while (refreshedAt.size > MAX_RATE_LOCATIONS) refreshedAt.delete(refreshedAt.keys().next().value!)
        while (successfulResults.size > MAX_RATE_LOCATIONS)
          successfulResults.delete(successfulResults.keys().next().value!)
        setRatesVersion((v) => v + 1)
      } else {
        retryAfter.set(key, Date.now() + FAILURE_BACKOFF_MS)
      }
      return data
    } catch {
      retryAfter.set(key, Date.now() + FAILURE_BACKOFF_MS)
      return { providerID: "workbuddy", status: "failed", modelCount: 0, lastSuccessAt: refreshedAt.get(key) }
    } finally {
      pending.delete(key)
    }
  })()
  pending.set(key, run)
  return run
}

/** Test-only reset for deterministic same-server freshness scenarios. */
export function resetWorkBuddyCatalogRefreshForTest() {
  pending.clear()
  refreshedAt.clear()
  successfulResults.clear()
  retryAfter.clear()
  rateSnapshots.clear()
  rateSourceVerifiedAt.clear()
  setRatesVersion((v) => v + 1)
}
