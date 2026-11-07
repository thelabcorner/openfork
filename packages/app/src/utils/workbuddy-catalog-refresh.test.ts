import { afterEach, expect, test } from "bun:test"
import type { ForkServer } from "./fork-client"
import {
  pickerHasWorkBuddy,
  refreshWorkBuddyCatalog,
  resetWorkBuddyCatalogRefreshForTest,
  shouldSyncWorkBuddyProviderCatalog,
} from "./workbuddy-catalog-refresh"

const server = { url: "http://127.0.0.1:9999", username: "opencode", password: "fixture-auth" } as ForkServer
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  resetWorkBuddyCatalogRefreshForTest()
})

test("only open pickers containing WorkBuddy demand a catalog refresh", () => {
  const rows = () => [{ provider: { id: "anthropic" } }, { provider: { id: "workbuddy" } }]
  expect(pickerHasWorkBuddy(undefined, rows)).toBe(true)
  expect(pickerHasWorkBuddy("workbuddy", () => undefined)).toBe(true)
  expect(pickerHasWorkBuddy("anthropic", rows)).toBe(false)
  expect(pickerHasWorkBuddy(undefined, () => [{ provider: { id: "openai" } }])).toBe(false)
  expect(shouldSyncWorkBuddyProviderCatalog("fresh")).toBe(true)
  expect(shouldSyncWorkBuddyProviderCatalog("cached")).toBe(true)
  expect(shouldSyncWorkBuddyProviderCatalog("failed")).toBe(false)
  expect(shouldSyncWorkBuddyProviderCatalog("retry-after")).toBe(false)
})

test("coalesces concurrent refreshes and short picker reopens without exposing authorization", async () => {
  let complete!: (response: Response) => void
  let requests = 0
  // Bun augments fetch with preconnect; the test stub never calls it.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests++
    expect(String(input)).toContain("/provider/workbuddy/catalog/refresh?directory=")
    expect(init?.method).toBe("POST")
    expect(new Headers(init?.headers).get("authorization")).toStartWith("Basic ")
    return new Promise<Response>((resolve) => { complete = resolve })
  }) as unknown as typeof fetch
  const first = refreshWorkBuddyCatalog(server, "C:\\fixture workspace")
  const simultaneous = refreshWorkBuddyCatalog(server, "C:\\fixture workspace")
  expect(first).toBe(simultaneous)
  // Dispatch intentionally yields once so pending ownership is registered
  // before a synchronous fetch failure can settle the operation.
  await Promise.resolve()
  expect(requests).toBe(1)
  complete(Response.json({ providerID: "workbuddy", status: "fresh", modelCount: 7, lastSuccessAt: 100 }))
  expect(await first).toEqual({ providerID: "workbuddy", status: "fresh", modelCount: 7, lastSuccessAt: 100 })
  expect(await simultaneous).toEqual(await first)
  const cached = await refreshWorkBuddyCatalog(server, "C:\\fixture workspace")
  expect(cached.status).toBe("cached")
  expect(cached.modelCount).toBe(7)
  expect(requests).toBe(1)
})

test("unavailable/failed provider response backs off; a different workspace remains independent", async () => {
  let requests = 0
  globalThis.fetch = (async () => {
    requests++
    if (requests === 1) return new Response("upstream unavailable", { status: 503 })
    return Response.json({ providerID: "workbuddy", status: "fresh", modelCount: 3 })
  }) as unknown as typeof fetch
  const failed = await refreshWorkBuddyCatalog(server, "C:\\fixture-a")
  expect(failed.status).toBe("failed")
  expect((await refreshWorkBuddyCatalog(server, "C:\\fixture-a")).status).toBe("retry-after")
  expect(requests).toBe(1)
  const independent = await refreshWorkBuddyCatalog(server, "C:\\fixture-b")
  expect(independent.status).toBe("fresh")
  expect(requests).toBe(2)
})

test("synchronous fetch rejection clears in-flight ownership before backoff", async () => {
  let attempts = 0
  globalThis.fetch = (() => {
    attempts++
    throw new Error("Synchronous fixture transport error")
  }) as unknown as typeof fetch
  const first = await refreshWorkBuddyCatalog(server, "C:\\sync-failure")
  expect(first.status).toBe("failed")
  const second = await refreshWorkBuddyCatalog(server, "C:\\sync-failure")
  expect(second.status).toBe("retry-after")
  expect(attempts).toBe(1)
})

test("invalid envelopes do not claim fresh models and missing workspace never sends a request", async () => {
  let requests = 0
  globalThis.fetch = (async () => {
    requests++
    return Response.json({ providerID: "anthropic", status: "fresh", modelCount: 100 })
  }) as unknown as typeof fetch
  expect((await refreshWorkBuddyCatalog(server, undefined)).status).toBe("unavailable")
  expect(requests).toBe(0)
  expect((await refreshWorkBuddyCatalog(server, "C:\\invalid")).status).toBe("failed")
  expect((await refreshWorkBuddyCatalog(server, "C:\\invalid")).status).toBe("retry-after")
  expect(requests).toBe(1)
})
