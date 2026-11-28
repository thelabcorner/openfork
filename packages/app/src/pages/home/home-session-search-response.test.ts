import { describe, expect, test } from "bun:test"
import { isArchivedSearchSession, normalizeSessionSearchResponse } from "./home-session-search-response"

describe("V2 archived session search appearance on OpenFork", () => {
  const session = (archived?: number) => ({
    time: { created: 1, updated: 2, ...(archived === undefined ? {} : { archived }) },
  })

  test("an archived search hit is dimmed, including the valid zero timestamp", () => {
    expect(isArchivedSearchSession(session(77))).toBe(true)
    expect(isArchivedSearchSession(session(0))).toBe(true)
  })

  test("ordinary and newly reactivated search hits retain normal prominence", () => {
    expect(isArchivedSearchSession(session())).toBe(false)
  })

  test("existing V1-backed search response envelopes still normalize correctly", () => {
    const result = { titleMatches: [], messageMatches: [] }
    expect(normalizeSessionSearchResponse(result)).toEqual(result)
    expect(normalizeSessionSearchResponse({ data: result })).toEqual(result)
    expect(normalizeSessionSearchResponse({ data: { data: result } })).toEqual(result)
  })
})
