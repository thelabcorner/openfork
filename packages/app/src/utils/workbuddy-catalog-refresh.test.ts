import { afterEach, expect, test } from "bun:test"
import { nextWorkBuddyPromotionExpiry, nextWorkBuddyRateDeadline, projectWorkBuddyRate, refreshWorkBuddyCatalog, resetWorkBuddyCatalogRefreshForTest, shouldSyncWorkBuddyProviderCatalog, workBuddyPublishedRateFor } from "./workbuddy-catalog-refresh"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  resetWorkBuddyCatalogRefreshForTest()
})

const server = { url: "http://localhost:12345", username: "test-user", password: "test-password" }

test("only a deliberately located picker can fetch the WorkBuddy provider; concurrent opens singleflight", async () => {
  let calls = 0
  let complete!: (value: Response) => void
  globalThis.fetch = (async (input, init) => {
    calls++
    expect(String(input)).toContain("/provider/workbuddy/catalog/refresh?directory=")
    expect(String(input)).toContain(encodeURIComponent("C:/valid workspace"))
    expect(init?.method).toBe("POST")
    expect(init?.headers).toHaveProperty("Authorization")
    return await new Promise<Response>((resolve) => { complete = resolve })
  }) as typeof fetch
  expect((await refreshWorkBuddyCatalog(server, undefined)).status).toBe("unavailable")
  expect(calls).toBe(0)
  const first = refreshWorkBuddyCatalog(server, "C:/valid workspace")
  const second = refreshWorkBuddyCatalog(server, "C:/valid workspace")
  expect(first).toBe(second)
  await Promise.resolve()
  expect(calls).toBe(1)
  const at = Date.now()
  complete(Response.json({
    providerID: "workbuddy", status: "fresh", modelCount: 21, lastSuccessAt: Date.now(),
    rates: {
      hy4free: {
        credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionLabel: "Free now",
        promotionExpiresAt: at + 60_000,
        promotionBaseCredits: 0.29, promotionBaseFree: false, promotionBaseLabel: "x0.29",
      },
      "hy4free@wb-alice": { credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionLabel: "Free now" },
      "hy4free@wb-bob": { credits: 0.29, creditsFree: false, creditsLabel: "x0.29" },
      "gpt-6-astra": { credits: 6.67, creditsFree: false, creditsLabel: "x6.67" },
      "unknown-price": { credits: 0, creditsFree: false, creditsLabel: "" },
    },
  }))
  expect((await first).modelCount).toBe(21)
  expect((await second).status).toBe("fresh")
  expect(workBuddyPublishedRateFor(server, "C:/valid workspace", "hy4free", at)?.promotionLabel).toBe("Free now")
  expect(workBuddyPublishedRateFor(server, "C:/valid workspace", "hy4free", at + 60_000))
    .toEqual({ credits: 0.29, creditsFree: false, creditsLabel: "x0.29" })
  expect(workBuddyPublishedRateFor(server, "C:/valid workspace", "hy4free#ctx-1000000@wb-alice")?.creditsFree).toBe(true)
  expect(workBuddyPublishedRateFor(server, "C:/valid workspace", "hy4free@wb-bob")?.credits).toBe(0.29)
  expect(workBuddyPublishedRateFor(server, "C:/valid workspace", "gpt-6-astra")?.credits).toBe(6.67)
  expect(workBuddyPublishedRateFor(server, "C:/another workspace", "hy4free")).toBeUndefined()
  const reopened = await refreshWorkBuddyCatalog(server, "C:/valid workspace")
  expect(reopened.status).toBe("cached")
  expect(reopened.modelCount).toBe(21)
  expect(calls).toBe(1)
})

test("promotion reactivity schedules only the next expiry; no periodic tick without active offers", () => {
  const rates = {
    expired: { credits: 0.2, creditsFree: false, creditsLabel: "x0.20", promotionExpiresAt: 900 },
    later: { credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionExpiresAt: 1400 },
    first: { credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionExpiresAt: 1200 },
  }
  expect(nextWorkBuddyPromotionExpiry(rates, 1000)).toBe(1200)
  expect(nextWorkBuddyPromotionExpiry(rates, 1200)).toBe(1400)
  expect(nextWorkBuddyPromotionExpiry(rates, 1400)).toBeUndefined()
  expect(nextWorkBuddyPromotionExpiry(undefined, 1000)).toBeUndefined()
  expect(nextWorkBuddyPromotionExpiry({ paid: { credits: 1, creditsFree: false, creditsLabel: "x1" } }, 1000)).toBeUndefined()
  expect(nextWorkBuddyRateDeadline(rates, 1000, 1000)).toBe(1200)
  expect(nextWorkBuddyRateDeadline(undefined, 1000, 1000)).toBe(301000)
  expect(nextWorkBuddyRateDeadline(undefined, 1000, 301000)).toBeUndefined()
  expect(nextWorkBuddyRateDeadline({ later: rates.later }, 1000, 301000)).toBeUndefined()
  expect(nextWorkBuddyRateDeadline({ later: rates.later }, undefined, 1000)).toBeUndefined()
})

test("published free rates expire at server success TTL without resurrecting stale quota promotions", async () => {
  const at = Date.now()
  const stale = at - 6 * 60_000
  globalThis.fetch = (async () => Response.json({
    providerID: "workbuddy", status: "cached", modelCount: 2, lastSuccessAt: stale,
    rates: {
      hy4free: { credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionLabel: "Free now" },
      "gpt-6-astra": { credits: 6.67, creditsFree: false, creditsLabel: "x6.67" },
    },
  })) as unknown as typeof fetch
  expect((await refreshWorkBuddyCatalog(server, "C:/stale-prices")).status).toBe("cached")
  const staleRate = workBuddyPublishedRateFor(server, "C:/stale-prices", "hy4free")
  expect(staleRate).toEqual({ credits: 0, creditsFree: false, creditsLabel: "" })
  expect(projectWorkBuddyRate(staleRate, {
    rate: 0, rateFree: true, promotionLabel: "Previously free",
  })).toBeUndefined()
  expect(workBuddyPublishedRateFor(server, "C:/stale-prices", "gpt-6-astra"))
    .toEqual({ credits: 0, creditsFree: false, creditsLabel: "" })
})

test("authoritative rate map omissions cannot resurrect stale free quota claims", async () => {
  const at = Date.now()
  globalThis.fetch = (async () => Response.json({
    providerID: "workbuddy", status: "fresh", modelCount: 1, lastSuccessAt: at,
    rates: { hy4free: { credits: 0, creditsFree: true, creditsLabel: "x0.00" } },
  })) as unknown as typeof fetch
  await refreshWorkBuddyCatalog(server, "C:/rate-missing")
  const missing = workBuddyPublishedRateFor(server, "C:/rate-missing", "obsolete-model")
  expect(missing).toEqual({ credits: 0, creditsFree: false, creditsLabel: "" })
  expect(projectWorkBuddyRate(missing, { rateFree: true, promotionLabel: "Old free" })).toBeUndefined()
})

test("both freshly fetched and server-cached catalogs invalidate passive picker models", () => {
  expect(shouldSyncWorkBuddyProviderCatalog("fresh")).toBe(true)
  expect(shouldSyncWorkBuddyProviderCatalog("cached")).toBe(true)
  expect(shouldSyncWorkBuddyProviderCatalog("degraded")).toBe(true)
  for (const status of ["failed", "retry-after", "unavailable"] as const) {
    expect(shouldSyncWorkBuddyProviderCatalog(status)).toBe(false)
  }
})

test("a partial enterprise refresh retains models but exposes degraded provenance", async () => {
  globalThis.fetch = (async () => Response.json({
    providerID: "workbuddy",
    status: "degraded",
    modelCount: 7,
    lastSuccessAt: Date.now(),
    rates: { "enterprise-chat": { credits: 0.22, creditsFree: false, creditsLabel: "x0.22" } },
    diagnostics: {
      checkedAccounts: 1, lastCheckedAt: Date.now(),
      global: { "http-2xx": 1 },
      enterprise: { "http-5xx": 1 },
      cachedEnterpriseAccounts: 1,
    },
  })) as unknown as typeof fetch
  const result = await refreshWorkBuddyCatalog(server, "C:/degraded-workspace")
  expect(result.status).toBe("degraded")
  expect(result.diagnostics?.enterprise["http-5xx"]).toBe(1)
  expect(shouldSyncWorkBuddyProviderCatalog(result.status)).toBe(true)
  expect(workBuddyPublishedRateFor(server, "C:/degraded-workspace", "enterprise-chat"))
    .toMatchObject({ credits: 0.22, creditsFree: false })
  const reopened = await refreshWorkBuddyCatalog(server, "C:/degraded-workspace")
  expect(reopened.status).toBe("degraded")
  expect(reopened.modelCount).toBe(7)
  expect(reopened.diagnostics?.cachedEnterpriseAccounts).toBe(1)
})

test("network failure does not fabricate refreshed data and is rate-limited", async () => {
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    throw new Error("offline fixture")
  }) as unknown as typeof fetch
  expect((await refreshWorkBuddyCatalog(server, "C:/offline")).status).toBe("failed")
  expect((await refreshWorkBuddyCatalog(server, "C:/offline")).status).toBe("retry-after")
  expect(calls).toBe(1)
})

test("401/403/5xx and malformed success bodies never appear as fresh catalog data", async () => {
  let calls = 0
  for (const status of [401, 403, 503] as const) {
    globalThis.fetch = (async () => {
      calls++
      return new Response("fixture failure", { status })
    }) as unknown as typeof fetch
    const directory = `C:/http-${status}`
    expect((await refreshWorkBuddyCatalog(server, directory)).status).toBe("failed")
    expect((await refreshWorkBuddyCatalog(server, directory)).status).toBe("retry-after")
    expect(workBuddyPublishedRateFor(server, directory, "hy4free")).toBeUndefined()
  }
  globalThis.fetch = (async () => {
    calls++
    return Response.json({ providerID: "workbuddy", status: "not-real", modelCount: 21 })
  }) as unknown as typeof fetch
  expect((await refreshWorkBuddyCatalog(server, "C:/malformed-response")).status).toBe("failed")
  expect(calls).toBe(4)
})

test("catalog-authoritative pricing distinguishes free, paid, unknown and stale measured rates", () => {
  const hy4free = { credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionLabel: "Free now" }
  expect(projectWorkBuddyRate(hy4free, { rate: 0.29, promotionLabel: "old offer" }, 0.29))
    .toMatchObject({ rate: 0, free: true, promotion: "Free now", personalized: false })
  expect(projectWorkBuddyRate({ credits: 6.67, creditsFree: false, creditsLabel: "x6.67" }))
    .toMatchObject({ rate: 6.67, free: false, personalized: false })
  expect(projectWorkBuddyRate({ credits: 0, creditsFree: false, creditsLabel: "" })).toBeUndefined()
  expect(projectWorkBuddyRate(
    { credits: 0, creditsFree: false, creditsLabel: "" },
    { rate: 1.33, rateFree: true, promotionLabel: "Stale free" },
    1.56,
  )).toBeUndefined()
  expect(projectWorkBuddyRate(
    { credits: 6.67, creditsFree: false, creditsLabel: "x6.67" },
    { rate: 0, rateFree: true, promotionLabel: "Expired free" },
    1.56,
  )).toEqual({ rate: 6.67, free: false, label: "x6.67", personalized: false })
  expect(projectWorkBuddyRate(undefined, { rate: 0 })).toBeUndefined()
  expect(projectWorkBuddyRate(undefined, { rate: 1.33 }, 1.56))
    .toMatchObject({ rate: 1.56, free: false, personalized: true })
})
