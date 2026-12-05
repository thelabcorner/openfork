import { describe, expect, test } from "bun:test"
import { GO_CATALOG_URL } from "../src/model-select/go-catalog"
import type * as UsageProfileModule from "../src/model-select/usage-profile"

type UsageModule = typeof UsageProfileModule

const PRICING_CACHE_KEY = "openfork.go-catalog-pricing.v1"
const LEGACY_PRICING_CACHE_KEY = "openfork.go-pricing-table.v1"
const LEGACY_PROFILE_CACHE_KEY = "opencode.go-usage-profile.v1"

let epoch = 0
const loadFresh = async (): Promise<UsageModule> =>
  (await import(`../src/model-select/usage-profile?test=${++epoch}`)) as UsageModule

async function currentCatalog(): Promise<unknown> {
  // Trimmed subset of https://opencode.ai/inference/go/v1/models retrieved
  // 2026-12-03, preserving the real row ids, values, and conditional pricing.
  return JSON.parse(await Bun.file(new URL("./fixtures/go-catalog-current.json", import.meta.url)).text())
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

type FetchHarness = { readonly count: number; restore(): void }

function installFetch(handler: () => unknown): FetchHarness {
  const original = globalThis.fetch
  let count = 0
  globalThis.fetch = (async () => {
    count++
    return jsonResponse(await handler())
  }) as unknown as typeof fetch
  return {
    get count() {
      return count
    },
    restore() {
      globalThis.fetch = original
    },
  }
}

type StorageHarness = { readonly state: Map<string, string>; restore(): void }

function installStorage(initial: Record<string, string> = {}): StorageHarness {
  const state = new Map(Object.entries(initial))
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => state.get(key) ?? null,
      setItem: (key: string, value: string) => void state.set(key, value),
      removeItem: (key: string) => void state.delete(key),
    },
  })
  return {
    state,
    restore() {
      if (original) Object.defineProperty(globalThis, "localStorage", original)
      else Reflect.deleteProperty(globalThis, "localStorage")
    },
  }
}

type ClockHarness = { advance(ms: number): void; restore(): void }

function installClock(start = Date.now()): ClockHarness {
  const original = Date.now
  let now = start
  Date.now = () => now
  return {
    advance(ms: number) {
      now += ms
    },
    restore() {
      Date.now = original
    },
  }
}

function validCache(entries: unknown, fetchedAt = Date.now()) {
  return JSON.stringify({ version: 2, source: GO_CATALOG_URL, fetchedAt, entries })
}

const contextOverride = (threshold: number) => ({ when: { context: { gt: threshold } } })
const mondayMultiplier = { when: { utc_days: { in: ["mon"] } }, factor: 2 }

function syntheticModel(
  id: string,
  cost: unknown,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    name: id,
    type: "chat",
    limit: { context: 1_000_000 },
    cost,
    go: { monthly_usage: { go: 10, "go-plus": 20, "go-teams": 30 } },
    ...extra,
  }
}

describe("shared usage/pricing catalog loader", () => {
  test("projects the current public catalog fixture into exact-id rows", async () => {
    const storage = installStorage()
    const clock = installClock(Date.parse("2026-12-03T21:00:43Z"))
    const fetchHarness = installFetch(() => currentCatalog())
    try {
      const mod = await loadFresh()
      const tables = await mod.getUsageTables()
      expect(tables.profile).toEqual([])
      const rows = tables.pricing
      const byId = (id: string) => rows.filter((row) => row.names.length === 1 && row.names[0] === id)

      expect(byId("text-embedding-3-small")).toEqual([])
      expect(byId("glm-5.3")).toEqual([
        { names: ["glm-5.3"], pricing: { input: 1.4, output: 4.4, cache: { read: 0.26, write: 1.4 } } },
      ])
      expect(byId("longcat-2.5")[0]?.pricing.cache.write).toBe(0)
      expect(byId("iceman-contributor-free")[0]?.pricing).toEqual({
        input: 0,
        output: 0,
        cache: { read: 0, write: 0 },
      })

      const grok = byId("grok-4.7")
      expect(grok).toHaveLength(2)
      expect(grok.find((row) => row.threshold?.operator === "<=")?.pricing).toEqual({
        input: 2,
        output: 6,
        cache: { read: 0.5, write: 2 },
      })
      expect(grok.find((row) => row.threshold?.operator === ">")?.pricing).toEqual({
        input: 4,
        output: 12,
        cache: { read: 1, write: 4 },
      })

      const luna = byId("gpt-6-luna")
      expect(luna.find((row) => row.threshold?.operator === "<=")?.pricing.cache.write).toBe(0.25)
      expect(luna.find((row) => row.threshold?.operator === ">")?.pricing.cache.write).toBe(0.5)
      expect(luna.find((row) => row.threshold?.operator === ">")?.pricing.output).toBe(0.75)

      const qwen = byId("qwen3.7-plus")
      expect(qwen.find((row) => row.threshold?.operator === ">")?.pricing).toEqual({
        input: 1.2,
        output: 4.8,
        cache: { read: 0.12, write: 1.5 },
      })

      const deepseek = byId("deepseek-v4.1-flash")
      expect(deepseek.map((row) => row.timeRegime).sort((a, b) => String(a).localeCompare(String(b)))).toEqual([
        "off-peak",
        "peak",
      ])
      expect(deepseek.find((row) => row.timeRegime === "off-peak")?.pricing).toEqual({
        input: 0.15,
        output: 0.6,
        cache: { read: 0.003, write: 0.15 },
      })
      expect(deepseek.find((row) => row.timeRegime === "peak")?.pricing).toEqual({
        input: 0.3,
        output: 1.2,
        cache: { read: 0.006, write: 0.3 },
      })

      const tiers = mod.collectThresholdPricingFromIndex(mod.prepareThresholdIndex(rows), {
        id: "grok-4.7@zen-account",
        name: "Grok 4.7",
        family: "grok",
      })
      expect(tiers?.map((tier) => ({ operator: tier.operator, tokens: tier.thresholdTokens }))).toEqual([
        { operator: "<=", tokens: 200_000 },
        { operator: ">", tokens: 200_000 },
      ])
      expect(mod.matchUsagePricing(rows, { id: "deepseek-v4.1-flash@zen-account", name: "DeepSeek V4.1 Flash" })).toEqual(
        deepseek.find((row) => row.timeRegime === "off-peak")?.pricing,
      )
    } finally {
      fetchHarness.restore()
      clock.restore()
      storage.restore()
    }
  })

  test("uses a fresh persisted catalog cache without a network request", async () => {
    const entry = {
      names: ["cached-model"],
      pricing: { input: 1, output: 2, cache: { read: 0.1, write: 1 } },
    }
    const storage = installStorage({ [PRICING_CACHE_KEY]: validCache([entry]) })
    const fetchHarness = installFetch(() => {
      throw new Error("network must not be used for a fresh cache")
    })
    try {
      const mod = await loadFresh()
      expect(await mod.getUsagePricingTable()).toEqual([entry])
      expect(await mod.getUsageTables()).toEqual({ profile: [], pricing: [entry] })
      expect(fetchHarness.count).toBe(0)
    } finally {
      fetchHarness.restore()
      storage.restore()
    }
  })

  test("single-flights refresh, retains stale last-good data, and bounds retries", async () => {
    const storage = installStorage()
    const clock = installClock()
    const firstBody = await currentCatalog()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let handler: () => unknown = async () => {
      await gate
      return firstBody
    }
    const fetchHarness = installFetch(() => handler())
    try {
      const mod = await loadFresh()
      const requests = Promise.all([mod.getUsageTables(), mod.getUsagePricingTable()])
      release()
      const [tables, pricing] = await requests
      expect(fetchHarness.count).toBe(1)
      expect(tables.pricing).toEqual(pricing)
      expect(pricing.length).toBeGreaterThan(0)
      expect(await mod.getUsageProfileTable()).toEqual([])
      expect(fetchHarness.count).toBe(1)

      clock.advance(25 * 60 * 60 * 1000)
      handler = () => {
        throw new Error("synthetic Go catalog outage")
      }
      expect(await mod.getUsagePricingTable()).toEqual(pricing)
      expect(fetchHarness.count).toBe(2)
      expect(await mod.getUsageTables()).toEqual({ profile: [], pricing })
      expect(fetchHarness.count).toBe(2)

      clock.advance(61 * 1000)
      expect(await mod.getUsageTables()).toEqual({ profile: [], pricing })
      expect(fetchHarness.count).toBe(3)

      const stored = JSON.parse(storage.state.get(PRICING_CACHE_KEY) ?? "null")
      expect(stored?.entries).toEqual(pricing)
    } finally {
      fetchHarness.restore()
      clock.restore()
      storage.restore()
    }
  })

  test("ignores corrupted or empty caches and malformed catalogs", async () => {
    const storage = installStorage({
      [PRICING_CACHE_KEY]: "{not-json",
    })
    const fetchHarness = installFetch(() => ({ object: "list", data: [] }))
    try {
      const mod = await loadFresh()
      expect(await mod.getUsagePricingTable()).toEqual([])
      expect(fetchHarness.count).toBe(1)
      expect(storage.state.has(PRICING_CACHE_KEY)).toBe(false)
    } finally {
      fetchHarness.restore()
      storage.restore()
    }
  })

  test("retains last-good data when a later catalog has no usable pricing", async () => {
    const storage = installStorage()
    const clock = installClock()
    let body: unknown = await currentCatalog()
    const fetchHarness = installFetch(() => body)
    try {
      const mod = await loadFresh()
      const first = await mod.getUsagePricingTable()
      expect(first.length).toBeGreaterThan(0)

      clock.advance(2 * 60 * 60 * 1000)
      body = {
        object: "list",
        data: [syntheticModel("empty-prices", { text: { input: {}, output: {} } })],
      }
      expect(await mod.getUsagePricingTable()).toEqual(first)
      expect(fetchHarness.count).toBe(2)
      const stored = JSON.parse(storage.state.get(PRICING_CACHE_KEY) ?? "null")
      expect(stored?.entries).toEqual(first)

      clock.advance(61 * 1000)
      body = {
        object: "list",
        data: [
          syntheticModel("partial", {
            text: { input: { price: 1 }, output: { price: 2 } },
          }),
        ],
      }
      expect(await mod.getUsagePricingTable()).toEqual(first)
      expect(fetchHarness.count).toBe(3)
    } finally {
      fetchHarness.restore()
      clock.restore()
      storage.restore()
    }
  })

  test("migrates the retired markdown caches instead of trusting them", async () => {
    const legacyPricing = {
      fetchedAt: Date.now(),
      entries: [{ names: ["Old Go Model"], pricing: { input: 9, output: 9, cache: { read: 9, write: 9 } } }],
    }
    const legacyProfile = {
      fetchedAt: Date.now(),
      entries: [{ names: ["Old Go Model"], profile: { input: 1, cached: 1, output: 1 } }],
    }
    const storage = installStorage({
      [LEGACY_PRICING_CACHE_KEY]: JSON.stringify(legacyPricing),
      [LEGACY_PROFILE_CACHE_KEY]: JSON.stringify(legacyProfile),
    })
    const fetchHarness = installFetch(() => currentCatalog())
    try {
      const mod = await loadFresh()
      const tables = await mod.getUsageTables()
      expect(fetchHarness.count).toBe(1)
      expect(tables.profile).toEqual([])
      expect(tables.pricing.some((row) => row.names.includes("Old Go Model"))).toBe(false)
      expect(storage.state.has(LEGACY_PRICING_CACHE_KEY)).toBe(false)
      expect(storage.state.has(LEGACY_PROFILE_CACHE_KEY)).toBe(false)
      expect(JSON.parse(storage.state.get(PRICING_CACHE_KEY) ?? "null")?.entries).toEqual(tables.pricing)
    } finally {
      fetchHarness.restore()
      storage.restore()
    }
  })

  test("omits unrepresentable pricing and never turns missing cache prices into free", async () => {
    const storage = installStorage()
    const fetchHarness = installFetch(() => ({
      object: "list",
      data: [
        syntheticModel("flat-missing-write", {
          text: { input: { price: 1, cache: { read: 0.1 } }, output: { price: 2 } },
        }),
        syntheticModel("flat-explicit-zero-write", {
          text: { input: { price: 1, cache: { read: 0.1, write: 0 } }, output: { price: 2 } },
        }),
        syntheticModel("missing-output", {
          text: { input: { price: 1, cache: { read: 0.1 } }, output: {} },
        }),
        syntheticModel("combined", {
          text: {
            input: {
              price: 1,
              cache: { read: 0.1 },
              overrides: [{ ...contextOverride(1_000), price: 2 }],
            },
            output: { price: 2 },
          },
          multipliers: [mondayMultiplier],
        }),
        syntheticModel("partial-override", {
          text: {
            input: { price: 1, cache: { read: 0.1 }, overrides: [{ ...contextOverride(1_000), price: 2 }] },
            output: { price: 2 },
          },
        }),
        syntheticModel("time-only", {
          text: { input: { price: 1, cache: { read: 0.1 } }, output: { price: 2 } },
          multipliers: [mondayMultiplier],
        }),
        syntheticModel("context-only", {
          text: {
            input: {
              price: 1,
              cache: { read: 0.1 },
              overrides: [{ ...contextOverride(1_000), price: 2 }],
            },
            output: { price: 2, overrides: [{ ...contextOverride(1_000), price: 4 }] },
          },
        }),
      ],
    }))
    try {
      const mod = await loadFresh()
      const rows = await mod.getUsagePricingTable()
      const byId = (id: string) => rows.filter((row) => row.names.includes(id))

      expect(byId("flat-missing-write")[0]?.pricing.cache.write).toBe(1)
      expect(byId("flat-explicit-zero-write")[0]?.pricing.cache.write).toBe(0)
      expect(byId("missing-output")).toEqual([])
      expect(byId("combined")).toEqual([])
      expect(byId("partial-override")).toEqual([])
      expect(
        byId("time-only")
          .map((row) => row.timeRegime)
          .sort((a, b) => String(a).localeCompare(String(b))),
      ).toEqual(["off-peak", "peak"])
      expect(byId("context-only").map((row) => row.threshold?.tokens)).toEqual([1_000, 1_000])
    } finally {
      fetchHarness.restore()
      storage.restore()
    }
  })

  test("matches exact catalog IDs before fuzzy names for tiered models", async () => {
    const storage = installStorage()
    const cost = (threshold: number, price: number) => ({
      text: {
        input: { price, cache: { read: price / 10 }, overrides: [{ ...contextOverride(threshold), price: price * 2 }] },
        output: { price: price * 2, overrides: [{ ...contextOverride(threshold), price: price * 4 }] },
      },
    })
    const fetchHarness = installFetch(() => ({
      object: "list",
      data: [
        syntheticModel("glm-5.3", cost(1_000, 1)),
        syntheticModel("glm-5.3-flash", cost(2_000, 3)),
      ],
    }))
    try {
      const mod = await loadFresh()
      const rows = await mod.getUsagePricingTable()
      const index = mod.prepareThresholdIndex(rows)

      const flash = mod.collectThresholdPricingFromIndex(index, {
        id: "glm-5.3-flash",
        name: "GLM-5.3-Flash",
        family: "glm",
      })
      expect(flash?.map((tier) => tier.thresholdTokens)).toEqual([2_000, 2_000])

      const decorated = mod.collectThresholdPricingFromIndex(index, {
        id: "glm-5.3-flash@zen-account",
        name: "GLM-5.3-Flash",
      })
      expect(decorated?.map((tier) => tier.thresholdTokens)).toEqual([2_000, 2_000])

      const base = mod.collectThresholdPricingFromIndex(index, { id: "glm-5.3", name: "GLM-5.3" })
      expect(base?.map((tier) => tier.thresholdTokens)).toEqual([1_000, 1_000])

      expect(mod.matchUsagePricing(rows, { id: "glm-5.3-flash@zen-account", name: "GLM-5.3-Flash" })).toEqual(
        rows.find((row) => row.names.includes("glm-5.3-flash") && row.threshold?.operator === "<=")?.pricing,
      )
    } finally {
      fetchHarness.restore()
      storage.restore()
    }
  })

  test("rejects stale snapshots older than seven days and future-dated caches", async () => {
    const entry = {
      names: ["cached-model"],
      pricing: { input: 1, output: 2, cache: { read: 0.1, write: 1 } },
    }
    const now = Date.now()
    const storage = installStorage()
    const clock = installClock(now)
    const fetchHarness = installFetch(() => {
      throw new Error("synthetic outage")
    })
    try {
      const mod = await loadFresh()
      storage.state.set(PRICING_CACHE_KEY, validCache([entry], now - 8 * 24 * 60 * 60 * 1000))
      expect(await mod.getUsagePricingTable()).toEqual([])

      clock.advance(61_000)
      storage.state.set(PRICING_CACHE_KEY, validCache([entry], now + 10 * 60 * 1000))
      expect(await mod.getUsagePricingTable()).toEqual([])
      expect(fetchHarness.count).toBe(2)
    } finally {
      fetchHarness.restore()
      clock.restore()
      storage.restore()
    }
  })
})
