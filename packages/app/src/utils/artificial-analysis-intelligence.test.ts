import { describe, expect, test } from "bun:test"
import {
  indexIntelligence,
  intelligenceForModel,
  sortByIntelligence,
} from "./artificial-analysis-intelligence"

const sample = [
  { slug: "gpt-6", name: "GPT-6", creator: "OpenAI", intelligenceIndex: 57.2 },
  { slug: "gemini-4-pro", name: "Gemini 4 Pro", creator: "Google", intelligenceIndex: 62.1 },
  { slug: "model-zero", name: "Model Zero", creator: "Other", intelligenceIndex: 0 },
]
const item = (provider: string, id: string, name: string) => ({ id, name, provider: { id: provider } })

describe("Artificial Analysis Intelligence Index model projection", () => {
  test("exact creator-qualified API ids match independent of serving provider", () => {
    const index = indexIntelligence(sample)
    expect(intelligenceForModel(item("openrouter", "openai/gpt-6", "GPT-6"), index)).toBe(57.2)
    expect(intelligenceForModel(item("openrouter", "google/gemini-4-pro", "Gemini 4 Pro"), index)).toBe(62.1)
    expect(intelligenceForModel(item("google", "gemini-4-pro", "Gemini 4 Pro"), index)).toBe(62.1)
  })
  test("creator mismatches and ambiguous short names never borrow another model's score", () => {
    const index = indexIntelligence([
      { slug: "shared", name: "Shared", creator: "Company A", intelligenceIndex: 10 },
      { slug: "shared", name: "Shared", creator: "Company B", intelligenceIndex: 88 },
    ])
    expect(intelligenceForModel(item("openrouter", "company-c/shared", "Shared"), index)).toBeUndefined()
    expect(intelligenceForModel(item("provider", "shared", "Shared"), index)).toBeUndefined()
    expect(intelligenceForModel(item("provider", "absent", "Shared"), index)).toBeUndefined()
  })
  test("zero is a known valid score, missing never sorts as zero", () => {
    const priceOrder = [
      item("provider", "unknown", "Unknown"),
      item("provider", "model-zero", "Zero"),
      item("provider", "gpt-6", "GPT"),
      item("provider", "gemini-4-pro", "Gemini"),
    ]
    const index = indexIntelligence(sample)
    const scores = new Map(priceOrder.flatMap((model) => {
      const score = intelligenceForModel(model, index)
      return score === undefined ? [] : [[`${model.provider.id}:${model.id}`, score] as const]
    }))
    expect(sortByIntelligence(priceOrder, scores).map((model) => model.id)).toEqual([
      "gemini-4-pro", "gpt-6", "model-zero", "unknown",
    ])
    expect(priceOrder[0].id).toBe("unknown")
  })
  test("ties inherit existing price order and sorting does not mutate original array", () => {
    const a = item("p", "a", "A"), b = item("p", "b", "B"), c = item("p", "c", "C")
    const original = [b, a, c]
    const scores = new Map([["p:b", 5], ["p:a", 5]])
    expect(sortByIntelligence(original, scores)).toEqual(original)
    expect(original).toEqual([b, a, c])
  })
})
