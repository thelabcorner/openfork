import { expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { pickerHasWorkBuddy, projectWorkBuddyRate, refreshWorkBuddyCatalog, resetWorkBuddyCatalogRefreshForTest, workBuddyPublishedRateFor } from "../src/utils/workbuddy-catalog-refresh"

test("a picker opened before bootstrap detects late WorkBuddy without tracking models while closed", () => {
  const [open, setOpen] = createSignal(false)
  const [models, setModels] = createSignal<Array<{ provider: { id: string } }>>([])
  let listReads = 0
  const list = () => {
    listReads++
    return models()
  }

  // Closed picker must not consult the model list.
  expect(open() && pickerHasWorkBuddy(undefined, list)).toBe(false)
  expect(listReads).toBe(0)

  // Opening consults the list and detects late-arriving WorkBuddy.
  setOpen(true)
  expect(open() && pickerHasWorkBuddy(undefined, list)).toBe(false)
  expect(listReads).toBe(1)

  setModels([{ provider: { id: "anthropic" } }, { provider: { id: "workbuddy" } }])
  expect(open() && pickerHasWorkBuddy(undefined, list)).toBe(true)
  expect(listReads).toBe(2)

  // Selected-provider shortcuts remain deterministic.
  expect(pickerHasWorkBuddy("anthropic", () => models())).toBe(false)
  expect(pickerHasWorkBuddy("workbuddy", () => undefined)).toBe(true)

  // Closing stops list tracking.
  setOpen(false)
  expect(open() && pickerHasWorkBuddy(undefined, list)).toBe(false)
  expect(listReads).toBe(2)
  setModels([{ provider: { id: "workbuddy" } }])
  expect(listReads).toBe(2)
})


test("picker revokes cached free claims exactly at the last-good server catalog TTL", async () => {
  const originalFetch = globalThis.fetch
  const server = { url: "http://localhost:34568", username: "", password: "" }
  const directory = "C:/rate-trust-boundary-fixture"
  const expiresAt = Date.now() + 500
  const serverVerifiedAt = expiresAt - 5 * 60_000
  globalThis.fetch = (async () => Response.json({
    providerID: "workbuddy", status: "cached", modelCount: 1,
    lastSuccessAt: serverVerifiedAt,
    rates: { hy4free: { credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionLabel: "Free now" } },
  })) as unknown as typeof fetch
  try {
    await refreshWorkBuddyCatalog(server, directory)
    expect(workBuddyPublishedRateFor(server, directory, "hy4free", serverVerifiedAt + 1)?.creditsFree).toBe(true)

    // Trust expires exactly at last-good server success time + TTL.
    const boundary = serverVerifiedAt + 5 * 60_000
    expect(workBuddyPublishedRateFor(server, directory, "hy4free", boundary - 1)?.creditsFree).toBe(true)
    const expired = workBuddyPublishedRateFor(server, directory, "hy4free", boundary)
    expect(expired?.creditsFree).toBe(false)
    expect(expired?.creditsLabel).toBe("")

    // Stale quota snapshots must not resurrect a free claim after trust expiry.
    expect(projectWorkBuddyRate(
      workBuddyPublishedRateFor(server, directory, "hy4free", boundary),
      { rate: 0, rateFree: true, promotionLabel: "Old free" },
    )).toBeUndefined()
  } finally {
    globalThis.fetch = originalFetch
    resetWorkBuddyCatalogRefreshForTest()
  }
})

test("promotion rate expires at scheduled boundary without periodic ticking", async () => {
  const originalFetch = globalThis.fetch
  const server = { url: "http://localhost:34567", username: "", password: "" }
  const directory = "C:/promotion-clock-browser-fixture"
  const expiresAt = Date.now() + 300
  const lastSuccessAt = Date.now()
  globalThis.fetch = (async () => Response.json({
    providerID: "workbuddy", status: "fresh", modelCount: 1, lastSuccessAt,
    rates: {
      "free-for-now": {
        credits: 0, creditsFree: true, creditsLabel: "x0.00",
        promotionExpiresAt: expiresAt,
        promotionBaseCredits: 0.29, promotionBaseFree: false, promotionBaseLabel: "x0.29",
      },
    },
  })) as unknown as typeof fetch
  try {
    await refreshWorkBuddyCatalog(server, directory)
    expect(workBuddyPublishedRateFor(server, directory, "free-for-now", expiresAt - 1)?.creditsFree).toBe(true)
    const expired = workBuddyPublishedRateFor(server, directory, "free-for-now", expiresAt)
    expect(expired?.creditsFree).toBe(false)
    expect(expired?.creditsLabel).toBe("x0.29")
    expect(projectWorkBuddyRate(expired, { rate: 0, rateFree: true, promotionLabel: "Old free" })?.rate).toBe(0.29)
  } finally {
    globalThis.fetch = originalFetch
    resetWorkBuddyCatalogRefreshForTest()
  }
})
