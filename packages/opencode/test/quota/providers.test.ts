import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import type { Auth } from "../../src/auth"
import type { ForkCredentials } from "../../src/fork/credentials"
import { createOfficialUsageCache } from "../../src/fork/usage-cache"
import { deepseek } from "../../src/quota/providers/deepseek"
import { kimi } from "../../src/quota/providers/kimi"
import { opencodeGo } from "../../src/quota/providers/opencode-go"
import { openrouter } from "../../src/quota/providers/openrouter"
import { claude, claudeBackoffStale, claudeQuotaStatusSummary, parseClaudeCredentials } from "../../src/quota/providers/claude"
import { codex } from "../../src/quota/providers/codex"
import { nvidia } from "../../src/quota/providers/nvidia"
import { resetNvidiaUsage, trackNvidiaRequest } from "../../src/quota/providers/nvidia-usage"
import { resetZenPoolForTest, setTestZenVaultCredentials } from "../../src/plugin/zen"
import { stableZenIdentity } from "../../src/plugin/zen-accounts"

function authWith(entries: Record<string, Auth.Info>): Auth.Interface {
  return {
    get: (providerID) => Effect.succeed(entries[providerID]),
    all: () => Effect.succeed(entries),
    set: () => Effect.void,
    remove: () => Effect.void,
  }
}

function credentialsWith(active: ForkCredentials.Info | undefined): ForkCredentials.Interface {
  const unimplemented = () => Effect.die("not used in quota provider tests")
  return {
    list: unimplemented,
    listForAttribution: unimplemented,
    active: () => Effect.succeed(active),
    add: unimplemented,
    select: unimplemented,
    rename: unimplemented,
    remove: unimplemented,
    goPlans: unimplemented,
    setGoPlan: unimplemented,
    recordUsage: unimplemented,
    credentialsForMessages: unimplemented,
    usageByCredential: unimplemented,
  }
}

const jsonResponse = (request: HttpClientRequest.HttpClientRequest, body: unknown, status = 200) =>
  HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }))

function httpWith(handler: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<HttpClientResponse.HttpClientResponse>) {
  const calls: HttpClientRequest.HttpClientRequest[] = []
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      calls.push(request)
      return yield* handler(request)
    }),
  )
  return { client, calls }
}

const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect)

describe("QuotaProviders", () => {
  test("NVIDIA reports manually tracked requests against its 40 request/minute limit", async () => {
    const auth = authWith({ nvidia: { type: "api", key: "nvidia-key" } })
    resetNvidiaUsage()
    trackNvidiaRequest()
    trackNvidiaRequest()

    const adapter = nvidia(auth)
    expect(await run(adapter.configured())).toBe(true)
    const result = await run(adapter.fetch())

    expect(result.ok).toBe(true)
    expect(result.usage?.windows["1m"].usedPercent).toBe(5)
    expect(result.usage?.windows["1m"].remainingPercent).toBe(95)
    expect(result.usage?.windows["1m"].windowSeconds).toBe(60)

    resetNvidiaUsage()
  })

  test("missing credentials report not-configured without any network call", async () => {
    const auth = authWith({})
    const openrouterHttp = httpWith(() => Effect.die("must not be called"))
    const kimiHttp = httpWith(() => Effect.die("must not be called"))
    const deepseekHttp = httpWith(() => Effect.die("must not be called"))
    const go = opencodeGo(auth, credentialsWith(undefined), createOfficialUsageCache({ fetch: () => Promise.reject(new Error("must not be called")) }))

    expect(await run(openrouter(openrouterHttp.client, auth).configured())).toBe(false)
    expect(await run(kimi(kimiHttp.client, auth).configured())).toBe(false)
    expect(await run(deepseek(deepseekHttp.client, auth).configured())).toBe(false)
    expect(await run(go.configured())).toBe(false)

    const result = await run(openrouter(openrouterHttp.client, auth).fetch())
    expect(result.ok).toBe(false)
    expect(result.configured).toBe(false)
    expect(result.error).toBe("Not configured")
    expect(openrouterHttp.calls.length).toBe(0)
  })

  test("auth alias entries are accepted from api, oauth, and wellknown shapes", async () => {
    const auth = authWith({
      "kimi-for-coding": { type: "api", key: "kimi-key" },
      openrouter: { type: "oauth", refresh: "r", access: "or-access", expires: 1 },
      deepseek: { type: "wellknown", key: "ds", token: "ds-token" },
    })
    const noNetwork = () => Effect.die("must not be called")
    expect(await run(kimi(HttpClient.make(noNetwork), auth).configured())).toBe(true)
    expect(await run(openrouter(HttpClient.make(noNetwork), auth).configured())).toBe(true)
    expect(await run(deepseek(HttpClient.make(noNetwork), auth).configured())).toBe(true)
  })

  test("the kimi alias resolves the kimi-for-coding adapter", async () => {
    const auth = authWith({ kimi: { type: "api", key: "alias-key" } })
    const { client, calls } = httpWith((request) =>
      Effect.succeed(jsonResponse(request, {
        usage: { limit: 200, used: 50, resetTime: Math.floor(Date.now() / 1000) + 3600 },
      })),
    )
    const result = await run(kimi(client, auth).fetch())
    expect(calls.length).toBe(1)
    expect(result.ok).toBe(true)
    expect(result.usage?.windows.weekly.usedPercent).toBe(25)
    expect(result.usage?.windows.weekly.remainingPercent).toBe(75)
    expect(result.usage?.windows.weekly.resetAfterSeconds).toBeGreaterThan(3500)
  })

  test("kimi prefers used over remaining and derives from remaining alone", async () => {
    const both = await runKimi({ usage: { limit: 100, used: 40, remaining: 60 } })
    expect(both.usage?.windows.weekly.usedPercent).toBe(40)
    const remainingOnly = await runKimi({ usage: { limit: 100, remaining: 70 } })
    expect(remainingOnly.usage?.windows.weekly.usedPercent).toBe(30)
    const neither = await runKimi({ usage: { limit: 100 } })
    expect(neither.usage?.windows.weekly.usedPercent).toBe(null)

    async function runKimi(body: unknown) {
      const auth = authWith({ "kimi-for-coding": { type: "api", key: "k" } })
      const { client } = httpWith((request) => Effect.succeed(jsonResponse(request, body)))
      return run(kimi(client, auth).fetch())
    }
  })

  test("kimi rate-limit windows carry labels and reset metadata", async () => {
    const auth = authWith({ "kimi-for-coding": { type: "api", key: "k" } })
    const { client } = httpWith((request) =>
      Effect.succeed(jsonResponse(request, {
        limits: [
          { window: { duration: 5, timeUnit: 3 }, detail: { limit: 100, used: 10, remaining: 90, resetTime: Math.floor(Date.now() / 1000) + 600 } },
          { window: { duration: 2, timeUnit: 6 }, detail: { limit: 500, remaining: 100 } },
        ],
      })),
    )
    const result = await run(kimi(client, auth).fetch())
    const windows = result.usage?.windows ?? {}
    expect(windows["Rate Limit (5h)"].usedPercent).toBe(10)
    expect(windows["Rate Limit (5h)"].windowSeconds).toBe(5 * 3600)
    expect(windows["Rate Limit (5h)"].resetAfterSeconds).toBeGreaterThan(500)
    expect(windows["2d"].usedPercent).toBe(80)
    expect(windows["2d"].resetAt).toBe(null)
  })

  test("openrouter renders a monetary credit label with null percents", async () => {
    const auth = authWith({ openrouter: { type: "api", key: "or" } })
    const { client, calls } = httpWith((request) =>
      Effect.succeed(jsonResponse(request, { data: { total_credits: "19.99", total_usage: "1.06" } })),
    )
    const result = await run(openrouter(client, auth).fetch())
    expect(calls.length).toBe(1)
    expect(calls[0].headers.authorization).toBe("Bearer or")
    expect(result.ok).toBe(true)
    const credits = result.usage?.windows.credits
    expect(credits?.usedPercent).toBe(null)
    expect(credits?.remainingPercent).toBe(null)
    expect(credits?.valueLabel).toBe("$18.93 left · $1.06 spent")
  })

  test("openrouter surfaces missing quota data and API errors inside the envelope", async () => {
    const auth = authWith({ openrouter: { type: "api", key: "or" } })
    const empty = await runWith({ data: {} })
    expect(empty.ok).toBe(false)
    expect(empty.error).toBe("No quota data in response")
    const apiError = await runWith(null, 401)
    expect(apiError.ok).toBe(false)
    expect(apiError.error).toBe("API error: 401")

    async function runWith(body: unknown, status = 200) {
      const { client } = httpWith((request) => Effect.succeed(jsonResponse(request, body, status)))
      return run(openrouter(client, auth).fetch())
    }
  })

  test("deepseek reports USD balance first and falls back to CNY", async () => {
    const auth = authWith({ deepseek: { type: "api", key: "ds" } })
    const usd = await runBalance([{ currency: "CNY", total_balance: "88.00" }, { currency: "USD", total_balance: "5.50" }])
    expect(usd.usage?.windows.credits_balance.valueLabel).toBe("$5.50")
    const cny = await runBalance([{ currency: "CNY", total_balance: "88.00" }])
    expect(cny.usage?.windows.credits_balance.valueLabel).toBe("¥88.00")

    async function runBalance(balanceInfos: unknown[]) {
      const { client } = httpWith((request) => Effect.succeed(jsonResponse(request, { balance_infos: balanceInfos })))
      return run(deepseek(client, auth).fetch())
    }
  })

  test("opencode-go maps the official snapshot windows through the fork usage gate", async () => {
    const auth = authWith({})
    let gateFetches = 0
    const usageCache = createOfficialUsageCache({
      fetch: () => {
        gateFetches += 1
        return Promise.resolve(
          new Response(
            JSON.stringify({
              usage: {
                rolling: { percent: 42, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
                weekly: { percent: 10, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        )
      },
    })
    const adapter = opencodeGo(auth, credentialsWith({ id: "cred-1", label: "main", key: "go-key", active: true, timeCreated: 1 }), usageCache)

    expect(await run(adapter.configured())).toBe(true)
    const first = await run(adapter.fetch())
    expect(first.ok).toBe(true)
    expect(first.account).toEqual({ id: stableZenIdentity("go-key"), source: "active-vault", label: "main" })
    expect(first.usage?.windows["5h"].usedPercent).toBe(42)
    expect(first.usage?.windows["5h"].remainingPercent).toBe(58)
    expect(first.usage?.windows.weekly.usedPercent).toBe(10)
    expect("monthly" in (first.usage?.windows ?? {})).toBe(false)
    // Partial windows are valid and the gate absorbs repeat fetches.
    const second = await run(adapter.fetch())
    expect(second.ok).toBe(true)
    expect(gateFetches).toBe(1)
  })

  test("opencode-go usage follows a direct provider key ahead of the shared pool default", async () => {
    setTestZenVaultCredentials([{ apiKey: "pool-usage-key", label: "pool", isDefault: true }])
    try {
      const auth = authWith({
        "opencode-go": { type: "api", key: "direct-go-usage-key", metadata: { orgID: "wrk_selected" } },
      })
      let authorization: string | null = null
      let workspace: string | null = null
      const usageCache = createOfficialUsageCache({
        fetch: (_input, init) => {
          authorization = new Headers(init?.headers).get("authorization")
          workspace = new Headers(init?.headers).get("x-opencode-org-id")
          return Promise.resolve(
            new Response(
              JSON.stringify({
                usage: { rolling: { percent: 1, resetsAt: new Date(Date.now() + 3_600_000).toISOString() } },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          )
        },
      })
      const adapter = opencodeGo(auth, credentialsWith(undefined), usageCache)

      const result = await run(adapter.fetch())
      expect(result.ok).toBe(true)
      expect(result.account).toEqual({
        id: stableZenIdentity("direct-go-usage-key"),
        source: "go-auth",
        label: "Direct Go key",
        scopeID: expect.stringMatching(/^scope-[a-f0-9]{12}$/),
      })
      expect(JSON.stringify(result)).not.toContain("direct-go-usage-key")
      expect(JSON.stringify(result)).not.toContain("wrk_selected")
      expect(authorization ?? "").toBe("Bearer direct-go-usage-key")
      expect(String(workspace)).toBe("wrk_selected")
    } finally {
      setTestZenVaultCredentials(undefined)
      resetZenPoolForTest()
    }
  })

  test("opencode-go without any credential reports not-configured", async () => {
    const auth = authWith({})
    const usageCache = createOfficialUsageCache({ fetch: () => Promise.reject(new Error("must not be called")) })
    const adapter = opencodeGo(auth, credentialsWith(undefined), usageCache)
    expect(await run(adapter.configured())).toBe(false)
    const result = await run(adapter.fetch())
    expect(result.configured).toBe(false)
    expect(result.ok).toBe(false)
    expect(result.account).toBeUndefined()
  })

  test("legacy unscoped OAuth tokens are never misrouted as OpenCode Go API keys", async () => {
    let fetches = 0
    const auth = authWith({
      opencode: { type: "oauth", access: "legacy-oauth", refresh: "refresh", expires: Date.now() + 100_000 },
      "opencode-go": { type: "oauth", access: "wrong-go-oauth", refresh: "refresh", expires: Date.now() + 100_000 },
    })
    const gate = createOfficialUsageCache({
      fetch: async () => {
        fetches++
        return new Response("{}", { status: 200 })
      },
    })
    const adapter = opencodeGo(auth, credentialsWith(undefined), gate)
    expect(await run(adapter.configured())).toBe(false)
    const result = await run(adapter.fetch())
    expect(result.ok).toBe(false)
    expect(result.configured).toBe(false)
    expect(fetches).toBe(0)
  })

  test("an authorized selected Console Go account uses only the Console status route and selected organization", async () => {
    const requests: Array<{ url: string; auth: string | null; org: string | null; legacyOrg: string | null }> = []
    const gate = createOfficialUsageCache({
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers)
        requests.push({
          url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
          auth: headers.get("authorization"),
          org: headers.get("x-org-id"),
          legacyOrg: headers.get("x-opencode-org-id"),
        })
        return new Response(JSON.stringify({
          product: "go-teams",
          access: { meters: { fiveHour: {
            limitMicroCents: 400, usedMicroCents: 100, resetsAt: "2026-08-12T12:00:00.000Z",
          } } },
        }), { status: 200, headers: { "content-type": "application/json" } })
      },
    })
    const source = {
      configured: () => Effect.succeed(true),
      current: () => Effect.succeed({
        accountID: "console-1", orgID: "org_selected", accessToken: "selected-token",
        server: "https://opencode.ai/console",
      }),
    }
    const adapter = opencodeGo(authWith({}), credentialsWith(undefined), gate, source)
    expect(await run(adapter.configured())).toBe(true)
    const result = await run(adapter.fetch())
    expect(result.ok).toBe(true)
    expect(result.account).toEqual({
      id: expect.stringMatching(/^console-[a-f0-9]{12}$/),
      source: "console",
      label: "Selected Console organization",
      scopeID: expect.stringMatching(/^scope-[a-f0-9]{12}$/),
    })
    expect(JSON.stringify(result)).not.toContain("console-1")
    expect(JSON.stringify(result)).not.toContain("org_selected")
    expect(JSON.stringify(result)).not.toContain("selected-token")
    expect(result.usage?.windows["5h"].usedPercent).toBe(25)
    expect(requests).toEqual([{
      url: "https://opencode.ai/console/api/go/status",
      auth: "Bearer selected-token",
      org: "org_selected",
      legacyOrg: null,
    }])
    await run(adapter.fetch())
    expect(requests).toHaveLength(1)
  })

  test("unverified, switched, or custom Console selections cannot leak bearer tokens to Go quota routes", async () => {
    let fetches = 0
    const gate = createOfficialUsageCache({
      fetch: async () => {
        fetches++
        return new Response("{}", { status: 200 })
      },
    })
    const source = {
      configured: () => Effect.succeed(true),
      current: () => Effect.succeed(undefined),
    }
    const noOrg = opencodeGo(authWith({}), credentialsWith(undefined), gate, source)
    expect((await run(noOrg.fetch())).ok).toBe(false)
    const custom = opencodeGo(authWith({}), credentialsWith(undefined), gate, {
      configured: () => Effect.succeed(true),
      current: () => Effect.succeed({
        accountID: "console-1", orgID: "org_selected", accessToken: "secret",
        server: "https://third-party.example/console",
      }),
    })
    expect((await run(custom.fetch())).ok).toBe(false)
    expect(fetches).toBe(0)
  })

  test("explicit OpenCode Go API credentials retain precedence over a selected Console account", async () => {
    let consoleCalls = 0
    const urls: string[] = []
    const gate = createOfficialUsageCache({
      fetch: async (url) => {
        urls.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url)
        return new Response(JSON.stringify({
          usage: { rolling: { percent: 3, resetsAt: "2026-08-12T12:00:00.000Z" } },
        }), { status: 200, headers: { "content-type": "application/json" } })
      },
    })
    const adapter = opencodeGo(authWith({
      "opencode-go": { type: "api", key: "explicit-go" },
    }), credentialsWith(undefined), gate, {
      configured: () => Effect.succeed(true),
      current: () => {
        consoleCalls++
        return Effect.succeed(undefined)
      },
    })
    expect((await run(adapter.fetch())).usage?.windows["5h"].usedPercent).toBe(3)
    expect(consoleCalls).toBe(0)
    expect(urls).toEqual(["https://opencode.ai/inference/go/v1/usage"])
  })

  test("shared-pool quota reports its chosen account identity and label instead of credential secrets", async () => {
    setTestZenVaultCredentials([
      { apiKey: "private-default-key", label: "Home plan", isDefault: true },
      { apiKey: "private-other-key", label: "Other plan" },
    ])
    try {
      const calls: Array<string | null> = []
      const cache = createOfficialUsageCache({
        fetch: async (_url, init) => {
          calls.push(new Headers(init?.headers).get("authorization"))
          return new Response(JSON.stringify({
            usage: { rolling: { percent: 7, resetsAt: "2026-12-31T15:00:00Z" } },
          }), { status: 200 })
        },
      })
      const result = await run(opencodeGo(authWith({}), credentialsWith(undefined), cache).fetch())
      expect(result.account).toEqual({
        id: stableZenIdentity("private-default-key"),
        source: "shared-pool",
        label: "Home plan",
      })
      expect(calls).toEqual(["Bearer private-default-key"])
      expect(JSON.stringify(result)).not.toContain("private-default-key")
      expect(JSON.stringify(result)).not.toContain("private-other-key")
    } finally {
      setTestZenVaultCredentials(undefined)
      resetZenPoolForTest()
    }
  })

  test("fallback OpenCode key usage retains opaque organization provenance on a failed read", async () => {
    const adapter = opencodeGo(
      authWith({ opencode: { type: "api", key: "secret-fallback-key", metadata: { orgID: "org-private" } } }),
      credentialsWith(undefined),
      createOfficialUsageCache({
        fetch: async () => new Response("unavailable", { status: 503 }),
      }),
    )
    const result = await run(adapter.fetch())
    expect(result.ok).toBe(false)
    expect(result.account).toEqual({
      id: stableZenIdentity("secret-fallback-key"),
      source: "opencode-auth",
      label: "OpenCode API key",
      scopeID: expect.stringMatching(/^scope-[a-f0-9]{12}$/),
    })
    expect(JSON.stringify(result)).not.toContain("secret-fallback-key")
    expect(JSON.stringify(result)).not.toContain("org-private")
  })
})

describe("ClaudeProvider", () => {
  test("maps the limits[] array into session/weekly/model-scoped windows", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    const auth = authWith({ claude: { type: "oauth", access: "cc", refresh: "r", expires: 9 } } as unknown as Record<string, Auth.Info>)
    const resetSoon = new Date(Date.now() + 3_600_000).toISOString()
    const { client, calls } = httpWith((request) =>
      Effect.succeed(jsonResponse(request, {
        limits: [
          { kind: "session", percent: 42, reset_at: resetSoon },
          { kind: "weekly_all", percent: 18, reset_at: resetSoon },
          { kind: "weekly_scoped", model: "claude-opus-4-1", percent: 5, reset_at: resetSoon },
        ],
        extra_usage: { enabled: true, monthly_limit: 10, monthly_used: 2 },
      })),
    )
    const adapter = claude(client, auth)
    expect(await run(adapter.configured())).toBe(true)
    const result = await run(adapter.fetch())
    expect(calls.length).toBe(1)
    expect(calls[0].headers.authorization).toBe("Bearer cc")
    expect(String(calls[0].headers["anthropic-beta"])).toContain("oauth")
    expect(result.ok).toBe(true)
    expect(result.usage?.windows["5h"].usedPercent).toBe(42)
    expect(result.usage?.windows.weekly.usedPercent).toBe(18)
    expect(Object.keys(result.usage?.windows ?? {}).some((key) => key.startsWith("weekly:") && key.includes("opus"))).toBe(true)
    expect(result.usage?.windows.extra_usage).toBeDefined()
  })

  test("legacy five_hour/seven_day fields fill in when limits[] is absent", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    const auth = authWith({ anthropic: { type: "oauth", access: "cc" } } as unknown as Record<string, Auth.Info>)
    const { client } = httpWith((request) =>
      Effect.succeed(jsonResponse(request, {
        five_hour: { percent: 70, resets_at: new Date(Date.now() + 1_000).toISOString() },
        seven_day: { percent: 20 },
      })),
    )
    const result = await run(claude(client, auth).fetch())
    expect(result.ok).toBe(true)
    expect(result.usage?.windows["5h"].usedPercent).toBe(70)
    expect(result.usage?.windows.weekly.usedPercent).toBe(20)
    expect(result.usage?.windows.extra_usage).toBeUndefined()
  })

  test("auth errors and missing data fold into the envelope without throwing", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    const auth = authWith({ claude: { type: "oauth", access: "cc" } } as unknown as Record<string, Auth.Info>)
    const unauthorized = await runWith(null, 401)
    expect(unauthorized.ok).toBe(false)
    expect(unauthorized.error).toBe("API error: 401")
    const empty = await runWith({})
    expect(empty.ok).toBe(false)
    expect(empty.error).toBe("No quota data in response")

    async function runWith(body: unknown, status = 200) {
      const { client } = httpWith((request) => Effect.succeed(jsonResponse(request, body, status)))
      return run(claude(client, auth).fetch())
    }
  })

  test("a 429 after a successful read keeps the last-good measurement on the card", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    const auth = authWith({ claude: { type: "oauth", access: "cc" } } as unknown as Record<string, Auth.Info>)
    let call = 0
    const { client } = httpWith((request) =>
      Effect.succeed(call++ === 0
        ? jsonResponse(request, { limits: [{ kind: "session", percent: 42, reset_at: new Date(Date.now() + 3_600_000).toISOString() }] })
        : jsonResponse(request, null, 429)),
    )
    const adapter = claude(client, auth)

    const good = await run(adapter.fetch())
    expect(good.ok).toBe(true)
    const goodFetchedAt = good.fetchedAt
    expect(good.usage?.windows["5h"].usedPercent).toBe(42)

    // Push wall-clock past the 5-min freshness TTL so the next call performs a
    // real re-fetch and hits the 429 branch. Claude uses Date.now() directly,
    // so a temporary controlled clock is the only way to age its hand-rolled
    // cache (persistent caching is disabled under test env).
    const realNow = Date.now
    let clock = Date.now() + 6 * 60_000
    Date.now = () => clock
    try {
      const throttled = await run(adapter.fetch())
      expect(call).toBe(2)
      expect(throttled.ok).toBe(false)
      expect(throttled.error).toMatch(/^Rate limited \(429\)/)
      // The numbers survive, stamped with the ORIGINAL measurement time so the
      // "Cached <age>" notice reflects the reading, not the failed poll.
      expect(throttled.usage?.windows["5h"].usedPercent).toBe(42)
      expect(throttled.fetchedAt).toBe(goodFetchedAt)
      expect(throttled.nextRefreshAt).toBeGreaterThan(clock)
    } finally {
      Date.now = realNow
    }
  })

  test("a non-429 failure after a successful read keeps the limit and the error", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    const auth = authWith({ claude: { type: "oauth", access: "cc" } } as unknown as Record<string, Auth.Info>)
    let call = 0
    const { client } = httpWith((request) =>
      Effect.succeed(call++ === 0
        ? jsonResponse(request, { limits: [{ kind: "session", percent: 42 }, { kind: "weekly_all", percent: 18 }] })
        : jsonResponse(request, null, 500)),
    )
    const adapter = claude(client, auth)
    const good = await run(adapter.fetch())
    const realNow = Date.now
    Date.now = () => good.fetchedAt + 6 * 60_000
    try {
      const failed = await run(adapter.fetch())
      expect(failed.ok).toBe(false)
      expect(failed.error).toBe("API error: 500")
      expect(failed.usage?.windows["5h"].usedPercent).toBe(42)
      expect(failed.usage?.windows.weekly.usedPercent).toBe(18)
      expect(failed.fetchedAt).toBe(good.fetchedAt)
    } finally {
      Date.now = realNow
    }
  })

  test("an empty successful response does not erase the last-known limit", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    const auth = authWith({ claude: { type: "oauth", access: "cc" } } as unknown as Record<string, Auth.Info>)
    let call = 0
    const { client } = httpWith((request) =>
      Effect.succeed(call++ === 0
        ? jsonResponse(request, { limits: [{ kind: "session", percent: 42 }] })
        : jsonResponse(request, {})),
    )
    const adapter = claude(client, auth)
    const good = await run(adapter.fetch())
    const realNow = Date.now
    Date.now = () => good.fetchedAt + 6 * 60_000
    try {
      const failed = await run(adapter.fetch())
      expect(failed.ok).toBe(false)
      expect(failed.error).toBe("No quota data in response")
      expect(failed.usage?.windows["5h"].usedPercent).toBe(42)
      expect(failed.fetchedAt).toBe(good.fetchedAt)
    } finally {
      Date.now = realNow
    }
  })

  test("changing Claude credentials never lends the previous account's limit", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    let access = "account-a"
    const auth = authWith({ claude: { type: "oauth", get access() { return access } } } as unknown as Record<string, Auth.Info>)
    let call = 0
    const { client } = httpWith((request) =>
      Effect.succeed(call++ === 0
        ? jsonResponse(request, { limits: [{ kind: "session", percent: 42 }] })
        : jsonResponse(request, null, 429)),
    )
    const adapter = claude(client, auth)
    const good = await run(adapter.fetch())
    access = "account-b"
    const realNow = Date.now
    Date.now = () => good.fetchedAt + 6 * 60_000
    try {
      const failed = await run(adapter.fetch())
      expect(failed.ok).toBe(false)
      expect(failed.error).toMatch(/^Rate limited \(429\)/)
      expect(failed.usage).toBeNull()
    } finally {
      Date.now = realNow
    }
  })

  test("caches usage checks for 5 minutes, including rate-limit responses", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    const auth = authWith({ claude: { type: "oauth", access: "cc" } } as unknown as Record<string, Auth.Info>)
    const { client, calls } = httpWith((request) => Effect.succeed(jsonResponse(request, null, 429)))
    const adapter = claude(client, auth)

    const first = await run(adapter.fetch())
    const second = await run(adapter.fetch())

    expect(first.error).toMatch(/^Rate limited \(429\) — Anthropic is throttling usage checks, retrying at /)
    expect(first.nextRefreshAt).toBeGreaterThan(Date.now())
    // The re-served envelope is a fresh spread with a recomputed deadline,
    // so compare payload equality with a tolerance on the clock-derived field.
    const { nextRefreshAt: _firstNext, ...firstRest } = first
    const { nextRefreshAt: _secondNext, ...secondRest } = second
    expect(secondRest).toEqual(firstRest)
    expect(Math.abs((second.nextRefreshAt ?? 0) - (first.nextRefreshAt ?? 0))).toBeLessThan(5000)
    expect(calls.length).toBe(1)
  })

  test("native sign-in marker is not treated as an OAuth usage credential", async () => {
    const prevToken = process.env.CLAUDE_CODE_OAUTH_TOKEN
    const prevUserProfile = process.env.USERPROFILE
    const prevHome = process.env.HOME
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    process.env.USERPROFILE = "Z:\\nonexistent-opencode-test-home"
    process.env.HOME = "/nonexistent-opencode-test-home"
    try {
      const auth = authWith({ claude: { type: "api", key: "claude" } } as unknown as Record<string, Auth.Info>)
      const { client, calls } = httpWith(() => Effect.die("must not be called"))
      expect(await run(claude(client, auth).configured())).toBe(false)
      const result = await run(claude(client, auth).fetch())
      expect(result.configured).toBe(false)
      expect(calls.length).toBe(0)
    } finally {
      if (prevToken !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = prevToken
      else delete process.env.CLAUDE_CODE_OAUTH_TOKEN
      if (prevUserProfile !== undefined) process.env.USERPROFILE = prevUserProfile
      else delete process.env.USERPROFILE
      if (prevHome !== undefined) process.env.HOME = prevHome
      else delete process.env.HOME
    }
  })

  test("CLI OAuth token is used instead of a stored sign-in marker", async () => {
    const prevToken = process.env.CLAUDE_CODE_OAUTH_TOKEN
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "cli-oauth-token"
    try {
      const auth = authWith({ claude: { type: "api", key: "claude" } } as unknown as Record<string, Auth.Info>)
      const { client, calls } = httpWith((request) => Effect.succeed(jsonResponse(request, { limits: [] })))
      await run(claude(client, auth).fetch())
      expect(calls.length).toBe(1)
      expect(calls[0].headers.authorization).toBe("Bearer cli-oauth-token")
    } finally {
      if (prevToken !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = prevToken
      else delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    }
  })

  test("unconfigured without alias or env token makes no network call", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    // Isolate from any real ~/.claude/.credentials.json on this machine.
    const prevUserProfile = process.env.USERPROFILE
    const prevHome = process.env.HOME
    process.env.USERPROFILE = "Z:\\nonexistent-opencode-test-home"
    process.env.HOME = "/nonexistent-opencode-test-home"
    try {
      const auth = authWith({})
      const { client, calls } = httpWith(() => Effect.die("must not be called"))
      expect(await run(claude(client, auth).configured())).toBe(false)
      const result = await run(claude(client, auth).fetch())
      expect(result.configured).toBe(false)
      expect(calls.length).toBe(0)
    } finally {
      if (prevUserProfile !== undefined) process.env.USERPROFILE = prevUserProfile
      else delete process.env.USERPROFILE
      if (prevHome !== undefined) process.env.HOME = prevHome
      else delete process.env.HOME
    }
  })

  test("stale persisted 429 backoffs are discarded instead of pinning the card", () => {
    const now = Date.now()
    expect(claudeBackoffStale(now - 30 * 60_000, now)).toBe(false)
    expect(claudeBackoffStale(now - 3_600_000, now)).toBe(true)
    expect(claudeBackoffStale(now - 2 * 3_600_000, now)).toBe(true)
  })

  test("claudeQuotaStatusSummary is redacted/bounded and advisory-only", () => {
    const ok = { ok: true, configured: true, usage: { windows: { "5h": {} } }, fetchedAt: Date.now() } as any
    const s = claudeQuotaStatusSummary(ok)
    expect(s).toContain("claude: ok")
    expect(s).toContain("configured")
    expect(s).not.toContain("token")
    expect(s.length).toBeLessThan(200)

    const err = { ok: false, configured: true, error: "Rate limited (429) — Anthropic is throttling usage checks, retrying at 6:00 PM" } as any
    expect(claudeQuotaStatusSummary(err)).toContain("error=Rate limited")
  })
})

describe("ClaudeCredentials", () => {
  test("parses the claudeAiOauth envelope, bare accessToken, and tokens shapes", () => {
    expect(parseClaudeCredentials(JSON.stringify({ claudeAiOauth: { accessToken: "tok-1", refreshToken: "r", expiresAt: 1 } }))).toBe("tok-1")
    expect(parseClaudeCredentials(JSON.stringify({ accessToken: "tok-2" }))).toBe("tok-2")
    expect(parseClaudeCredentials(JSON.stringify({ tokens: { access_token: "tok-3" } }))).toBe("tok-3")
    expect(parseClaudeCredentials("{}")).toBeUndefined()
    expect(parseClaudeCredentials("not json at all")).toBeUndefined()
  })
})

describe("CodexProvider", () => {
  test("maps primary/secondary rate windows plus credits and spend control", async () => {
    const auth = authWith({ openai: { type: "oauth", access: "gpt", accountId: "acct-1" } } as unknown as Record<string, Auth.Info>)
    const reset = new Date(Date.now() + 7_200_000).toISOString()
    const { client, calls } = httpWith((request) =>
      Effect.succeed(jsonResponse(request, {
        rate_limit: {
          primary_window: { limit_window_seconds: 18_000, used_percent: 61, reset_at: reset },
          secondary_window: { limit_window_seconds: 604_800, used_percent: 12 },
        },
        credits: { balance: 4.5, unlimited: false },
        spend_control: { individual_limit: { enabled: true, spent: 3.25, limit: 40 } },
      })),
    )
    const result = await run(codex(client, auth).fetch())
    expect(calls.length).toBe(1)
    expect(calls[0].headers.authorization).toBe("Bearer gpt")
    expect(String(calls[0].headers["chatgpt-account-id"])).toBe("acct-1")
    expect(result.ok).toBe(true)
    expect(result.usage?.windows["5h"].usedPercent).toBe(61)
    expect(result.usage?.windows.weekly.windowSeconds).toBe(604_800)
    expect(result.usage?.windows.credits.valueLabel).toContain("$4.50")
    expect(result.usage?.windows.credits_spend.usedPercent).toBeCloseTo(8.125)
  })

  test("a 429 after a successful read retains usage and the server cooldown", async () => {
    const auth = authWith({ openai: { type: "oauth", access: "gpt" } } as unknown as Record<string, Auth.Info>)
    let call = 0
    const { client, calls } = httpWith((request) =>
      Effect.succeed(call++ === 0
        ? jsonResponse(request, { rate_limit: { primary_window: { limit_window_seconds: 18_000, used_percent: 61 } } })
        : jsonResponse(request, null, 429)),
    )
    const adapter = codex(client, auth)
    const good = await run(adapter.fetch())
    const realNow = Date.now
    const clock = good.fetchedAt + 6 * 60_000
    Date.now = () => clock
    try {
      const throttled = await run(adapter.fetch())
      expect(calls).toHaveLength(2)
      expect(throttled.ok).toBe(false)
      expect(throttled.error).toMatch(/^Rate limited \(429\)/)
      expect(throttled.usage?.windows["5h"].usedPercent).toBe(61)
      expect(throttled.fetchedAt).toBe(good.fetchedAt)
      expect(throttled.nextRefreshAt).toBeGreaterThan(clock)
    } finally {
      Date.now = realNow
    }
  })

  test("401 folds into a re-auth message and unlimited credits skip balance label", async () => {
    const auth = authWith({ codex: { type: "oauth", access: "gpt" } } as unknown as Record<string, Auth.Info>)
    const expired = await runWith(null, 401)
    expect(expired.error).toContain("re-authenticate with OpenAI")
    const unlimited = await runWith({ rate_limit: {}, credits: { unlimited: true } })
    expect(unlimited.ok).toBe(true)
    expect(unlimited.usage?.windows.credits.valueLabel).toBe("Unlimited")

    async function runWith(body: unknown, status = 200) {
      const { client } = httpWith((request) => Effect.succeed(jsonResponse(request, body, status)))
      return run(codex(client, auth).fetch())
    }
  })

  test("missing credentials report not-configured without network", async () => {
    const auth = authWith({})
    const { client, calls } = httpWith(() => Effect.die("must not be called"))
    expect(await run(codex(client, auth).configured())).toBe(false)
    const result = await run(codex(client, auth).fetch())
    expect(result.configured).toBe(false)
    expect(calls.length).toBe(0)
  })
})
