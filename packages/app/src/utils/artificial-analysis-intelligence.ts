import type { ForkServer } from "./fork-client"
import { authTokenFromCredentials } from "./server"
import type { IntelligenceReferenceModel, ModelIdentity } from "./artificial-analysis-matcher"
export { indexIntelligence, intelligenceForModel, resolveIntelligenceForModel } from "./artificial-analysis-matcher"
export type { IntelligenceReferenceModel, IntelligenceIndex, ModelIdentity } from "./artificial-analysis-matcher"

export type IntelligenceSnapshot = {
  status: "fresh" | "cached" | "stale" | "unconfigured" | "unavailable"
  indexVersion: number | null
  fetchedAt: number | null
  models: IntelligenceReferenceModel[]
}
export type ModelSortMode = "price" | "intelligence"

const CACHE_MS = 5 * 60_000
const cache = new Map<string, { at: number; value: IntelligenceSnapshot }>()
const pending = new Map<string, Promise<IntelligenceSnapshot>>()
const generations = new Map<string, number>()

/** Key changes invalidate even a negative/unconfigured response immediately. */
export function invalidateIntelligenceSnapshot(serverUrl: string) {
  cache.delete(serverUrl)
  pending.delete(serverUrl)
  generations.set(serverUrl, (generations.get(serverUrl) ?? 0) + 1)
}
const EMPTY: IntelligenceSnapshot = { status: "unavailable", indexVersion: null, fetchedAt: null, models: [] }

/** Only the local, authenticated Tier-0 proxy contacts the external API. */
export function fetchIntelligenceSnapshot(server: ForkServer): Promise<IntelligenceSnapshot> {
  const key = server.url
  const old = cache.get(key)
  const ttl = old?.value.status === "unconfigured" || old?.value.status === "unavailable" ? 15_000 : CACHE_MS
  if (old && Date.now() - old.at < ttl) return Promise.resolve(old.value)
  const existing = pending.get(key)
  if (existing) return existing
  const generation = generations.get(key) ?? 0
  const headers: Record<string, string> = server.password
    ? { Authorization: `Basic ${authTokenFromCredentials({ username: server.username, password: server.password })}` }
    : {}
  let promise!: Promise<IntelligenceSnapshot>
  promise = (async () => {
    try {
      const response = await fetch(`${server.url.replace(/\/$/, "")}/experimental/artificial-analysis-models`, {
        headers,
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) return old?.value.models.length ? { ...old.value, status: "stale" as const } : EMPTY
      const body = (await response.json()) as IntelligenceSnapshot
      if (
        !body ||
        !["fresh", "cached", "stale", "unconfigured", "unavailable"].includes(body.status) ||
        !Array.isArray(body.models)
      )
        return old?.value.models.length ? { ...old.value, status: "stale" as const } : EMPTY
      const models = body.models.filter(
        (entry) =>
          typeof entry.slug === "string" &&
          typeof entry.name === "string" &&
          typeof entry.creator === "string" &&
          typeof entry.intelligenceIndex === "number" &&
          Number.isFinite(entry.intelligenceIndex) &&
          entry.intelligenceIndex >= 0,
      )
      const value = { ...body, models }
      if ((generations.get(key) ?? 0) === generation) {
        cache.delete(key)
        cache.set(key, { at: Date.now(), value })
        if (cache.size > 16) cache.delete(cache.keys().next().value!)
      }
      return value
    } catch {
      return old?.value.models.length ? { ...old.value, status: "stale" as const } : EMPTY
    } finally {
      if (pending.get(key) === promise) pending.delete(key)
    }
  })()
  pending.set(key, promise)
  return promise
}

/** Price ordering is the stable tie-breaker; no metric silently defaults to zero. */
export function sortByIntelligence<T extends ModelIdentity>(
  priceOrdered: readonly T[],
  scores: ReadonlyMap<string, number>,
): T[] {
  return priceOrdered
    .map((model, index) => ({
      model,
      index,
      score: scores.get(`${model.provider.id}:${model.id}`),
    }))
    .sort((a, b) => {
      const ak = a.score !== undefined && Number.isFinite(a.score)
      const bk = b.score !== undefined && Number.isFinite(b.score)
      if (ak !== bk) return ak ? -1 : 1
      if (ak && bk && a.score !== b.score) return b.score! - a.score!
      return a.index - b.index
    })
    .map((entry) => entry.model)
}
