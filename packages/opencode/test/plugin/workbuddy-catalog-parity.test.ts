import { afterEach, expect, test } from "bun:test"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AccountVault, stableAccountIdentity } from "@/plugin/workbuddy-accounts"
import { WorkBuddyPlugin, discoverWorkBuddyCatalog, expireWorkBuddyDiscoveryForTest, setTestAccountStore, setTestBackend, workBuddyCatalogRateSnapshot, workBuddyCatalogDiagnostics, workBuddyCatalogHasSourceFailure } from "@/plugin/workbuddy"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  setTestBackend(undefined)
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

// Sanitized projection of the official desktop's 2026-11-06 resolved config.
// This deliberately contains no authentication, prompt, or private client data.
function resolvedFixture() {
  const now = Date.now()
  return {
    data: {
      models: [
        { id: "hy4free", name: "Hy4", credits: "x0.00", contextWindow: { defaultLength: 200000, supportedLengths: [200000, 1000000] }, maxInputTokens: 1000000, maxOutputTokens: 64000 },
        { id: "hy4std", name: "Hy4", credits: "x0.29", contextWindow: { defaultLength: 200000, supportedLengths: [200000, 1000000] }, maxInputTokens: 1000000, maxOutputTokens: 64000 },
        { id: "hy3", name: "Hy3", credits: "x0.00", maxInputTokens: 192000, maxOutputTokens: 64000 },
        { id: "deepseek-v4.1-flash-sg", name: "Deepseek-V4.1-Flash", credits: "x0.11", maxInputTokens: 128000, maxOutputTokens: 16000 },
        { id: "gpt-6-astra", name: "GPT-6-Astra", credits: "x6.67", maxInputTokens: 128000, maxOutputTokens: 16000 },
        { id: "gpt-6.1-sol", name: "GPT-6.1-Sol", credits: "x1.33", maxInputTokens: 128000, maxOutputTokens: 16000 },
        { id: "gpt-6-sol", name: "GPT-6-Sol", credits: "x1.33", maxInputTokens: 128000, maxOutputTokens: 16000 },
        { id: "gpt-6-luna", name: "GPT-6-Luna", credits: "x0.07", maxInputTokens: 128000, maxOutputTokens: 16000 },
      ],
      agents: [{ name: "cli", models: ["hy4free", "hy4std", "hy3", "deepseek-v4.1-flash-sg", "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"] }],
      modelPromotions: [
        { id: "hy4-free-trial-202611", modelIds: ["hy4free"], enabled: true, badge: { label: "Free now", display: "activeOnly" }, discount: { factor: 0 }, schedule: { timezone: "Asia/Shanghai", validFrom: new Date(now - 60000).toISOString(), validUntil: new Date(now + 60000).toISOString() } },
        { id: "hy3-free-trial-202608", modelIds: ["hy3"], enabled: true, badge: { label: "Free now", display: "activeOnly" }, discount: { factor: 0 }, schedule: { timezone: "Asia/Shanghai", validFrom: new Date(now - 60000).toISOString(), validUntil: new Date(now + 60000).toISOString() } },
        { id: "expired-test", modelIds: ["gpt-6-luna"], enabled: true, badge: { label: "Expired promotion", display: "activeOnly" }, schedule: { timezone: "Asia/Shanghai", validFrom: new Date(now - 120000).toISOString(), validUntil: new Date(now - 60000).toISOString() } },
        { id: "disabled-test", modelIds: ["gpt-6-sol"], enabled: false, badge: { label: "Disabled promotion" } },
        { id: "malformed-test", modelIds: ["gpt-6-astra"], enabled: true, badge: { label: "Bad schedule" }, schedule: { timezone: "Mars/Olympus", validFrom: "nonsense" } },
      ],
    },
  }
}

test("healthy source provenance stays fresh; HTTP failures trigger degraded state", () => {
  const healthy = {
    checkedAccounts: 1, lastCheckedAt: Date.now(),
    global: { "http-2xx": 1 },
    enterprise: { "not-applicable": 1 },
    cachedEnterpriseAccounts: 0,
  }
  expect(workBuddyCatalogHasSourceFailure(healthy)).toBe(false)
  expect(workBuddyCatalogHasSourceFailure({
    ...healthy, enterprise: { "http-2xx": 1 },
  })).toBe(false)
  for (const status of ["auth-401", "auth-403", "http-5xx", "timeout", "invalid-payload", "network-error"]) {
    expect(workBuddyCatalogHasSourceFailure({
      ...healthy, global: { [status]: 1 },
    })).toBe(true)
  }
})

test("resolved WorkBuddy config retains current model ids, promotional targets, default context and paid rates", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-catalog-parity-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const credential = new AccountVault(root).save({
    path: join(root, "seed.json"), accessToken: "FIXTURE_ONLY", refreshToken: "FIXTURE_REFRESH",
    domain: "www.workbuddy.ai", uid: "fixture-user", enterpriseId: "",
    expiresAt: Date.now() + 3_600_000, nickname: "fixture@example.invalid",
    enrollmentEpoch: "fixture-parity",
  })
  setTestAccountStore(root)
  let requests = 0
  const upstream = createServer((_request, response) => {
    requests++
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify(resolvedFixture()))
  })
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject)
    upstream.listen(0, "127.0.0.1", resolve)
  })
  cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("fixture server did not bind")
  setTestBackend(`http://127.0.0.1:${address.port}`)

  const plugin = await WorkBuddyPlugin({} as never)
  cleanups.push(() => plugin.dispose?.())
  const provider = plugin.provider!
  const info = { id: "workbuddy", name: "WorkBuddy", models: {}, options: {}, env: [] } as never
  const passive = await provider.models!(info, {})
  expect(Object.keys(passive)).toContain("hy4-preview")
  expect(Object.keys(passive)).not.toContain("hy4free")
  expect(requests).toBe(0)

  const live = await provider.discoverModels!(info, {})
  for (const id of ["hy4free", "hy4std", "hy3", "deepseek-v4.1-flash-sg", "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"]) {
    expect(live[id]?.api.id).toBe(id)
  }
  expect(live["hy4-preview"]).toBeUndefined()
  expect(live.hy4free?.limit.context).toBe(200000)
  expect(live["hy4free#ctx-1000000"]?.limit.context).toBe(1000000)
  expect(live.hy4std?.limit.context).toBe(200000)
  const rates = await discoverWorkBuddyCatalog(credential)
  expect(rates.get("hy4free")).toMatchObject({ credits: 0, creditsFree: true, promotionLabel: "Free now" })
  expect(rates.get("hy3")).toMatchObject({ credits: 0, creditsFree: true, promotionLabel: "Free now" })
  expect(rates.get("hy4std")).toMatchObject({ credits: 0.29, creditsFree: false })
  expect(rates.get("gpt-6-astra")?.credits).toBe(6.67)
  expect(rates.get("deepseek-v4.1-flash-sg")?.credits).toBe(0.11)
  expect(rates.get("gpt-6-luna")?.promotionLabel).toBeUndefined()
  expect(rates.get("gpt-6-sol")?.promotionLabel).toBeUndefined()
  expect(rates.get("gpt-6-astra")?.promotionLabel).toBeUndefined()
})

test("failed remote rediscovery preserves the last authoritative catalog and recovers when upstream returns", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-catalog-recovery-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const credential = new AccountVault(root).save({
    path: join(root, "seed.json"), accessToken: "RECOVERY_FIXTURE", refreshToken: "RECOVERY_REFRESH",
    domain: "www.workbuddy.ai", uid: "recovery-user", enterpriseId: "",
    expiresAt: Date.now() + 3_600_000, nickname: "recovery@example.invalid",
    enrollmentEpoch: "fixture-recovery",
  })
  setTestAccountStore(root)
  let mode: "healthy" | "offline" | "malformed" | "empty" | "updated" = "healthy"
  const upstream = createServer((_request, response) => {
    if (mode === "offline") {
      response.writeHead(503)
      response.end("offline")
      return
    }
    if (mode === "malformed") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end("{invalid-json")
      return
    }
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify(mode === "empty"
      ? { data: { models: [], agents: [{ name: "cli", models: [] }] } }
      : mode === "updated"
        ? { data: { models: [{ id: "model-after-recovery", name: "Fresh", credits: "x0.04", maxInputTokens: 64000, maxOutputTokens: 4000 }], agents: [{ name: "cli", models: ["model-after-recovery"] }] } }
        : resolvedFixture()))
  })
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject)
    upstream.listen(0, "127.0.0.1", resolve)
  })
  cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("fixture server did not bind")
  setTestBackend(`http://127.0.0.1:${address.port}`)

  const plugin = await WorkBuddyPlugin({} as never)
  cleanups.push(() => plugin.dispose?.())
  const provider = plugin.provider!
  const info = { id: "workbuddy", name: "WorkBuddy", models: {}, options: {}, env: [] } as never
  const initial = await provider.discoverModels!(info, {})
  expect(initial.hy4free?.id).toBe("hy4free")

  const accountID = stableAccountIdentity(credential)
  for (const failure of ["offline", "malformed", "empty"] as const) {
    mode = failure
    expireWorkBuddyDiscoveryForTest(accountID)
    await expect(provider.discoverModels!(info, {})).rejects.toThrow("WorkBuddy model discovery unavailable")
    // Passive projection is still the successful model, not the static fallback.
    const cached = await provider.models!(info, {})
    expect(cached.hy4free?.id).toBe("hy4free")
    expect(cached["hy4-preview"]).toBeUndefined()
  }
  mode = "updated"
  expireWorkBuddyDiscoveryForTest(accountID)
  const next = await provider.discoverModels!(info, {})
  expect(next["model-after-recovery"]?.id).toBe("model-after-recovery")
  expect(next.hy4free).toBeUndefined()
})

test("inflight discovery cannot publish a model set for an obsolete account roster", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-catalog-roster-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const vault = new AccountVault(root)
  const enroll = (uid: string) => vault.save({
    path: join(root, uid + ".json"), accessToken: "FIXTURE_" + uid, refreshToken: "REFRESH_" + uid,
    domain: "www.workbuddy.ai", uid, enterpriseId: "",
    expiresAt: Date.now() + 3_600_000, nickname: uid + "@example.invalid",
    enrollmentEpoch: "fixture-" + uid,
  })
  enroll("original")
  setTestAccountStore(root)
  let signalRequest!: () => void
  const requestArrived = new Promise<void>((resolve) => { signalRequest = resolve })
  let sendResponse!: () => void
  const upstream = createServer((_request, response) => {
    sendResponse = () => {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify(resolvedFixture()))
    }
    signalRequest()
  })
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject)
    upstream.listen(0, "127.0.0.1", resolve)
  })
  cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("fixture server did not bind")
  setTestBackend(`http://127.0.0.1:${address.port}`)
  const plugin = await WorkBuddyPlugin({} as never)
  cleanups.push(() => plugin.dispose?.())
  const info = { id: "workbuddy", name: "WorkBuddy", models: {}, options: {}, env: [] } as never
  const initialRevision = plugin.provider!.catalogRevision?.()
  const pending = plugin.provider!.discoverModels!(info, {})
  await requestArrived
  enroll("new-account")
  expect(plugin.provider!.catalogRevision?.()).not.toBe(initialRevision)
  sendResponse()
  await expect(pending).rejects.toThrow("WorkBuddy account roster changed during catalog discovery")
})

test("backend source diagnostics distinguish 401, 403, 5xx, and malformed config without free claims", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-source-health-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const credential = new AccountVault(root).save({
    path: join(root, "seed.json"), accessToken: "SOURCE_HEALTH_FIXTURE", refreshToken: "SOURCE_HEALTH_REFRESH",
    domain: "www.workbuddy.ai", uid: "source-health", enterpriseId: "",
    expiresAt: Date.now() + 3_600_000, nickname: "source-health@example.invalid",
    enrollmentEpoch: "source-health",
  })
  setTestAccountStore(root)
  let mode: 200 | 401 | 403 | 503 | "invalid" = 401
  const upstream = createServer((_request, response) => {
    if (mode === "invalid") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end("{invalid json fixture")
      return
    }
    response.writeHead(mode, { "content-type": "application/json" })
    response.end(mode === 200 ? JSON.stringify(resolvedFixture()) : JSON.stringify({ error: "fixture" }))
  })
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject)
    upstream.listen(0, "127.0.0.1", resolve)
  })
  cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("source-health fixture unavailable")
  setTestBackend(`http://127.0.0.1:${address.port}`)
  for (const [status, expected] of [
    [401, "auth-401"], [403, "auth-403"], [503, "http-5xx"], ["invalid", "invalid-payload"],
  ] as const) {
    mode = status
    const rates = await discoverWorkBuddyCatalog(credential)
    expect(rates.size).toBe(0)
    const evidence = workBuddyCatalogDiagnostics()
    expect(evidence.checkedAccounts).toBe(1)
    expect(evidence.global[expected]).toBe(1)
    expect(workBuddyCatalogHasSourceFailure(evidence)).toBe(true)
    expect(JSON.stringify(evidence)).not.toContain("SOURCE_HEALTH_FIXTURE")
  }
  mode = 200
  const recovered = await discoverWorkBuddyCatalog(credential)
  expect(recovered.get("hy4free")?.creditsFree).toBe(true)
  expect(workBuddyCatalogDiagnostics().global["http-2xx"]).toBe(1)
})

test("an explicitly empty CLI allowlist never expands to the whole product universe", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-allowlist-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  new AccountVault(root).save({
    path: join(root, "seed.json"), accessToken: "ALLOWLIST_FIXTURE", refreshToken: "ALLOWLIST_REFRESH",
    domain: "www.workbuddy.ai", uid: "allowlist-user", enterpriseId: "",
    expiresAt: Date.now() + 3_600_000, nickname: "allowlist@example.invalid", enrollmentEpoch: "allowlist",
  })
  setTestAccountStore(root)
  let allowlist: "empty" | "missing" = "empty"
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ data: {
      models: [{ id: "ineligible-model", name: "Not CLI permitted", credits: "x5.00" }],
      agents: allowlist === "empty" ? [{ name: "cli", models: [] }] : [],
    } }))
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("fixture listener unavailable")
  setTestBackend(`http://127.0.0.1:${address.port}`)
  const plugin = await WorkBuddyPlugin({} as never)
  cleanups.push(() => plugin.dispose?.())
  const info = { id: "workbuddy", name: "WorkBuddy", models: {}, options: {}, env: [] } as never
  await expect(plugin.provider!.discoverModels!(info, {})).rejects.toThrow("WorkBuddy model discovery unavailable")
  expect((await plugin.provider!.models!(info, {}))["ineligible-model"]).toBeUndefined()
  allowlist = "missing"
  expireWorkBuddyDiscoveryForTest(stableAccountIdentity(new AccountVault(root).list()[0]!))
  await expect(plugin.provider!.discoverModels!(info, {})).rejects.toThrow("WorkBuddy model discovery unavailable")
})

test("active zero-factor discount is free even with a paid base rate, and live defaults supersede static maximums", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-discount-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const credential = new AccountVault(root).save({
    path: join(root, "seed.json"), accessToken: "DISCOUNT_FIXTURE", refreshToken: "DISCOUNT_REFRESH",
    domain: "www.workbuddy.ai", uid: "discount-user", enterpriseId: "",
    expiresAt: Date.now() + 3_600_000, nickname: "discount@example.invalid", enrollmentEpoch: "discount",
  })
  setTestAccountStore(root)
  const now = Date.now()
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ data: {
      models: [{
        id: "hy4-preview", name: "Changed default", credits: "x1.23",
        contextWindow: { defaultLength: 200000, supportedLengths: [200000] },
        maxInputTokens: 1000000, maxOutputTokens: 4096,
        supportsReasoning: false, supportsImages: false,
      }, {
        id: "badge-less-free", name: "No badge discount", credits: "x2.50",
        maxInputTokens: 128000, maxOutputTokens: 4096,
      }],
      agents: [{ name: "cli", models: ["hy4-preview", "badge-less-free"] }],
      modelPromotions: [{
        id: "campaign-not-the-model-id", modelIds: ["hy4-preview"], enabled: true,
        badge: { label: "Free now" }, discount: { factor: 0 },
        schedule: { timezone: "Asia/Shanghai", validFrom: new Date(now - 60000).toISOString(), validUntil: new Date(now + 60000).toISOString() },
      }, {
        id: "discount-without-badge", modelIds: ["badge-less-free"], enabled: true,
        discount: { factor: 0 },
        schedule: { timezone: "Asia/Shanghai", validFrom: new Date(now - 60000).toISOString(), validUntil: new Date(now + 60000).toISOString() },
      }],
    } }))
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("fixture listener unavailable")
  setTestBackend(`http://127.0.0.1:${address.port}`)
  const plugin = await WorkBuddyPlugin({} as never)
  cleanups.push(() => plugin.dispose?.())
  const info = { id: "workbuddy", name: "WorkBuddy", models: {}, options: {}, env: [] } as never
  const models = await plugin.provider!.discoverModels!(info, {})
  expect(models["hy4-preview"]?.limit.context).toBe(200000)
  expect(models["hy4-preview#ctx-1048576"]).toBeUndefined()
  const rates = await discoverWorkBuddyCatalog(credential)
  expect(rates.get("hy4-preview")).toMatchObject({ credits: 0, creditsFree: true, creditsLabel: "x0.00", promotionLabel: "Free now" })
  expect(rates.get("badge-less-free")).toMatchObject({ credits: 0, creditsFree: true, creditsLabel: "x0.00" })
  expect(rates.get("badge-less-free")?.promotionLabel).toBeUndefined()
  const active = workBuddyCatalogRateSnapshot(now)["hy4-preview"]
  expect(active).toMatchObject({
    credits: 0,
    creditsFree: true,
    promotionExpiresAt: now + 60_000,
    promotionBaseCredits: 1.23,
    promotionBaseFree: false,
    promotionBaseLabel: "x1.23",
  })
  const expired = workBuddyCatalogRateSnapshot(now + 61_000)["hy4-preview"]
  expect(expired).toEqual({ credits: 1.23, creditsFree: false, creditsLabel: "x1.23" })
})

test("automatic model coverage unions all eligible accounts and never asserts one account's conflicting rate as universal", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-auto-union-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const vault = new AccountVault(root)
  const enroll = (uid: string, accessToken: string) => vault.save({
    path: join(root, uid + ".json"), accessToken, refreshToken: "REFRESH_" + uid,
    domain: "www.workbuddy.ai", uid, enterpriseId: "",
    expiresAt: Date.now() + 3_600_000, nickname: uid + "@example.invalid", enrollmentEpoch: uid,
  })
  const a = enroll("account-a", "TOKEN_A")
  const b = enroll("account-b", "TOKEN_B")
  setTestAccountStore(root)
  const upstream = createServer((request, response) => {
    const second = request.headers.authorization?.endsWith("TOKEN_B")
    const models = [
      { id: "shared-model", name: "Shared", credits: second ? "x0.00" : "x0.29", maxInputTokens: 128000, maxOutputTokens: 4096 },
      ...(second ? [{ id: "only-account-b", name: "Account B", credits: "x0.11", maxInputTokens: 128000, maxOutputTokens: 4096 }] : []),
    ]
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ data: { models, agents: [{ name: "cli", models: models.map((model) => model.id) }] } }))
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("fixture listener unavailable")
  setTestBackend(`http://127.0.0.1:${address.port}`)
  const plugin = await WorkBuddyPlugin({} as never)
  cleanups.push(() => plugin.dispose?.())
  const info = { id: "workbuddy", name: "WorkBuddy", models: {}, options: {}, env: [] } as never
  const models = await plugin.provider!.discoverModels!(info, {})
  expect(models["only-account-b"]?.id).toBe("only-account-b")
  expect(models["shared-model"]?.id).toBe("shared-model")
  const rates = workBuddyCatalogRateSnapshot()
  expect(rates[`shared-model@${stableAccountIdentity(a)}`]?.credits).toBe(0.29)
  expect(rates[`shared-model@${stableAccountIdentity(b)}`]?.credits).toBe(0)
  expect(rates["shared-model"]).toMatchObject({ credits: 0, creditsFree: false, creditsLabel: "" })
  expect(rates["only-account-b"]).toMatchObject({ credits: 0.11, creditsFree: false })

  // The OpenAI-compatible loopback catalog is a separate execution surface.
  // Bare IDs must match the same full union the model picker sees, while
  // account-qualified reads cannot leak a different account's entitlements.
  const base = models["shared-model"]!.api.url
  const aggregate = await fetch(`${base}/models`)
  expect(aggregate.status).toBe(200)
  const response = await aggregate.json() as { data: Array<{ id: string }> }
  const ids = new Set(response.data.map((entry) => entry.id))
  expect(ids.has("only-account-b")).toBe(true)
  expect(ids.has("shared-model")).toBe(true)
  expect(ids.has(`shared-model@${stableAccountIdentity(a)}`)).toBe(true)
  expect(ids.has(`only-account-b@${stableAccountIdentity(b)}`)).toBe(true)
  const pinned = await fetch(`${base}/models?account=${encodeURIComponent(stableAccountIdentity(a))}`)
  expect(pinned.status).toBe(200)
  const onlyA = await pinned.json() as { data: Array<{ id: string }> }
  expect(onlyA.data.some((entry) => entry.id === "only-account-b")).toBe(false)
  expect(onlyA.data.some((entry) => entry.id === "shared-model")).toBe(true)
  const invalid = await fetch(`${base}/models?account=not-enrolled`)
  expect(invalid.status).toBe(404)
  expect((await invalid.json()).error.type).toBe("not_found")
})

test("enterprise models survive temporary enterprise endpoint failure without exposing non-chat models", async () => {
  const root = mkdtempSync(join(tmpdir(), "workbuddy-enterprise-layer-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const credential = new AccountVault(root).save({
    path: join(root, "seed.json"),
    accessToken: "ENTERPRISE_FIXTURE", refreshToken: "ENTERPRISE_REFRESH",
    domain: "www.workbuddy.ai", uid: "enterprise-test", enterpriseId: "team-fixture",
    expiresAt: Date.now() + 3_600_000,
    nickname: "enterprise@example.invalid", enrollmentEpoch: "enterprise-layer",
  })
  setTestAccountStore(root)
  let enterpriseStatus = 200
  let globalStatus = 200
  const requested: string[] = []
  const upstream = createServer((request, response) => {
    const path = request.url ?? ""
    requested.push(path)
    response.setHeader("content-type", "application/json")
    if (path.includes("/console/enterprises/team-fixture/config/models")) {
      if (enterpriseStatus !== 200) {
        response.writeHead(enterpriseStatus)
        response.end(JSON.stringify({ error: "fixture offline" }))
        return
      }
      response.end(JSON.stringify({ data: [
        { id: "shared-model", name: "Enterprise shared override", credits: "x0.44" },
        { id: "enterprise-chat", name: "Enterprise chat", credits: "x0.22", tags: ["chat"], maxInputTokens: 100000, maxOutputTokens: 8192 },
        { id: "enterprise-admin", name: "Enterprise admin", tags: ["admin"], credits: "x9.99" },
      ] }))
      return
    }
    if (globalStatus !== 200) {
      response.writeHead(globalStatus)
      response.end(JSON.stringify({ error: "global outage fixture" }))
      return
    }
    response.end(JSON.stringify({ data: {
      models: [
        { id: "shared-model", name: "Global shared", credits: "x0.11", maxInputTokens: 128000, maxOutputTokens: 8192 },
        { id: "global-model", name: "Global model", credits: "x0.07", maxInputTokens: 128000, maxOutputTokens: 8192 },
      ],
      agents: [{ name: "cli", models: ["shared-model", "global-model"] }],
    } }))
  })
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject)
    upstream.listen(0, "127.0.0.1", resolve)
  })
  cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("fixture endpoint unavailable")
  setTestBackend(`http://127.0.0.1:${address.port}`)
  const plugin = await WorkBuddyPlugin({} as never)
  cleanups.push(() => plugin.dispose?.())
  const info = { id: "workbuddy", name: "WorkBuddy", models: {}, options: {}, env: [] } as never
  const initial = await plugin.provider!.discoverModels!(info, {})
  expect(initial["global-model"]?.api.id).toBe("global-model")
  expect(initial["shared-model"]?.api.id).toBe("shared-model")
  expect(initial["enterprise-chat"]?.api.id).toBe("enterprise-chat")
  expect(initial["enterprise-admin"]).toBeUndefined()
  const rates = workBuddyCatalogRateSnapshot()
  expect(rates["shared-model"]?.credits).toBe(0.44)
  expect(rates["enterprise-chat"]?.credits).toBe(0.22)
  expect(requested.some((path) => path.includes("/console/enterprises/team-fixture/config/models"))).toBe(true)
  enterpriseStatus = 503
  expireWorkBuddyDiscoveryForTest(stableAccountIdentity(credential))
  const duringFailure = await plugin.provider!.discoverModels!(info, {})
  expect(duringFailure["enterprise-chat"]?.id).toBe("enterprise-chat")
  expect(duringFailure["shared-model"]?.name).toBe(initial["shared-model"]?.name)
  const diagnostics = workBuddyCatalogDiagnostics()
  expect(diagnostics.checkedAccounts).toBe(1)
  expect(diagnostics.global["http-2xx"]).toBe(1)
  expect(diagnostics.enterprise["http-5xx"]).toBe(1)
  expect(diagnostics.cachedEnterpriseAccounts).toBe(1)
  expect(workBuddyCatalogHasSourceFailure(diagnostics)).toBe(true)
  expect(diagnostics.lastCheckedAt).toBeGreaterThan(0)
  expect(JSON.stringify(diagnostics)).not.toContain("ENTERPRISE_FIXTURE")

  // If the global source fails while enterprise succeeds, never treat the
  // enterprise-only subset as an authoritative replacement of the last full
  // merged catalog. This used to silently delete global-only models.
  enterpriseStatus = 200
  globalStatus = 503
  expireWorkBuddyDiscoveryForTest(stableAccountIdentity(credential))
  await expect(plugin.provider!.discoverModels!(info, {}))
    .rejects.toThrow("WorkBuddy model discovery unavailable")
  const retained = await plugin.provider!.models!(info, {})
  expect(retained["global-model"]?.api.id).toBe("global-model")
  expect(retained["enterprise-chat"]?.api.id).toBe("enterprise-chat")
  expect(workBuddyCatalogDiagnostics().global["http-5xx"]).toBe(1)

  // A definitive enterprise 403 revokes that source. Never use cached
  // enterprise-only IDs after permission removal, even with a healthy global.
  globalStatus = 200
  enterpriseStatus = 403
  expireWorkBuddyDiscoveryForTest(stableAccountIdentity(credential))
  const revoked = await plugin.provider!.discoverModels!(info, {})
  expect(revoked["global-model"]?.api.id).toBe("global-model")
  expect(revoked["enterprise-chat"]).toBeUndefined()
  expect(workBuddyCatalogRateSnapshot()["enterprise-chat"]).toBeUndefined()
  expect(workBuddyCatalogDiagnostics().enterprise["auth-403"]).toBe(1)
  expect(workBuddyCatalogDiagnostics().cachedEnterpriseAccounts).toBe(0)
  // The 403 also evicts the source cache. A subsequent temporary 503
  // cannot quietly restore the revoked enterprise option.
  enterpriseStatus = 503
  expireWorkBuddyDiscoveryForTest(stableAccountIdentity(credential))
  const afterRevokeOutage = await plugin.provider!.discoverModels!(info, {})
  expect(afterRevokeOutage["enterprise-chat"]).toBeUndefined()
  expect(workBuddyCatalogDiagnostics().cachedEnterpriseAccounts).toBe(0)
})


