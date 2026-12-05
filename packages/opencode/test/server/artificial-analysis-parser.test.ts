import { describe, expect, test } from "bun:test"
import { parseArtificialAnalysisPage } from "../../src/server/routes/instance/httpapi/handlers/artificial-analysis"

const page = (rows: unknown[], more = false, version: unknown = 5) => ({
  intelligence_index_version: version,
  pagination: { page: 1, has_more: more },
  data: rows,
})
const record = (score: unknown, slug = "glm-5-3") => ({
  slug,
  name: "GLM 5.3",
  model_creator: { name: "Z AI" },
  evaluations: { artificial_analysis_intelligence_index: score },
  pricing: { price_1m_input_tokens: 10 },
  artificial_analysis_intelligence_index_cost: { total_cost: 9999 },
})

describe("Artificial Analysis API trust boundary", () => {
  test("reads the current free-tier shape and only the Intelligence Index", () => {
    expect(parseArtificialAnalysisPage(page([record(31.7)], true))).toEqual({
      indexVersion: 5,
      hasMore: true,
      models: [{ slug: "glm-5-3", name: "GLM 5.3", creator: "Z AI", intelligenceIndex: 31.7 }],
    })
  })
  test("null/invalid scores are unknown; score zero is valid", () => {
    expect(
      parseArtificialAnalysisPage(page([record(null), record(NaN), record(-5), record(0, "zero")]))?.models,
    ).toEqual([{ slug: "zero", name: "GLM 5.3", creator: "Z AI", intelligenceIndex: 0 }])
  })
  test("reads AA total_pages so oversized pagination can fail before wasting the request budget", () => {
    expect(
      parseArtificialAnalysisPage({
        ...page([record(42)]),
        pagination: { page: 1, has_more: true, total_pages: 50 },
      })?.totalPages,
    ).toBe(50)
    expect(
      parseArtificialAnalysisPage({
        ...page([record(42)]),
        pagination: { page: 1, has_more: true, total_pages: -1 },
      }),
    ).toBeUndefined()
  })

  test("rejects malformed pagination/response and never estimates missing metadata", () => {
    expect(parseArtificialAnalysisPage({ data: [], pagination: {} })).toBeUndefined()
    expect(parseArtificialAnalysisPage({ data: [], pagination: { has_more: 1 } })).toBeUndefined()
    expect(parseArtificialAnalysisPage(page([{ ...record(15), slug: null }, record(14, "")]))?.models).toEqual([])
    expect(parseArtificialAnalysisPage(page([], false, "bad"))?.indexVersion).toBeNull()
    expect(parseArtificialAnalysisPage(page([], false, 5.1))?.indexVersion).toBe(5.1)
  })
})
