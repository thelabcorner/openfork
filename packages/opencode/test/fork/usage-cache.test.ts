import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { createLocalUsageCache, createOfficialUsageCache, bumpUsageCache, usageCacheGeneration } from "../../src/fork/usage-cache"

const OK_PAYLOAD = {
  usage: {
    rolling: { percent: 25, resetsAt: "2026-08-12T12:00:00.000Z", status: "ok" },
    weekly: { percent: 50, resetsAt: "2026-08-16T12:00:00.000Z" },
    monthly: { percent: 75, resetsAt: "2026-08-31T12:00:00.000Z" },
  },
}

function fakeResponse(payload: unknown, ok = true) {
  return new Response(JSON.stringify(payload), {
    status: ok ? 200 : 503,
    headers: { "content-type": "application/json" },
  })
}

describe("OfficialUsageCache (L1 remote gate)", () => {
  test("uses the canonical Console usage URL and rejects successful empty or invalid meter payloads", async () => {
    let now = 1_000_000
    const requests: string[] = []
    let payload: unknown = OK_PAYLOAD
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: async (input) => {
        requests.push(String(input))
        return fakeResponse(payload)
      },
    })
    const get = () => Effect.runPromise(cache.get("cred", "synthetic-go-key"))
    const first = await get()
    expect(first.status).toBe("ok")
    for (const invalid of [
      { usage: {} },
      { usage: { rolling: { percent: -1, resetsAt: "2026-08-12T12:00:00Z" } } },
      { usage: { rolling: { percent: 101, resetsAt: "2026-08-12T12:00:00Z" } } },
      { usage: { rolling: { percent: 20, resetsAt: "not-a-date" } } },
      { usage: { rolling: { percent: 20, resetsAt: "2026-08-12T12:00:00Z", status: "unknown-future-state" } } },
    ]) {
      payload = invalid
      now += 5 * 60 * 1000 + 1
      const stale = await get()
      expect(stale.status).toBe("stale")
      expect(stale.fetchedAt).toBe(first.fetchedAt)
      expect(stale.snapshot).toEqual(first.snapshot)
    }
    expect(requests.every((url) => url === "https://opencode.ai/inference/go/v1/usage")).toBe(true)
    const cold = createOfficialUsageCache({ fetch: async () => fakeResponse({ usage: {} }) })
    expect((await Effect.runPromise(cold.get("cold", "synthetic-cold-key"))).status).toBe("error")
    // A real partial response is still useful, but malformed meters must not
    // be converted to an apparent 0% or 100% utilization.
    payload = { usage: { rolling: { percent: 0, resetsAt: "2026-08-12T12:00:00Z", status: "ok" }, weekly: { percent: 500, resetsAt: "2026-08-16T12:00:00Z" } } }
    now += 5 * 60 * 1000 + 1
    const recovered = await get()
    expect(recovered.status).toBe("ok")
    expect(recovered.snapshot?.["5h"]?.percent).toBe(0)
    expect(recovered.snapshot?.week).toBeUndefined()
  })

  test("serves <=1 remote fetch per credential per 5m window regardless of request count", async () => {
    let now = 1_000_000
    let calls = 0
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: async () => {
        calls++
        return fakeResponse(OK_PAYLOAD)
      },
    })

    const run = () => Effect.runPromise(cache.get("cred_1", "sk-1"))
    const first = await run()
    expect(calls).toBe(1)
    expect(first.status).toBe("ok")
    expect(first.snapshot?.["5h"]?.percent).toBe(25)

    // 10 more requests inside the same 5m window: no new remote fetch.
    // (Advance 25s/step — 10 x 30s would equal the TTL exactly and correctly
    // open a new window on the final step; the gate is >= TTL.)
    for (let i = 0; i < 10; i++) {
      now += 25_000
      await run()
    }
    expect(calls).toBe(1)
  })

  test("cached readers preserve the original remote snapshot timestamp", async () => {
    let now = 1_500_000
    let calls = 0
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: async () => {
        calls++
        return fakeResponse(OK_PAYLOAD)
      },
    })

    const first = await Effect.runPromise(cache.get("cred_1", "sk-1"))
    expect(first.fetchedAt).toBe(1_500_000)
    expect(first.ageMs).toBe(0)

    now += 90_000
    const cached = await Effect.runPromise(cache.get("cred_1", "sk-1"))
    expect(calls).toBe(1)
    expect(cached.fetchedAt).toBe(first.fetchedAt)
    expect(cached.ageMs).toBe(90_000)
  })

  test("aliases of the same physical key share one process-global gate bucket", async () => {
    let calls = 0
    const cache = createOfficialUsageCache({
      fetch: async () => {
        calls++
        return fakeResponse(OK_PAYLOAD)
      },
    })

    const first = await Effect.runPromise(cache.get("vault-uuid", "same-go-key"))
    const second = await Effect.runPromise(cache.get("zen-stable-account", "same-go-key"))
    const third = await Effect.runPromise(cache.get("auth:opencode-go", "same-go-key"))

    expect(first.status).toBe("ok")
    expect(second.snapshot).toEqual(first.snapshot)
    expect(third.snapshot).toEqual(first.snapshot)
    expect(calls).toBe(1)
  })

  test("Go usage gate is scoped by bearer and explicit workspace identity", async () => {
    let now = 1_900_000
    const headers: Array<{ authorization: string | null; org: string | null }> = []
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: async (_url, init) => {
        const h = new Headers(init?.headers)
        const org = h.get("x-opencode-org-id")
        headers.push({ authorization: h.get("authorization"), org })
        return fakeResponse({
          usage: { rolling: { percent: org === "wrk_a" ? 20 : 90, resetsAt: "2026-08-12T12:00:00.000Z" } },
        })
      },
    })
    const a = await Effect.runPromise(cache.get("vault-a", "same-key", "wrk_a"))
    const b = await Effect.runPromise(cache.get("vault-b", "same-key", "wrk_b"))
    const again = await Effect.runPromise(cache.get("auth-alias", "same-key", "wrk_a"))
    expect(a.snapshot?.["5h"]?.percent).toBe(20)
    expect(b.snapshot?.["5h"]?.percent).toBe(90)
    expect(again.snapshot).toEqual(a.snapshot)
    expect(headers).toEqual([
      { authorization: "Bearer same-key", org: "wrk_a" },
      { authorization: "Bearer same-key", org: "wrk_b" },
    ])
    const unscoped = await Effect.runPromise(cache.get("auth-legacy", "same-key"))
    expect(unscoped.snapshot?.["5h"]?.percent).toBe(90)
    expect(headers.at(-1)?.org).toBeNull()
    expect(headers).toHaveLength(3)
    now += 60_000
    await Effect.runPromise(cache.get("vault-b", "same-key", "wrk_b"))
    expect(headers).toHaveLength(3)
  })

  test("a failed workspace read never serves another workspace's last good snapshot", async () => {
    const cache = createOfficialUsageCache({
      fetch: async (_url, init) =>
        new Headers(init?.headers).get("x-opencode-org-id") === "wrk_good"
          ? fakeResponse(OK_PAYLOAD)
          : fakeResponse(undefined, false),
    })
    const good = await Effect.runPromise(cache.get("one", "shared-key", "wrk_good"))
    const denied = await Effect.runPromise(cache.get("two", "shared-key", "wrk_denied"))
    expect(good.status).toBe("ok")
    expect(denied.status).toBe("error")
    expect(denied.snapshot).toBeUndefined()
  })

  test("refuses an invalid explicit workspace without falling back to an unscoped request", async () => {
    let fetches = 0
    const cache = createOfficialUsageCache({
      fetch: async () => { fetches++; return fakeResponse(OK_PAYLOAD) },
    })
    const invalid = await Effect.runPromise(cache.get("vault", "key", "wrk_a\r\nx-opencode-org-id: wrk_other"))
    expect(invalid.status).toBe("error")
    expect(invalid.snapshot).toBeUndefined()
    expect(fetches).toBe(0)
  })

  test("concurrent callers share one in-flight fetch (single-flight)", async () => {
    let now = 2_000_000
    let calls = 0
    let resolveFetch: ((r: Response) => void) | undefined
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: () => {
        calls++
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      },
    })

    const pending = Promise.all([
      Effect.runPromise(cache.get("cred_1", "sk-1")),
      Effect.runPromise(cache.get("cred_1", "sk-1")),
      Effect.runPromise(cache.get("cred_1", "sk-1")),
    ])
    // Let the fibers reach the in-flight await, then resolve once.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).toBe(1)
    resolveFetch?.(fakeResponse(OK_PAYLOAD))
    const results = await pending
    expect(results.every((r) => r.status === "ok")).toBe(true)
  })

  test("after the 5m window expires, exactly one more fetch happens", async () => {
    let now = 3_000_000
    let calls = 0
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: async () => {
        calls++
        return fakeResponse(OK_PAYLOAD)
      },
    })

    await Effect.runPromise(cache.get("cred_1", "sk-1"))
    expect(calls).toBe(1)

    now += 5 * 60 * 1000 + 1 // past the window
    await Effect.runPromise(cache.get("cred_1", "sk-1"))
    expect(calls).toBe(2)

    // Still inside the new window: cached.
    await Effect.runPromise(cache.get("cred_1", "sk-1"))
    expect(calls).toBe(2)
  })

  test("remote failure serves the last good snapshot as stale, then retries next window", async () => {
    let now = 4_000_000
    let calls = 0
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: async () => {
        calls++
        return calls === 1 ? fakeResponse(OK_PAYLOAD) : fakeResponse(undefined, false)
      },
    })

    const first = await Effect.runPromise(cache.get("cred_1", "sk-1"))
    expect(first.status).toBe("ok")

    now += 5 * 60 * 1000 + 1
    const stale = await Effect.runPromise(cache.get("cred_1", "sk-1"))
    expect(calls).toBe(2)
    expect(stale.status).toBe("stale")
    // Last good snapshot still served with age metadata.
    expect(stale.snapshot?.["5h"]?.percent).toBe(25)
    expect(stale.ageMs).toBeGreaterThan(5 * 60 * 1000)

    // No snapshot at all + failure => error status, no crash.
    const empty = await Effect.runPromise(cache.get("cred_never", "sk-2"))
    expect(empty.status).toBe("error")
    expect(empty.snapshot).toBeUndefined()
  })

  test("HTTP 200 without a valid official window is not proof of a successful allowance read", async () => {
    let calls = 0
    const payloads = [
      { usage: {} },
      { usage: { rolling: { percent: 25, resetsAt: "not-a-date" } } },
      { usage: { rolling: { percent: "25", resetsAt: "2026-08-12T12:00:00.000Z" } } },
      { usage: { rolling: { percent: null, resetsAt: "2026-08-12T12:00:00.000Z" } } },
    ]
    const cache = createOfficialUsageCache({
      fetch: async () => fakeResponse(payloads[calls++]),
    })
    for (let i = 0; i < payloads.length; i++) {
      const result = await Effect.runPromise(cache.get("alias", `key-${i}`))
      expect(result.status).toBe("error")
      expect(result.snapshot).toBeUndefined()
    }
    expect(calls).toBe(payloads.length)
  })

  test("malformed successful provider response preserves the last good account snapshot as stale", async () => {
    let now = 10_000_000
    let calls = 0
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: async () => fakeResponse(calls++ === 0 ? OK_PAYLOAD : { usage: { rolling: {} } }),
    })
    const first = await Effect.runPromise(cache.get("account", "secret", "wrk_1"))
    expect(first.status).toBe("ok")
    now += 5 * 60 * 1000 + 1
    const stale = await Effect.runPromise(cache.get("account", "secret", "wrk_1"))
    expect(stale.status).toBe("stale")
    expect(stale.snapshot).toEqual(first.snapshot)
    expect(stale.fetchedAt).toBe(first.fetchedAt)
    expect(calls).toBe(2)
  })

  test("partially valid official windows survive invalid peers without inventing quota", async () => {
    const cache = createOfficialUsageCache({
      fetch: async () => fakeResponse({
        usage: {
          rolling: { percent: 5, resetsAt: "bad-date" },
          weekly: { percent: 20, resetsAt: "2026-08-16T12:00:00.000Z" },
          monthly: { percent: "30", resetsAt: "2026-08-31T12:00:00.000Z" },
        },
      }),
    })
    const result = await Effect.runPromise(cache.get("account", "secret"))
    expect(result.status).toBe("ok")
    expect(result.snapshot?.["5h"]).toBeUndefined()
    expect(result.snapshot?.week?.percent).toBe(20)
    expect(result.snapshot?.month).toBeUndefined()
  })

  test("out-of-contract official percentages are rejected without poisoning valid peers", async () => {
    const cache = createOfficialUsageCache({
      fetch: async () => fakeResponse({
        usage: {
          rolling: { percent: 146, resetsAt: "2026-08-12T12:00:00.000Z" },
          weekly: { percent: -15, resetsAt: "2026-08-16T12:00:00.000Z" },
          monthly: { percent: 33.5, resetsAt: "2026-08-31T12:00:00.000Z" },
        },
      }),
    })
    const result = await Effect.runPromise(cache.get("cred", "key"))
    expect(result.status).toBe("ok")
    expect(result.snapshot?.["5h"]).toBeUndefined()
    expect(result.snapshot?.week).toBeUndefined()
    expect(result.snapshot?.month?.percent).toBe(33.5)
  })

  test("Console Go status uses only the selected org and dedicated status endpoint", async () => {
    const calls: Array<{ url: string; bearer: string | null; org: string | null; legacyOrg: string | null; redirect?: RequestRedirect }> = []
    const cache = createOfficialUsageCache({
      fetch: async (url, init) => {
        const h = new Headers(init?.headers)
        calls.push({
          url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
          bearer: h.get("authorization"),
          org: h.get("x-org-id"),
          legacyOrg: h.get("x-opencode-org-id"),
          redirect: init?.redirect,
        })
        return fakeResponse({
          product: "go-plus",
          access: {
            meters: {
              fiveHour: { limitMicroCents: 2_000_000, usedMicroCents: 500_000, resetsAt: "2026-08-12T12:00:00.000Z" },
              week: { limitMicroCents: "8000000", usedMicroCents: "2000000", resetsAt: "2026-08-16T12:00:00.000Z" },
              month: { limitMicroCents: 4_000_000, usedMicroCents: 4_000_000, resetsAt: "2026-08-31T12:00:00.000Z" },
            },
          },
        })
      },
    })
    const read = () => Effect.runPromise(cache.getConsole("account-a", "console-access", "org_123"))
    const result = await read()
    expect(result.status).toBe("ok")
    expect(result.snapshot?.["5h"]?.percent).toBe(25)
    expect(result.snapshot?.week?.percent).toBe(25)
    expect(result.snapshot?.month?.percent).toBe(100)
    expect((await read()).snapshot).toEqual(result.snapshot)
    expect(calls).toEqual([{
      url: "https://opencode.ai/console/api/go/status",
      bearer: "Bearer console-access",
      org: "org_123",
      legacyOrg: null,
      redirect: "error",
    }])
  })

  test("Console Go and legacy API-key caches never share an authority bucket", async () => {
    const urls: string[] = []
    const cache = createOfficialUsageCache({
      fetch: async (url) => {
        const requestUrl = typeof url === "string" ? url : url instanceof URL ? url.href : url.url
        urls.push(requestUrl)
        return requestUrl.includes("/console/")
          ? fakeResponse({ product: "go", access: { meters: { fiveHour: {
              limitMicroCents: 100, usedMicroCents: 90, resetsAt: "2026-08-12T12:00:00.000Z",
            } } } })
          : fakeResponse(OK_PAYLOAD)
      },
    })
    const api = await Effect.runPromise(cache.get("alias", "identical-bearer", "org_a"))
    const console = await Effect.runPromise(cache.getConsole("alias", "identical-bearer", "org_a"))
    expect(api.snapshot?.["5h"]?.percent).toBe(25)
    expect(console.snapshot?.["5h"]?.percent).toBe(90)
    expect(urls).toEqual([
      "https://opencode.ai/inference/go/v1/usage",
      "https://opencode.ai/console/api/go/status",
    ])
  })

  test("Console Go keeps selected organizations isolated despite a shared OAuth bearer", async () => {
    const orgs: string[] = []
    const cache = createOfficialUsageCache({
      fetch: async (_url, init) => {
        const org = new Headers(init?.headers).get("x-org-id") ?? ""
        orgs.push(org)
        if (org === "org_denied") return fakeResponse({ error: "forbidden" }, false)
        return fakeResponse({
          product: "go",
          access: { meters: { fiveHour: {
            limitMicroCents: 1000,
            usedMicroCents: org === "org_a" ? 100 : 800,
            resetsAt: "2026-08-12T12:00:00.000Z",
          } } },
        })
      },
    })
    const a = await Effect.runPromise(cache.getConsole("account", "shared-bearer", "org_a"))
    const b = await Effect.runPromise(cache.getConsole("account", "shared-bearer", "org_b"))
    const denied = await Effect.runPromise(cache.getConsole("account", "shared-bearer", "org_denied"))
    const aAgain = await Effect.runPromise(cache.getConsole("other-alias", "shared-bearer", "org_a"))
    expect(a.snapshot?.["5h"]?.percent).toBe(10)
    expect(b.snapshot?.["5h"]?.percent).toBe(80)
    expect(denied.status).toBe("error")
    expect(denied.snapshot).toBeUndefined()
    expect(aAgain.snapshot).toEqual(a.snapshot)
    expect(orgs).toEqual(["org_a", "org_b", "org_denied"])
  })

  test("Console Go missing membership evidence or invalid product never becomes a successful quota", async () => {
    let calls = 0
    const cache = createOfficialUsageCache({
      fetch: async () => {
        calls++
        return fakeResponse({ product: "zen", access: { meters: { fiveHour: {
          limitMicroCents: 100, usedMicroCents: 1, resetsAt: "2026-08-12T12:00:00.000Z",
        } } } })
      },
    })
    for (const org of ["", "org_a\r\nx-org-id: org_b", "  "]) {
      const invalid = await Effect.runPromise(cache.getConsole("account", "token", org))
      expect(invalid.status).toBe("error")
      expect(invalid.snapshot).toBeUndefined()
    }
    for (const bearer of ["", "  ", "token\r\nx-org-id: org_other"]) {
      const invalid = await Effect.runPromise(cache.getConsole("account", bearer, "org_a"))
      expect(invalid.status).toBe("error")
      expect(invalid.snapshot).toBeUndefined()
    }
    expect(calls).toBe(0)
    const wrongProduct = await Effect.runPromise(cache.getConsole("account", "token", "org_a"))
    expect(wrongProduct.status).toBe("error")
    expect(wrongProduct.snapshot).toBeUndefined()
    expect(calls).toBe(1)
  })

  test("Console Go rejects malformed and zero-limit meters but retains the last valid snapshot", async () => {
    let now = 15_000_000
    let calls = 0
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: async () => fakeResponse(calls++ === 0
        ? { product: "go", access: { meters: { fiveHour: {
            limitMicroCents: "9007199254740993", usedMicroCents: "4503599627370496", resetsAt: "2026-08-12T12:00:00.000Z",
          } } } }
        : { product: "go", access: { meters: { fiveHour: {
            limitMicroCents: 0, usedMicroCents: 4, resetsAt: "2026-08-12T12:00:00.000Z",
          } } } }),
    })
    const first = await Effect.runPromise(cache.getConsole("account", "access", "wrk_123"))
    expect(first.status).toBe("ok")
    expect(first.snapshot?.["5h"]?.percent).toBeCloseTo(50, 2)
    now += 5 * 60_000 + 1
    const stale = await Effect.runPromise(cache.getConsole("account", "access", "wrk_123"))
    expect(stale.status).toBe("stale")
    expect(stale.snapshot).toEqual(first.snapshot)
    expect(stale.fetchedAt).toBe(first.fetchedAt)
    expect(calls).toBe(2)
  })

  test("credential switch serves that credential's own gated snapshot; does not force a remote call", async () => {
    let now = 5_000_000
    let calls = 0
    const cache = createOfficialUsageCache({
      now: () => now,
      fetch: async () => {
        calls++
        return fakeResponse(OK_PAYLOAD)
      },
    })

    await Effect.runPromise(cache.get("cred_a", "sk-a"))
    expect(calls).toBe(1)

    // Switch to cred_b: first request fetches ITS snapshot (gate per credential).
    await Effect.runPromise(cache.get("cred_b", "sk-b"))
    expect(calls).toBe(2)

    // Switching BACK to cred_a inside its window: no new fetch.
    await Effect.runPromise(cache.get("cred_a", "sk-a"))
    expect(calls).toBe(2)
  })

  test("respects the fetch timeout (hung endpoint does not stall)", async () => {
    let now = 6_000_000
    const cache = createOfficialUsageCache({
      now: () => now,
      timeoutMs: 50,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          // bun test (v1.3.14) does not dispatch AbortSignal.timeout's "abort"
          // event while the event loop is idle (verified in isolation; `bun
          // run`/production is unaffected). Keep the loop alive with a no-op
          // interval so the abort listener actually fires here.
          const keepAlive = setInterval(() => {}, 25)
          init?.signal?.addEventListener("abort", () => {
            clearInterval(keepAlive)
            reject(new DOMException("Aborted", "AbortError"))
          })
        }),
    })
    const result = await Effect.runPromise(cache.get("cred_1", "sk-1"))
    expect(result.status).toBe("error")
    expect(result.snapshot).toBeUndefined()
  })
})

describe("LocalUsageCache (L2) + generation", () => {
  test("64 concurrent callers and generation invalidation create exactly one outstanding history scan", async () => {
    const cache = createLocalUsageCache()
    const gate = Promise.withResolvers<number>()
    let scans = 0
    const compute = () => Effect.promise(() => {
      scans++
      return gate.promise
    })
    const pending = Array.from({ length: 64 }, () => Effect.runPromise(cache.get(compute)))
    try {
      for (let i = 0; i < 50 && scans === 0; i++) await Bun.sleep(2)
      expect(scans).toBe(1)
      bumpUsageCache()
      const afterInvalidation = Effect.runPromise(cache.get(compute))
      await Bun.sleep(15)
      expect(scans).toBe(1)
      gate.resolve(42)
      const all = await Promise.all([...pending, afterInvalidation])
      expect(all.length).toBe(65)
      expect(all.every((value) => value === 42)).toBe(true)
      const fresh = await Effect.runPromise(cache.get(() => Effect.sync(() => ++scans)))
      expect(fresh).toBe(2)
      expect(scans).toBe(2)
    } finally {
      gate.resolve(42)
    }
  })

  test("the original caller can cancel without cancelling other waiters or poisoning the result", async () => {
    const cache = createLocalUsageCache()
    const gate = Promise.withResolvers<string>()
    let scans = 0
    const compute = () => Effect.promise(() => {
      scans++
      return gate.promise
    })
    const abort = new AbortController()
    const first = Effect.runPromise(cache.get(compute), { signal: abort.signal })
    const peer = Effect.runPromise(cache.get(compute))
    try {
      for (let i = 0; i < 50 && scans === 0; i++) await Bun.sleep(2)
      expect(scans).toBe(1)
      abort.abort()
      expect((await Promise.allSettled([first]))[0]?.status).toBe("rejected")
      gate.resolve("committed")
      expect(await peer).toBe("committed")
      expect(await Effect.runPromise(cache.get(compute))).toBe("committed")
      expect(scans).toBe(1)
    } finally {
      gate.resolve("committed")
    }
  })

  test("a failed shared computation is never permanently cached", async () => {
    const cache = createLocalUsageCache()
    let attempts = 0
    const compute = () => Effect.sync(() => {
      if (++attempts === 1) throw new Error("deliberate isolated scan failure")
      return attempts
    })
    expect((await Promise.allSettled([Effect.runPromise(cache.get(compute))]))[0]?.status).toBe("rejected")
    expect(await Effect.runPromise(cache.get(compute))).toBe(2)
    expect(attempts).toBe(2)
  })

  test("caches within TTL and invalidates on generation bump", async () => {
    let now = 10_000_000
    let computes = 0
    const cache = createLocalUsageCache({ now: () => now })
    const compute = () =>
      Effect.sync(() => {
        computes++
        return { value: computes }
      })

    const first = await Effect.runPromise(cache.get(compute))
    expect(first).toEqual({ value: 1 })
    expect(computes).toBe(1)

    // Within TTL: no recompute.
    now += 5_000
    const second = await Effect.runPromise(cache.get(compute))
    expect(second).toEqual({ value: 1 })
    expect(computes).toBe(1)

    // Generation bump (recordUsage / mutation): recompute.
    bumpUsageCache()
    const third = await Effect.runPromise(cache.get(compute))
    expect(third).toEqual({ value: 2 })
    expect(computes).toBe(2)
  })

  test("expires after the TTL even without a generation bump", async () => {
    let now = 20_000_000
    let computes = 0
    const cache = createLocalUsageCache({ now: () => now, ttlMs: 15_000 })
    const compute = () =>
      Effect.sync(() => {
        computes++
        return { value: computes }
      })

    await Effect.runPromise(cache.get(compute))
    now += 16_000
    await Effect.runPromise(cache.get(compute))
    expect(computes).toBe(2)
  })

  test("generation counter is process-global state", () => {
    const before = usageCacheGeneration()
    bumpUsageCache()
    expect(usageCacheGeneration()).toBe(before + 1)
  })
})
