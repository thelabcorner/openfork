import { describe, expect, test } from "bun:test"
import { buildResult } from "../../src/quota/format"
import {
  fingerprintQuotaCredential,
  persistentQuotaEntryExpired,
  persistentQuotaEntryMatchesCredential,
} from "../../src/quota/persistent-cache"
import { createQuotaCache, hasMeasurement, layerErrorOntoLastGood, NEXT_REFRESH_NOW } from "../../src/quota/providers/http"

type Cached = ReturnType<typeof buildResult>

describe("QuotaCache.nextRefreshAt", () => {
  test("an empty cache is re-readable immediately", () => {
    const cache = createQuotaCache<Cached>("probe")
    expect(cache.nextRefreshAt()).toBe(NEXT_REFRESH_NOW)
  })

  test("a freshly stored result is blocked for the TTL", () => {
    const cache = createQuotaCache<Cached>("probe")
    const before = Date.now()
    cache.store(buildResult({ providerId: "probe", providerName: "Probe", ok: true, configured: true }))
    const next = cache.nextRefreshAt()
    expect(next).toBeGreaterThanOrEqual(before + 300_000)
    expect(next).toBeLessThanOrEqual(Date.now() + 300_000)
  })

  test("a 429 cooldown outlasts the TTL when Retry-After is longer", () => {
    const cache = createQuotaCache<Cached>("probe")
    cache.coolDown(buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "429" }), 1_200_000)
    const next = cache.nextRefreshAt()
    // 20 min backoff, not the 5 min TTL — this is the case a flat client-side
    // constant gets wrong.
    expect(next).toBeGreaterThanOrEqual(Date.now() + 1_199_000)
    expect(next).toBeLessThanOrEqual(Date.now() + 1_200_000)
  })

  test("Retry-After is capped at the configured maximum", () => {
    const cache = createQuotaCache<Cached>("probe")
    cache.coolDown(buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "429" }), 9_999_999_999)
    expect(cache.nextRefreshAt()).toBeLessThanOrEqual(Date.now() + 3_600_000)
  })

  test("storing a fresh success clears an earlier cooldown", () => {
    const cache = createQuotaCache<Cached>("probe")
    cache.coolDown(buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "429" }), 1_200_000)
    cache.store(buildResult({ providerId: "probe", providerName: "Probe", ok: true, configured: true }))
    expect(cache.nextRefreshAt()).toBeLessThanOrEqual(Date.now() + 300_000)
  })

  test("reset returns to immediately re-readable", () => {
    const cache = createQuotaCache<Cached>("probe")
    cache.store(buildResult({ providerId: "probe", providerName: "Probe", ok: true, configured: true }))
    cache.reset()
    expect(cache.nextRefreshAt()).toBe(NEXT_REFRESH_NOW)
  })

  test("honours custom ttl and cooldown defaults", () => {
    const cache = createQuotaCache<Cached>("probe", { ttlMs: 1_000, cooldownDefaultMs: 2_000 })
    cache.store(buildResult({ providerId: "probe", providerName: "Probe", ok: true, configured: true }))
    expect(cache.nextRefreshAt()).toBeLessThanOrEqual(Date.now() + 1_000)
  })
})

describe("last-good retention on transient failures", () => {
  const measuredAt = 1_700_000_000_000
  const good = () => buildResult({
    providerId: "probe",
    providerName: "Probe",
    ok: true,
    configured: true,
    usage: { windows: { "5h": {} as never } },
    fetchedAt: measuredAt,
  })

  test("hasMeasurement distinguishes a real reading from an error envelope", () => {
    expect(hasMeasurement(good())).toBe(true)
    expect(hasMeasurement(buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "429" }))).toBe(false)
    // WorkBuddy's per-account `packages` are deliberately not a retainable
    // measurement here — its aggregation treats them as a successful fetch.
    expect(hasMeasurement({ packages: [{ id: "p" }] })).toBe(false)
    expect(hasMeasurement({ usage: { windows: {} } })).toBe(false)
    expect(hasMeasurement({ usage: { windows: {}, zenAccounts: [{ keyId: "k" }] } })).toBe(true)
  })

  test("credential fingerprints are stable and never contain the credential", () => {
    expect(fingerprintQuotaCredential("secret-token")).toMatch(/^[a-f0-9]{64}$/)
    expect(fingerprintQuotaCredential("secret-token")).toBe(fingerprintQuotaCredential("secret-token"))
    expect(fingerprintQuotaCredential("secret-token")).not.toBe(fingerprintQuotaCredential("other-token"))
    const entry = { credentialKey: fingerprintQuotaCredential("secret-token") }
    expect(persistentQuotaEntryMatchesCredential(entry, "secret-token")).toBe(true)
    expect(persistentQuotaEntryMatchesCredential(entry, "other-token")).toBe(false)
    expect(persistentQuotaEntryMatchesCredential({}, "secret-token")).toBe(false)
  })

  test("failed polls cannot rejuvenate an expired measurement", () => {
    const now = 1_700_000_000_000
    expect(persistentQuotaEntryExpired({ fetchedAt: now, measuredAt: now - 3_600_001 }, now)).toBe(true)
    expect(persistentQuotaEntryExpired({ fetchedAt: now - 3_600_001, measuredAt: now - 1_000 }, now)).toBe(false)
  })

  test("layerErrorOntoLastGood keeps numbers and timestamp but preserves the failure", () => {
    const error = buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "Rate limited (429)" })
    const layered = layerErrorOntoLastGood(error, good())
    expect(layered.ok).toBe(false)
    expect(layered.error).toBe("Rate limited (429)")
    expect(layered.usage).toEqual(good().usage)
    expect(layered.fetchedAt).toBe(measuredAt)
  })

  test("layerErrorOntoLastGood is a no-op without a prior measurement", () => {
    const error = buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "429" })
    expect(layerErrorOntoLastGood(error, undefined)).toBe(error)
    expect(error.usage).toBeNull()
  })

  test("coolDown serves and persists the layered result, not a bare error", () => {
    const cache = createQuotaCache<Cached>("probe", { persistentKey: undefined })
    cache.store(good())
    const error = buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "Rate limited (429)" })
    const layered = cache.coolDown(error, undefined)
    expect(cache.cachedResult()).toEqual(layered)
    expect(layered.ok).toBe(false)
    expect(layered.usage).toEqual(good().usage)
    expect(layered.fetchedAt).toBe(measuredAt)
  })

  test("a 429 before any successful read still shows only the error", () => {
    const cache = createQuotaCache<Cached>("probe")
    const error = buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "429" })
    const layered = cache.coolDown(error, undefined)
    expect(layered.usage).toBeNull()
  })

  test("a failure never borrows another credential's measurement", () => {
    const cache = createQuotaCache<Cached>("probe")
    cache.store(good(), "account-a")
    cache.store({ ...good(), fetchedAt: measuredAt + 1_000 }, "account-b")
    const error = buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "429" })
    expect(cache.coolDown(error, undefined, "account-a").usage).toBeNull()
  })

  test("fail retains the current credential's measurement without a cooldown", () => {
    const cache = createQuotaCache<Cached>("probe")
    cache.store(good(), "account-a")
    const error = buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "500" })
    const layered = cache.fail(error, "account-a")
    expect(layered.usage).toEqual(good().usage)
    expect(layered.fetchedAt).toBe(measuredAt)
    expect(cache.isCoolingDown()).toBe(false)
    expect(cache.cachedResult()).toEqual(layered)
  })

  test("switching credentials or resetting cannot resurrect stale usage", () => {
    const cache = createQuotaCache<Cached>("probe")
    cache.store(good(), "account-a")
    expect(cache.fresh("account-b")).toBeUndefined()
    const error = buildResult({ providerId: "probe", providerName: "Probe", ok: false, configured: true, error: "429" })
    expect(cache.coolDown(error, undefined, "account-b").usage).toBeNull()
    cache.store(good(), "account-b")
    cache.reset()
    expect(cache.coolDown(error, undefined, "account-b").usage).toBeNull()
  })
})
