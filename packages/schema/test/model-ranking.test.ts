import { describe, expect, test } from "bun:test"
import {
  compareByCheapness,
  priceConfidence,
  sortByCheapness,
  type CheapnessModel,
  type RankingBasis,
} from "../src/model-select/cost"
import { evaluateGeneralUsageYield, generalRankingWorkloads, type GeneralWorkload } from "../src/model-select/general-yield"
import { FALLBACK_WORKLOAD_CORPUS } from "../src/model-select/usage-yield"

// One cache-heavy coding request: the shape the user's own usage reports.
const general: GeneralWorkload = {
  inputTokens: 1_000,
  cacheReadTokens: 55_000,
  cacheWriteTokens: 0,
  outputTokens: 200,
  reasoningTokens: 0,
}
const basis: RankingBasis = { workloads: generalRankingWorkloads(general) }

// Published full price list, including the discounted re-read price.
const priced = (id: string, input: number, output: number, read: number, extra: Partial<CheapnessModel> = {}): CheapnessModel => ({
  id,
  name: id,
  provider: { id: "vendor" },
  cost: { input, output, cache: { read, write: 0 } },
  ...extra,
})

// No discounted re-read price published: the normal input price is assumed.
const assumed = (id: string, input: number, output: number, extra: Partial<CheapnessModel> = {}): CheapnessModel => ({
  id,
  name: id,
  provider: { id: "vendor" },
  cost: { input, output, cache: { read: input, write: 0, readAssumed: true } },
  ...extra,
})

const unpriced = (id: string, extra: Partial<CheapnessModel> = {}): CheapnessModel => ({
  id,
  name: id,
  provider: { id: "vendor" },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  ...extra,
})

const idsOf = (models: CheapnessModel[]) => models.map((model) => model.id)

let seed = 0x5eed1234
const random = () => {
  seed ^= seed << 13
  seed ^= seed >>> 17
  seed ^= seed << 5
  return (seed >>> 0) / 0x100000000
}

const randomCatalog = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    priced(`model-${index}`, 0.1 + random() * 20, 0.2 + random() * 60, random() * 2, { limit: { context: 500_000 } }),
  )

// The picker's displayed requests-per-$1 figure for one model on the same workload.
const displayedCost = (model: CheapnessModel) =>
  evaluateGeneralUsageYield({
    model: { id: model.id, name: model.name, provider: model.provider },
    cost: model.cost,
    general,
    source: "standardized-workload-prior",
    contextLimit: model.limit?.context,
  }).costPerEquivalentRequest

describe("model ranking", () => {
  test("cheapest first is exactly the order of the displayed per-request cost", () => {
    const sorted = sortByCheapness(randomCatalog(60), basis)
    for (let index = 1; index < sorted.length; index++) {
      expect(displayedCost(sorted[index - 1]!)!).toBeLessThanOrEqual(displayedCost(sorted[index]!)!)
    }
  })

  test("an order is independent of the order the models arrive in", () => {
    const models = randomCatalog(30)
    const reference = idsOf(sortByCheapness(models, basis))
    for (let shuffle = 0; shuffle < 5; shuffle++) {
      const permuted = models.map((model) => ({ model, key: random() })).sort((a, b) => a.key - b.key).map(({ model }) => model)
      expect(idsOf(sortByCheapness(permuted, basis))).toEqual(reference)
    }
  })

  test("pairwise comparison agrees with the sorted list", () => {
    const sorted = sortByCheapness(randomCatalog(25), basis)
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        expect(compareByCheapness(sorted[i]!, sorted[j]!, basis)).toBeLessThanOrEqual(0)
        expect(compareByCheapness(sorted[j]!, sorted[i]!, basis)).toBeGreaterThanOrEqual(0)
      }
    }
  })

  test("with no workload, every model is priced on the standardized corpus", () => {
    const models = randomCatalog(20)
    expect(idsOf(sortByCheapness(models))).toEqual(idsOf(sortByCheapness(models, { workloads: FALLBACK_WORKLOAD_CORPUS })))
  })

  test("recorded use never changes a model's price", () => {
    const cheap = priced("cheap", 1, 2, 0.1)
    const dear = priced("dear", 5, 10, 0.5)
    const recorded = new Map([["vendor:cheap", { cost: 9_999, count: 500 }]])
    expect(idsOf(sortByCheapness([dear, cheap], { ...basis, recorded }))).toEqual(["cheap", "dear"])
  })

  test("recorded use breaks an exact price tie ahead of unrecorded models", () => {
    const first = priced("first", 1, 2, 0.1)
    const second = priced("second", 1, 2, 0.1)
    const recorded = new Map([["vendor:second", { cost: 0.001, count: 3 }]])
    expect(idsOf(sortByCheapness([first, second], { ...basis, recorded }))).toEqual(["second", "first"])
  })

  test("too few recorded requests do not count as recorded", () => {
    const recorded = new Map([["vendor:thin", { cost: 0.001, count: 2 }]])
    expect(priceConfidence(priced("thin", 1, 2, 0.1), { ...basis, recorded })).toBe("calculated")
  })

  test("confidence breaks an exact tie: a complete price list before an assumed discount", () => {
    // Both cost the same: the assumed re-read price equals the input price (1).
    const complete = priced("z-complete", 1, 2, 1)
    const guessed = assumed("a-guessed", 1, 2)
    expect(displayedCost(complete)).toBeCloseTo(displayedCost(guessed)!, 12)
    expect(priceConfidence(complete)).toBe("calculated")
    expect(priceConfidence(guessed)).toBe("listed")
    expect(idsOf(sortByCheapness([guessed, complete], basis))).toEqual(["z-complete", "a-guessed"])
  })

  test("an assumed re-read price is priced at the normal input rate", () => {
    const assumedModel = assumed("assumed", 1, 2)
    const cheapPublished = priced("published", 1, 2, 0.1)
    expect(idsOf(sortByCheapness([assumedModel, cheapPublished], basis))).toEqual(["published", "assumed"])
  })

  test("free models come first, then paid, then unpriced", () => {
    const free: CheapnessModel = {
      id: "model:free",
      name: "Model (Free)",
      provider: { id: "openrouter" },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    }
    const paid = priced("paid", 0.5, 1, 0.05)
    const empty = unpriced("empty")
    expect(idsOf(sortByCheapness([empty, paid, free], basis))).toEqual(["model:free", "paid", "empty"])
  })

  test("a model that cannot take your typical request ranks below the priced models that can", () => {
    const tiny = priced("tiny", 0.01, 0.01, 0.001, { limit: { context: 10_000 } })
    const dear = priced("dear", 5, 10, 0.5, { limit: { context: 200_000 } })
    const empty = unpriced("empty", { limit: { context: 200_000 } })
    expect(idsOf(sortByCheapness([empty, tiny, dear], basis))).toEqual(["dear", "tiny", "empty"])
  })

  test("inside the free tier, a model that would save you more orders first", () => {
    const betterDeal: CheapnessModel = {
      id: "good:free",
      name: "Good (Free)",
      provider: { id: "openrouter" },
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    }
    const worseDeal: CheapnessModel = { ...betterDeal, id: "bad:free", name: "Bad (Free)" }
    const fallback = new Map([
      ["good:free", priced("good", 0.1, 0.1, 0.01).cost],
      ["bad:free", priced("bad", 50, 50, 5).cost],
    ])
    // A free model's value is what its paid sibling would have cost, so the
    // sibling priced at $50 represents the bigger saving and ranks first.
    expect(idsOf(sortByCheapness([betterDeal, worseDeal], { ...basis, pricingFallback: fallback }))).toEqual([
      "bad:free",
      "good:free",
    ])
  })

  test("the typical request is the only workload, so no request mix can reorder models", () => {
    expect(generalRankingWorkloads({ ...general, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 })).toBeUndefined()
    const workloads = generalRankingWorkloads({ ...general, reasoningTokens: 200 })
    expect(workloads?.[0]?.outputTokens).toBe(400)
  })
})
