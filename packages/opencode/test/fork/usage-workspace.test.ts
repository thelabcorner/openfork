import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { SessionUsage } from "@opencode-ai/core/session/usage"
import type { Auth } from "@/auth"
import type { ForkCredentials } from "@/fork/credentials"
import { forkUsageSnapshot } from "@/fork/usage"
import { bumpUsageCache, createOfficialUsageCache } from "@/fork/usage-cache"
import { resetZenPoolForTest } from "@/plugin/zen"
import { opencodeGo } from "@/quota/providers/opencode-go"

const bounds = [{
  label: "5h" as const,
  startMs: 1000,
  endMs: 2000,
  limitUSD: 10,
  resetsAt: 2000,
}]

function harness(options: { vault: boolean; orgID?: string }) {
  resetZenPoolForTest()
  bumpUsageCache()
  const scopes: Array<string | null> = []
  const officialCache = createOfficialUsageCache({
    fetch: async (_url, init) => {
      const org = new Headers(init?.headers).get("x-opencode-org-id")
      scopes.push(org)
      return Response.json({
        usage: {
          rolling: {
            percent: org === "wrk_selected" ? 37 : 95,
            resetsAt: "2026-12-01T00:00:00.000Z",
          },
        },
      })
    },
  })
  const credentials = {
    list: () => Effect.succeed(options.vault
      ? [{ id: "vault-alias", label: "Shared secret", key: "shared-go-key", active: true, timeCreated: 1 }]
      : []),
    usageByCredential: () => Effect.succeed({ byCredential: new Map(), unattributed: [] }),
  } as unknown as ForkCredentials.Interface
  const usage = { windows: () => Effect.succeed(bounds) } as unknown as SessionUsage.Interface
  const auth = {
    get: (providerID: string) => Effect.succeed(providerID === "opencode-go"
      ? { type: "api", key: "shared-go-key", metadata: options.orgID ? { orgID: options.orgID } : {} }
      : undefined),
  } as unknown as Auth.Interface
  return { credentials, usage, auth, officialCache, scopes }
}

describe("OpenCode Go selected-workspace display projection", () => {
  test("a legacy OAuth alias cannot be sent to the Go API-key usage endpoint", async () => {
    const input = harness({ vault: false })
    const auth = {
      get: (providerID: string) => Effect.succeed(providerID === "opencode-go"
        ? { type: "oauth", access: "console-only-access", refresh: "opaque-refresh", expires: Date.now() + 60_000 }
        : undefined),
    } as unknown as Auth.Interface
    const result = await Effect.runPromise(forkUsageSnapshot({ ...input, auth }))
    expect(input.scopes).toEqual([])
    expect(result.result.byCredential).toHaveLength(0)
    expect(result.result.routedAccountID).toBeUndefined()
  })

  test("an OAuth alias cannot override an independent vault Go key or scope", async () => {
    const input = harness({ vault: true })
    const observed: Array<{ bearer: string | null; org: string | null }> = []
    const officialCache = createOfficialUsageCache({
      fetch: async (_url, init) => {
        const h = new Headers(init?.headers)
        observed.push({ bearer: h.get("authorization"), org: h.get("x-opencode-org-id") })
        return Response.json({
          usage: { rolling: { percent: 11, resetsAt: "2026-12-01T00:00:00.000Z" } },
        })
      },
    })
    const auth = {
      get: (id: string) => Effect.succeed(id === "opencode-go"
        ? { type: "oauth", access: "console-only-access", refresh: "opaque", expires: Date.now() + 60_000 }
        : undefined),
    } as unknown as Auth.Interface
    const result = await Effect.runPromise(forkUsageSnapshot({ ...input, auth, officialCache }))
    expect(observed).toEqual([{ bearer: "Bearer shared-go-key", org: null }])
    expect(result.result.byCredential[0]?.windows[0]?.officialPercent).toBe(11)
    expect(result.result.routedAccountID).toBeUndefined()
  })

  test("a vault alias of the direct key uses the selected workspace once", async () => {
    const input = harness({ vault: true, orgID: "wrk_selected" })
    const result = await Effect.runPromise(forkUsageSnapshot(input))
    expect(input.scopes).toEqual(["wrk_selected"])
    expect(result.result.byCredential).toHaveLength(1)
    expect(result.result.byCredential[0]?.accountID).toBe(result.result.routedAccountID)
    expect(result.result.byCredential[0]?.windows[0]?.officialPercent).toBe(37)
    expect(result.result.byCredential[0]?.official?.status).toBe("ok")
    // The Go quota card and account usage projection share one scoped
    // physical-key gate even though the former uses an auth alias.
    const card = await Effect.runPromise(opencodeGo(input.auth, input.credentials, input.officialCache).fetch())
    expect(card.ok).toBe(true)
    expect(card.usage?.windows["5h"].usedPercent).toBe(37)
    expect(input.scopes).toEqual(["wrk_selected"])
  })

  test("a direct key without a vault row uses its workspace and preserves an unscoped legacy call", async () => {
    const selected = harness({ vault: false, orgID: "wrk_selected" })
    const scoped = await Effect.runPromise(forkUsageSnapshot(selected))
    expect(selected.scopes).toEqual(["wrk_selected"])
    expect(scoped.result.byCredential[0]?.windows[0]?.officialPercent).toBe(37)

    const legacy = harness({ vault: false })
    const unscoped = await Effect.runPromise(forkUsageSnapshot(legacy))
    expect(legacy.scopes).toEqual([null])
    expect(unscoped.result.byCredential[0]?.windows[0]?.officialPercent).toBe(95)
  })
})
