import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { observeYieldStatistic } from "@opencode-ai/core/usage/yield-statistics"
import { Capacity } from "@/capacity/capacity"
import * as Catalog from "@/capacity/go-catalog"
import { GoCapacityPrior } from "@/capacity/go-prior"

const base = (id: string, monthly = 100) => ({
  id, name: id, type: "chat",
  cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
  go: { monthly_usage: { go: monthly, "go-plus": monthly * 2, "go-teams": monthly + 5 }, training: false, zdr: true },
})
const peak = {
  when: { utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] }, any: [
    { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
    { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
  ] },
  factor: 2,
}
const deepseek = { ...base("deepseek-v4.1-flash"), cost: { ...base("x").cost, multipliers: [peak] } }
const tiered = {
  ...base("gpt-6-luna", 15),
  cost: { text: {
    input: { price: 0.1, cache: { read: 0.01, write: { "30m": 0.125, "12h": 0.25 } },
      overrides: [{ when: { context: { gt: 272000 } }, price: 0.2, cache: { read: 0.02, write: { "30m": 0.25, "12h": 0.5 } } }] },
    output: { price: 0.5, overrides: [{ when: { context: { gt: 272000 } }, price: 0.75 }] },
  } },
}
const free = {
  ...base("beam-contributor"), cost: { text: { input: { price: 0, cache: { read: 0 } }, output: { price: 0 } } },
  go: { monthly_usage: null, training: true, zdr: false },
}
const list = (...data: unknown[]) => ({ object: "list", data })
const tokens = { input: 410, cacheRead: 71300, cacheWrite: 0, output: 310, reasoning: 0 }
const monday = Date.UTC(2026, 10, 30)
const hour = 3600000
const at = monday + 2 * hour
const catalog = () => Catalog.decodeCatalog(list(deepseek, tiered, free))

describe("official Go catalog economics", () => {
  test("preserves exact IDs, plan-specific entitlements, and privacy metadata", () => {
    const [model, , quotaFree] = catalog()
    expect(model!.id).toBe("deepseek-v4.1-flash")
    expect(Catalog.windowBudget(model!, "5h")).toBe(20)
    expect(Catalog.windowBudget(model!, "week", "go-plus")).toBe(100)
    expect(Catalog.windowBudget(model!, "month", "go-teams")).toBe(105)
    expect(model!.zdr).toBe(true)
    expect(quotaFree!.training).toBe(true)
    expect(Catalog.isQuotaExempt(quotaFree!)).toBe(true)
    expect(Catalog.windowBudget(quotaFree!, "5h")).toBeUndefined()
  })

  test("prices exact UTC settlement boundary, weekends, and expected weekly multiplier", () => {
    const model = catalog()[0]!
    const off = (410 * .15 + 71300 * .003 + 310 * .6) / 1e6
    expect(Catalog.priceTokens(model, tokens, monday + hour - 1)).toBeCloseTo(off, 12)
    expect(Catalog.priceTokens(model, tokens, monday + hour)).toBeCloseTo(2 * off, 12)
    expect(Catalog.priceTokens(model, tokens, monday + 4 * hour)).toBeCloseTo(off, 12)
    expect(Catalog.priceTokens(model, tokens, monday + 6 * hour)).toBeCloseTo(2 * off, 12)
    expect(Catalog.priceTokens(model, tokens, monday + 10 * hour)).toBeCloseTo(off, 12)
    expect(Catalog.priceTokens(model, tokens, monday + 5 * 24 * hour + 2 * hour)).toBeCloseTo(off, 12)
    expect(Catalog.priceTokens(model, tokens)).toBeCloseTo(off * 203 / 168, 12)
  })

  test("honors exact context boundaries and conservative cache-write TTL pricing", () => {
    const model = catalog()[1]!
    const low = { input: 1000, cacheRead: 270000, cacheWrite: 1000, output: 100, reasoning: 50 }
    const expected = (1000 * .1 + 270000 * .01 + 1000 * .25 + 150 * .5) / 1e6
    expect(Catalog.priceTokens(model, low, at)).toBeCloseTo(expected, 12)
    const high = { ...low, input: 1001 }
    const expectedHigh = (1001 * .2 + 270000 * .02 + 1000 * .5 + 150 * .75) / 1e6
    expect(Catalog.priceTokens(model, high, at)).toBeCloseTo(expectedHigh, 12)
    expect(Catalog.priceTokens(catalog()[0]!, { ...tokens, cacheWrite: 1 }, at)).toBeUndefined()
  })

  test("rejects out-of-context workloads for both expected and instantaneous prices", () => {
    const limit = 100000
    const model = Catalog.decodeCatalog(list({ ...deepseek, limit: { context: limit } }))[0]!
    const fits = { input: 1000, cacheRead: 99000, cacheWrite: 0, output: 100, reasoning: 0 }
    expect(Catalog.priceTokens(model, fits)).toBeGreaterThan(0)
    expect(Catalog.priceTokens(model, fits, at)).toBeGreaterThan(0)
    const oversized = { ...fits, input: 1001 }
    expect(Catalog.priceTokens(model, oversized)).toBeUndefined()
    expect(Catalog.priceTokens(model, oversized, at)).toBeUndefined()
    const noCharge = Catalog.decodeCatalog(list(deepseek, { ...free, limit: { context: limit } }))[1]!
    expect(Catalog.isQuotaExempt(noCharge)).toBe(true)
    expect(Catalog.priceTokens(noCharge, oversized)).toBeUndefined()
  })

  test("rejects duplicate identities and empty/bare success; does not assume unknown regimes or free missing rates", () => {
    expect(() => Catalog.decodeCatalog(list())).toThrow()
    expect(() => Catalog.decodeCatalog(list(deepseek, deepseek))).toThrow()
    expect(() => Catalog.decodeCatalog(list({ id: "x", name: "x" }))).toThrow()
    const unknown = { ...base("future"), cost: { ...base("x").cost, multipliers: [{ when: { unknown: true }, factor: 2 }] } }
    const missing = { ...base("missing"), go: { monthly_usage: null } }
    const rows = Catalog.decodeCatalog(list(deepseek, unknown, missing, { id: "bare" }))
    expect(Catalog.priceTokens(rows[1]!, tokens, at)).toBeUndefined()
    expect(Catalog.isQuotaExempt(rows[2]!)).toBe(false)
    expect(Catalog.windowBudget(rows[3]!, "month")).toBeUndefined()
    expect(GoCapacityPrior.fromCatalog(rows).map((m) => m.modelID)).toEqual([deepseek.id])
  })

  test("derives full-window priors from a common corpus, not invented published request profiles", () => {
    const priors = GoCapacityPrior.fromCatalog(catalog())
    expect(priors.map((p) => p.modelID)).toEqual([deepseek.id, tiered.id])
    const p = priors[0]!
    expect(p.profile).toBeUndefined()
    expect(p.referenceCost).toBeGreaterThan(0)
    expect(GoCapacityPrior.requestsAt(p, "5h", at, "go-plus")).toBeCloseTo(2 * GoCapacityPrior.requestsAt(p, "5h", at), 10)
    expect(GoCapacityPrior.requestsAt(p, "month", at)).toBeCloseTo(5 * GoCapacityPrior.requestsAt(p, "5h", at), 10)
  })

  test("uses catalog entitlement and exact settlement price for shared quota without billing free models", () => {
    const models = catalog()
    const prior = { models: GoCapacityPrior.fromCatalog(models), catalog: models, fetchedAt: monday, status: "ok" as const }
    const resource: Capacity.GoResource = {
      accountID: "acct", plan: "go-plus", remainingFraction: .8, resetAt: monday + 5 * hour,
      snapshotAt: monday, status: "ok",
      observedWindows: [{ window: "week", remainingFraction: .6, resetAt: monday + 7 * 24 * hour }],
    }
    const settlements = [
      { accountID: "acct", modelID: deepseek.id, completedAt: at, tokens },
      { accountID: "acct", modelID: free.id, completedAt: at + 1, tokens },
    ]
    const result = Capacity.applyLocalDepletion({ prior, resources: [resource], settlements, at: at + 2 })[0]!
    const cost = Catalog.priceTokens(models[0]!, tokens, at)!
    expect(result.localFractionConsumed).toBeCloseTo(cost / 40, 12)
    expect(result.remainingFraction).toBeCloseTo(.8 - cost / 40, 12)
    expect(result.observedWindows![0]!.remainingFraction).toBeCloseTo(.6 - cost / 100, 12)
    expect(result.localRequestsApplied).toBe(1)
    expect(result.localUnnormalizedRequests).toBe(0)
    const estimate = Capacity.estimateGoModel({ prior: prior.models[0]!, resource: result, at })
    expect(estimate.entitlementBasis).toBe("verified-plan")
    expect(estimate.subscriptionPlan).toBe("go-plus")
    expect(estimate.economicsBasis).toBe("official-catalog")
    expect(estimate.predictiveRange).toMatchObject({ status: "unavailable", reason: "economics-prior-changed" })
    const configured = Capacity.estimateGoModel({
      prior: prior.models[0]!,
      resource: { ...resource, planSource: "configured" },
      at,
    })
    expect(configured.entitlementBasis).toBe("configured-plan")
    const unknown = Capacity.estimateGoModel({ prior: prior.models[0]!, resource: { ...resource, plan: undefined }, at })
    expect(unknown.entitlementBasis).toBe("minimum-published-plan")
    expect(unknown.subscriptionPlan).toBeUndefined()
    expect(unknown.baselineRequests).toBeCloseTo(estimate.baselineRequests / 2, 10)
  })

  test("applies account-scoped configured plans without cross-account bleed or overriding verified plans", () => {
    const plans = new Map<string, Catalog.GoPlan>([
      ["zen-aaaaaaaaaaaa", "go-plus"],
      ["zen-bbbbbbbbbbbb", "go-teams"],
    ])
    const resource = (accountID: string): Capacity.GoResource => ({
      accountID,
      remainingFraction: 0.5,
      resetAt: 10,
      snapshotAt: 1,
      status: "ok",
    })
    const applied = Capacity.withAccountPlans(
      [
        resource("zen-aaaaaaaaaaaa"),
        resource("zen-bbbbbbbbbbbb"),
        resource("zen-cccccccccccc"),
        { ...resource("zen-aaaaaaaaaaaa"), plan: "go", planSource: "verified" },
      ],
      plans,
    )
    expect(applied[0]).toMatchObject({ plan: "go-plus", planSource: "configured" })
    expect(applied[1]).toMatchObject({ plan: "go-teams", planSource: "configured" })
    expect(applied[2]!.plan).toBeUndefined()
    expect(applied[2]!.planSource).toBeUndefined()
    // Independently verified entitlement is never overwritten by a local choice.
    expect(applied[3]).toMatchObject({ plan: "go", planSource: "verified" })

    // Clearing the configuration restores the no-evidence assumption.
    const cleared = Capacity.withAccountPlans(
      [{ ...resource("zen-aaaaaaaaaaaa"), plan: "go-plus", planSource: "configured" }],
      new Map(),
    )
    expect(cleared[0]!.plan).toBeUndefined()
    expect(cleared[0]!.planSource).toBeUndefined()
  })

  test("projects plan-specific capacity independently per account and falls back to minimum", () => {
    const models = catalog()
    const prior = {
      models: GoCapacityPrior.fromCatalog(models),
      catalog: models,
      fetchedAt: monday,
      status: "ok" as const,
    }
    const at = monday + hour
    const resource = (accountID: string): Capacity.GoResource => ({
      accountID,
      remainingFraction: 1,
      resetAt: monday + 5 * hour,
      snapshotAt: monday,
      status: "ok",
    })
    const plans = new Map<string, Catalog.GoPlan>([
      ["zen-aaaaaaaaaaaa", "go-plus"],
      ["zen-bbbbbbbbbbbb", "go-teams"],
    ])
    const applied = Capacity.withAccountPlans(
      [resource("zen-aaaaaaaaaaaa"), resource("zen-bbbbbbbbbbbb"), resource("zen-cccccccccccc")],
      plans,
    )
    const snapshot = Capacity.buildGoSnapshot({ prior, resources: applied, entries: [], at })
    const byAccount = new Map(snapshot.accounts.map((account) => [account.accountID, account]))
    const estimate = (accountID: string) => byAccount.get(accountID)!.estimates[0]!
    expect(estimate("zen-aaaaaaaaaaaa").subscriptionPlan).toBe("go-plus")
    expect(estimate("zen-aaaaaaaaaaaa").entitlementBasis).toBe("configured-plan")
    expect(estimate("zen-bbbbbbbbbbbb").subscriptionPlan).toBe("go-teams")
    expect(estimate("zen-bbbbbbbbbbbb").entitlementBasis).toBe("configured-plan")
    expect(estimate("zen-cccccccccccc").subscriptionPlan).toBeUndefined()
    expect(estimate("zen-cccccccccccc").entitlementBasis).toBe("minimum-published-plan")
    // Each account uses its own allowance; one account's plan cannot bleed into
    // another, and the unknown account remains the smallest published allowance.
    expect(estimate("zen-aaaaaaaaaaaa").baselineRequests).toBeCloseTo(
      2 * estimate("zen-cccccccccccc").baselineRequests,
      10,
    )
    expect(estimate("zen-bbbbbbbbbbbb").baselineRequests).toBeCloseTo(
      1.05 * estimate("zen-cccccccccccc").baselineRequests,
      10,
    )
  })

  test("unknown settlement model fails remaining projections closed", () => {
    const models = catalog()
    const prior = { models: GoCapacityPrior.fromCatalog(models), catalog: models, fetchedAt: monday, status: "ok" as const }
    const resource: Capacity.GoResource = {
      accountID: "acct", remainingFraction: .8, resetAt: monday + 5 * hour,
      snapshotAt: monday, status: "ok",
    }
    const result = Capacity.applyLocalDepletion({
      prior, resources: [resource], settlements: [{ accountID: "acct", modelID: "missing", completedAt: at, tokens }], at,
    })[0]!
    expect(result.localUnnormalizedRequests).toBe(1)
    expect(Capacity.estimateGoModel({ prior: prior.models[0]!, resource: result, at }).projectionStatus).toBe("incomplete-local-accounting")
  })

  test("rejects a partial cold-start catalog instead of publishing a tiny authority", async () => {
    const cache = GoCapacityPrior.createCache({
      now: () => 1000,
      fetch: async () => Response.json(list(deepseek)),
    })
    const snapshot = await Effect.runPromise(cache.get())
    expect(snapshot.status).toBe("error")
    expect(snapshot.models).toEqual([])
    expect(snapshot.fetchedAt).toBe(0)
  })

  test("reconciles exact settlement-time debits with expected-schedule reference prices", () => {
    const models = catalog()
    const model = models[0]!
    const prior = {
      models: GoCapacityPrior.fromCatalog(models),
      catalog: models,
      fetchedAt: monday,
      status: "ok" as const,
    }
    const resource: Capacity.GoResource = {
      accountID: "acct",
      remainingFraction: 1,
      resetAt: monday + 5 * hour,
      snapshotAt: monday,
      status: "ok",
      observedWindows: [{ window: "week", remainingFraction: 1, resetAt: monday + 7 * 24 * hour }],
    }
    const offAt = monday + 4.5 * hour
    const debit = (completedAt: number) =>
      Capacity.applyLocalDepletion({
        prior,
        resources: [resource],
        settlements: [{ accountID: "acct", modelID: model.id, completedAt, tokens }],
        at: completedAt + 1,
      })[0]!
    const peak = debit(at)
    const off = debit(offAt)
    expect(peak.localFractionConsumed).toBeCloseTo(2 * off.localFractionConsumed!, 12)
    expect(1 - peak.observedWindows![0]!.remainingFraction).toBeCloseTo(
      2 * (1 - off.observedWindows![0]!.remainingFraction),
      12,
    )

    const evidence = (completedAt: number) => {
      let state: ReturnType<typeof observeYieldStatistic> | undefined
      for (const index of [1, 2, 3]) {
        state = observeYieldStatistic(state, {
          sessionID: `s${index}`,
          completedAt: completedAt + index,
          tokens,
        })
      }
      return state
    }
    const estimate = (completedAt: number) =>
      Capacity.estimateGoModel({
        prior: prior.models[0]!,
        resource,
        state: evidence(completedAt),
        at: completedAt + 10,
      })
    // Personal workload evidence is repriced on the same expected weekly
    // schedule as the reference, never at the clock time it was observed.
    expect(estimate(at).workloadMultiplier).toBeCloseTo(estimate(offAt).workloadMultiplier, 12)
  })

  test("fails closed on an explicit unknown plan and falls back only to the smallest published allowance", () => {
    const model = catalog()[0]!
    expect(Catalog.windowBudget(model, "5h", "go-enterprise" as unknown as Catalog.GoPlan)).toBeUndefined()
    expect(Catalog.minimumPlan(model)).toBe("go")
    expect(Catalog.windowBudget(model, "month")).toBe(100)
    expect(Catalog.windowBudget(model, "month", "go-plus")).toBe(200)
    expect(Catalog.windowBudget(model, "month", "go-teams")).toBe(105)
  })

  test("labels catalog capacity without claiming the legacy calibrated interval", () => {
    const models = catalog()
    const prior = {
      models: GoCapacityPrior.fromCatalog(models),
      catalog: models,
      fetchedAt: monday,
      status: "ok" as const,
    }
    const resource: Capacity.GoResource = {
      accountID: "acct",
      remainingFraction: 0.5,
      resetAt: monday + 5 * hour,
      snapshotAt: monday,
      status: "ok",
    }
    const estimate = Capacity.estimateGoModel({
      prior: prior.models[0]!,
      resource,
      at: monday + hour,
    })
    expect(estimate.predictiveRange).toMatchObject({
      status: "unavailable",
      reason: "economics-prior-changed",
    })
    const view = Capacity.goProviderView(
      Capacity.buildGoSnapshot({
        prior,
        resources: [resource],
        entries: [],
        routedAccountID: "acct",
        at: monday + hour,
      }),
    )
    expect(view.defaultEstimates[0]!.source).toBe("standardized-workload-prior")
    expect(view.defaultEstimates[0]!.reason).toContain("smallest published")
  })

  test("bounds refresh retries, rejects catalog shrink, preserves source age across a restart", async () => {
    let now = 1000
    let calls = 0
    let stored: { fetchedAt: number; raw: unknown } | undefined
    let raw: unknown = list(deepseek, tiered, base("other"), free)
    const fetch = async (url: string | URL | Request) => {
      expect(String(url)).toBe(Catalog.GO_CATALOG_URL)
      calls++
      return Response.json(raw)
    }
    const store = { load: async () => stored, save: async (v: { fetchedAt: number; raw: unknown }) => { stored = v } }
    const options = { now: () => now, ttlMs: 50, retryMs: 20, store, fetch }
    const cache = GoCapacityPrior.createCache(options)
    const first = await Effect.runPromise(cache.get())
    expect(first.status).toBe("ok")
    expect(first.models.length).toBe(3)
    expect(calls).toBe(1)
    const restart = await Effect.runPromise(GoCapacityPrior.createCache(options).get())
    expect(restart.fetchedAt).toBe(1000)
    expect(calls).toBe(1)
    now = 1100
    raw = list(deepseek)
    const stale = await Effect.runPromise(cache.get())
    expect(stale.status).toBe("stale")
    expect(stale.fetchedAt).toBe(1000)
    expect(stale.models.length).toBe(3)
    await Effect.runPromise(cache.get())
    expect(calls).toBe(2)
    now += 21
    raw = list(deepseek, tiered, base("other"), free)
    expect((await Effect.runPromise(cache.get())).status).toBe("ok")
    expect(calls).toBe(3)
  })
})
