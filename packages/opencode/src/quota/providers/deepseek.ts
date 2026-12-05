import { Effect } from "effect"
import type { Auth } from "@/auth"
import { HttpClient } from "effect/unstable/http"
import { asObject, buildResult, formatMoney, toNumber, toUsageWindow } from "../format"
import type { Adapter } from "../registry"
import { authKey } from "./key"
import { createQuotaCache, fetchJson, outcomeError, type FetchOutcome } from "./http"

/**
 * DeepSeek prepaid balance. Ported from OpenChamber (MIT)
 * packages/web/server/lib/quota/providers/deepseek.js. A balance is not a
 * window: null percents, a currency valueLabel, no reset.
 */

const ALIASES = ["deepseek"]
const NAME = "DeepSeek"
const DEEPSEEK_QUOTA_URL = "https://api.deepseek.com/user/balance"

function deepseekError(outcome: Extract<FetchOutcome, { ok: false }>): string {
  if (outcome.error === "status" && (outcome.status === 401 || outcome.status === 403)) {
    return "Session expired — please re-authenticate with DeepSeek"
  }
  // Provider-named 429: the shared outcomeError copy names Anthropic, which
  // would mislabel a DeepSeek throttle on this card.
  if (outcome.error === "status" && outcome.status === 429) {
    return "Rate limited (429) — DeepSeek is throttling usage checks"
  }
  return outcomeError(outcome)
}

export const deepseek = (http: HttpClient.HttpClient, auth: Auth.Interface): Adapter => {
  const cache = createQuotaCache<ReturnType<typeof buildResult>>("deepseek", { persistentKey: "deepseek", ttlMs: 300_000 })
  const withNext = (result: ReturnType<typeof buildResult>) => ({ ...result, nextRefreshAt: cache.nextRefreshAt() })
  return {
    id: "deepseek",
    name: NAME,
    aliases: ALIASES,
    configured: () => Effect.map(authKey(auth, ALIASES), (key) => key !== undefined),
    fetch: () =>
      Effect.gen(function* () {
      const resolved = yield* authKey(auth, ALIASES)
      if (!resolved) {
        cache.reset()
        return buildResult({ providerId: "deepseek", providerName: NAME, ok: false, configured: false, error: "Not configured" })
        }
        const fresh = cache.fresh(resolved.key)
        if (fresh) return withNext(fresh)
        if (cache.isCoolingDown()) {
          const c = cache.cachedResult()
          if (c) return withNext(c)
          return buildResult({ providerId: "deepseek", providerName: NAME, ok: false, configured: true, error: "Rate limited — DeepSeek is throttling usage checks", nextRefreshAt: cache.nextRefreshAt() })
        }
        const outcome = yield* fetchJson(http, DEEPSEEK_QUOTA_URL, resolved.key, { "Accept-Encoding": "identity" })
        if (!outcome.ok) {
          if (outcome.error === "status" && outcome.status === 429) {
            const errRes = buildResult({ providerId: "deepseek", providerName: NAME, ok: false, configured: true, error: deepseekError(outcome) })
            cache.coolDown(errRes, outcome.retryAfterMs, resolved.key)
            return withNext(errRes)
          }
          const errRes = buildResult({ providerId: "deepseek", providerName: NAME, ok: false, configured: true, error: deepseekError(outcome) })
          // cache short negative to avoid hammering on 4xx
          if (outcome.error === "status" && (outcome.status === 401 || outcome.status === 403)) {
            cache.coolDown(errRes, undefined, resolved.key)
            return withNext(errRes)
          }
          cache.fail(errRes, resolved.key)
          return withNext(errRes)
        }
        const payload = asObject(outcome.body) ?? {}
        const balanceInfos = Array.isArray(payload.balance_infos) ? payload.balance_infos : []
        const balanceInfo =
          balanceInfos.map(asObject).find((info) => info?.currency === "USD") ??
          balanceInfos.map(asObject).find((info) => info?.currency === "CNY")
        const totalBalance = toNumber(balanceInfo?.total_balance)
        if (totalBalance === null) {
          const errRes = buildResult({ providerId: "deepseek", providerName: NAME, ok: false, configured: true, error: "No quota data in response" })
          cache.fail(errRes, resolved.key)
          return withNext(errRes)
        }
        const currency = balanceInfo?.currency === "CNY" ? "CNY" : "USD"
        const symbol = currency === "CNY" ? "¥" : "$"
        const money = formatMoney(totalBalance)
        const result = buildResult({
          providerId: "deepseek",
          providerName: NAME,
          ok: true,
          configured: true,
          usage: {
            windows: {
              credits_balance: toUsageWindow({
                usedPercent: null,
                valueLabel: money === null ? null : `${symbol}${money}`,
                resource: {
                  kind: "money",
                  unit: currency,
                  currency,
                  used: null,
                  remaining: Math.max(0, totalBalance),
                  limit: null,
                },
              }),
            },
          },
        })
        cache.store(result, resolved.key)
        return withNext(result)
      }),
  }
}
