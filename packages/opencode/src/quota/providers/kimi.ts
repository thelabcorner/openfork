import { Effect } from "effect"
import type { Auth } from "@/auth"
import { HttpClient } from "effect/unstable/http"
import {
  asObject,
  buildResult,
  computeUsedPercent,
  durationToLabel,
  durationToSeconds,
  toNumber,
  toTimestamp,
  toUsageWindow,
} from "../format"
import type { UsageWindow } from "../schema"
import type { Adapter } from "../registry"
import { authKey } from "./key"
import { createQuotaCache, fetchJson, outcomeError } from "./http"

/**
 * Kimi for Coding weekly usage. Ported from OpenChamber (MIT)
 * packages/web/server/lib/quota/providers/kimi.js: the weekly `usage` block
 * reports `used` while rate-limit `limits[].detail` blocks report
 * `remaining`, so usedPercent is derived from whichever the API returned.
 */

const ALIASES = ["kimi-for-coding", "kimi"]
const NAME = "Kimi for Coding"
const KIMI_QUOTA_URL = "https://api.kimi.com/coding/v1/usages"

export const kimi = (http: HttpClient.HttpClient, auth: Auth.Interface): Adapter => {
  const cache = createQuotaCache<ReturnType<typeof buildResult>>("kimi-for-coding", { persistentKey: "kimi-for-coding" })

  return {
  id: "kimi-for-coding",
  name: NAME,
  aliases: ALIASES,
  configured: () => Effect.map(authKey(auth, ALIASES), (key) => key !== undefined),
  fetch: () =>
    Effect.gen(function* () {
      const resolved = yield* authKey(auth, ALIASES)
      if (!resolved) {
        cache.reset()
        return buildResult({ providerId: "kimi-for-coding", providerName: NAME, ok: false, configured: false, error: "Not configured" })
      }
      const fresh = cache.fresh(resolved.key)
      if (fresh) return withNextRefresh(fresh, cache)
      if (cache.isCoolingDown()) {
        const cachedResult = cache.cachedResult()
        if (cachedResult) return withNextRefresh(cachedResult, cache)
        return buildResult({
          providerId: "kimi-for-coding",
          providerName: NAME,
          ok: false,
          configured: true,
          error: "Rate limited — Kimi is throttling usage checks",
          nextRefreshAt: cache.nextRefreshAt(),
        })
      }
        const outcome = yield* fetchJson(http, KIMI_QUOTA_URL, resolved.key)
        if (!outcome.ok) {
          if (outcome.error === "status" && outcome.status === 429) {
            // Provider-named 429: the shared outcomeError copy names
            // Anthropic, which would mislabel a Kimi throttle on this card.
            const errorResult = buildResult({ providerId: "kimi-for-coding", providerName: NAME, ok: false, configured: true, error: "Rate limited (429) — Kimi is throttling usage checks" })
            cache.coolDown(errorResult, outcome.retryAfterMs, resolved.key)
            return withNextRefresh(errorResult, cache)
          }
          const errorResult = buildResult({
            providerId: "kimi-for-coding",
            providerName: NAME,
            ok: false,
            configured: true,
            error: outcomeError(outcome),
          })
          cache.fail(errorResult, resolved.key)
          return withNextRefresh(errorResult, cache)
        }
      const payload = asObject(outcome.body) ?? {}
      const windows: Record<string, UsageWindow> = {}
      const usage = asObject(payload.usage)
      if (usage) {
        const total = toNumber(usage.limit)
        const used = toNumber(usage.used)
        const remaining = toNumber(usage.remaining)
        const normalizedUsed = used ?? (total !== null && remaining !== null ? Math.max(0, total - remaining) : null)
        const normalizedRemaining =
          remaining ?? (total !== null && normalizedUsed !== null ? Math.max(0, total - normalizedUsed) : null)
        windows.weekly = toUsageWindow({
          usedPercent: computeUsedPercent(total, used, remaining),
          resetAt: toTimestamp(usage.resetTime),
          ...((total !== null || normalizedUsed !== null || normalizedRemaining !== null)
            ? {
                resource: {
                  kind: "provider-units" as const,
                  unit: "kimi-quota-unit",
                  used: normalizedUsed,
                  remaining: normalizedRemaining,
                  limit: total,
                },
              }
            : {}),
        })
      }
      for (const limit of Array.isArray(payload.limits) ? payload.limits : []) {
        const entry = asObject(limit)
        if (!entry) continue
        const window = asObject(entry.window)
        const detail = asObject(entry.detail)
        const rawLabel = durationToLabel(window?.duration, window?.timeUnit)
        const windowSeconds = durationToSeconds(window?.duration, window?.timeUnit)
        const label = windowSeconds === 5 * 60 * 60 ? `Rate Limit (${rawLabel})` : rawLabel
        const total = toNumber(detail?.limit)
        const used = toNumber(detail?.used)
        const remaining = toNumber(detail?.remaining)
        const normalizedUsed = used ?? (total !== null && remaining !== null ? Math.max(0, total - remaining) : null)
        const normalizedRemaining =
          remaining ?? (total !== null && normalizedUsed !== null ? Math.max(0, total - normalizedUsed) : null)
        windows[label] = toUsageWindow({
          usedPercent: computeUsedPercent(total, used, remaining),
          windowSeconds,
          resetAt: toTimestamp(detail?.resetTime),
          ...((total !== null || normalizedUsed !== null || normalizedRemaining !== null)
            ? {
                resource: {
                  kind: "provider-units" as const,
                  unit: "kimi-quota-unit",
                  used: normalizedUsed,
                  remaining: normalizedRemaining,
                  limit: total,
                },
              }
            : {}),
        })
      }
      const ok = Object.keys(windows).length > 0
      const result = buildResult({
        providerId: "kimi-for-coding",
        providerName: NAME,
        ok,
        configured: true,
        usage: { windows },
        ...(ok ? {} : { error: "No quota data in response" }),
      })
      if (ok) cache.store(result, resolved.key)
      else cache.fail(result, resolved.key)
      return withNextRefresh(result, cache)
    }),
  }
}

function withNextRefresh(result: ReturnType<typeof buildResult>, cache: ReturnType<typeof createQuotaCache<ReturnType<typeof buildResult>>>) {
  return { ...result, nextRefreshAt: cache.nextRefreshAt() }
}
