import { authTokenFromCredentials } from "./server"
import type { ForkServer } from "./fork-client"

export type WorkBuddyCatalogRefreshResult = {
  readonly providerID: "workbuddy"
  readonly status: "fresh" | "cached" | "failed" | "retry-after" | "unavailable"
  readonly modelCount: number
  readonly lastSuccessAt?: number
}

/** Keep picker demand tied to a boolean presence, not every model revision. */
export function pickerHasWorkBuddy(
  selectedProvider: string | undefined,
  models: () => readonly { provider: { id: string } }[] | undefined,
): boolean {
  if (selectedProvider) return selectedProvider === "workbuddy"
  return models()?.some((item) => item.provider.id === "workbuddy") ?? false
}

/** A response only updates the public model list when the owner has a catalog. */
export const shouldSyncWorkBuddyProviderCatalog = (status: WorkBuddyCatalogRefreshResult["status"]) =>
  status === "fresh" || status === "cached"

const pending = new Map<string, Promise<WorkBuddyCatalogRefreshResult>>()
const successful = new Map<string, { at: number; value: WorkBuddyCatalogRefreshResult }>()
const retryAfter = new Map<string, number>()
const REOPEN_TTL_MS = 2_000
const FAILURE_BACKOFF_MS = 30_000
const MAX_LOCATIONS = 32

function boundCache<T>(map: Map<string, T>) {
  while (map.size > MAX_LOCATIONS) map.delete(map.keys().next().value!)
}

/**
 * Demand-only refresh: no provider network request during passive catalog
 * initialization. The server owns the longer revision-aware TTL and account
 * roster. Never attempt an unauthorized request or log credentials.
 */
export function refreshWorkBuddyCatalog(
  server: ForkServer,
  directory: string | undefined,
): Promise<WorkBuddyCatalogRefreshResult> {
  if (!directory) return Promise.resolve({ providerID: "workbuddy", status: "unavailable", modelCount: 0 })
  const key = `${server.url}\u0000${directory}`
  const inflight = pending.get(key)
  if (inflight) return inflight
  const now = Date.now()
  const cached = successful.get(key)
  if (cached && now - cached.at < REOPEN_TTL_MS) {
    return Promise.resolve({ ...cached.value, status: "cached" })
  }
  if (now < (retryAfter.get(key) ?? 0)) {
    return Promise.resolve({ providerID: "workbuddy", status: "retry-after", modelCount: cached?.value.modelCount ?? 0 })
  }
  const credentials: Record<string, string> = server.password
    ? { Authorization: `Basic ${authTokenFromCredentials({ username: server.username, password: server.password })}` }
    : {}
  const operation = (async (): Promise<WorkBuddyCatalogRefreshResult> => {
    // Defer execution until pending.set() has registered this promise. A
    // synchronous fetch throw (e.g. malformed URL / revoked host shim) must
    // never run finally before registration and permanently pin a failed
    // promise as the in-flight request.
    await Promise.resolve()
    try {
      const response = await fetch(
        `${server.url}/provider/workbuddy/catalog/refresh?directory=${encodeURIComponent(directory)}`,
        { method: "POST", headers: credentials, signal: AbortSignal.timeout(35_000) },
      )
      if (!response.ok) throw new Error("WorkBuddy catalog refresh returned an HTTP failure")
      const body: unknown = await response.json()
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid catalog response")
      const data = body as Record<string, unknown>
      if (data.providerID !== "workbuddy" ||
          !["fresh", "cached", "failed", "retry-after", "unavailable"].includes(String(data.status)) ||
          !Number.isFinite(data.modelCount) || (data.modelCount as number) < 0) {
        throw new Error("Invalid provider-owned catalog result")
      }
      const result: WorkBuddyCatalogRefreshResult = {
        providerID: "workbuddy",
        status: data.status as WorkBuddyCatalogRefreshResult["status"],
        modelCount: data.modelCount as number,
        ...(typeof data.lastSuccessAt === "number" && Number.isFinite(data.lastSuccessAt)
          ? { lastSuccessAt: data.lastSuccessAt } : {}),
      }
      if (shouldSyncWorkBuddyProviderCatalog(result.status)) {
        successful.delete(key)
        successful.set(key, { at: Date.now(), value: result })
        boundCache(successful)
        retryAfter.delete(key)
      } else {
        retryAfter.delete(key)
        retryAfter.set(key, Date.now() + FAILURE_BACKOFF_MS)
        boundCache(retryAfter)
      }
      return result
    } catch {
      retryAfter.delete(key)
      retryAfter.set(key, Date.now() + FAILURE_BACKOFF_MS)
      boundCache(retryAfter)
      return { providerID: "workbuddy", status: "failed", modelCount: cached?.value.modelCount ?? 0 }
    } finally {
      pending.delete(key)
    }
  })()
  pending.set(key, operation)
  return operation
}

/** Only used by isolated deterministic catalog-refresh tests. */
export function resetWorkBuddyCatalogRefreshForTest() {
  pending.clear()
  successful.clear()
  retryAfter.clear()
}
