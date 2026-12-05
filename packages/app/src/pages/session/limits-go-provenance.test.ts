import { describe, expect, test } from "bun:test"
import type { ProviderResult } from "@/utils/limits-format"
import { goQuotaProvenance, goWindowsForGlobalSummary } from "./limits-go-provenance"

const quota = (
  source: NonNullable<ProviderResult["account"]>["source"],
  id: string,
  ok = true,
  scopeID?: string,
): ProviderResult => ({
  providerId: "opencode-go",
  providerName: "OpenCode Go",
  configured: true,
  ok,
  account: { id, source, label: "Usage credential", ...(scopeID ? { scopeID } : {}) },
  usage: { windows: {} },
  fetchedAt: 100,
})

describe("selected Go quota account vs independent fork routing snapshot", () => {
  test("reconciles direct Go auth and shared pool only with exact route source and opaque account identity", () => {
    expect(
      goQuotaProvenance(quota("go-auth", "zen-A"), {
        routedAccountID: "zen-A",
        routedAccountSource: "provider",
        routedAccountLabel: "Direct key",
      }),
    ).toMatchObject({ alignment: "aligned", displayLabel: "Direct key", routedLabel: "Direct key" })
    expect(
      goQuotaProvenance(quota("shared-pool", "zen-B"), {
        routedAccountID: "zen-B",
        routedAccountSource: "pool",
      })?.alignment,
    ).toBe("aligned")
    expect(
      goQuotaProvenance(quota("go-auth", "zen-A"), {
        routedAccountID: "zen-A",
        routedAccountSource: "pool",
      })?.alignment,
    ).toBe("same-key")
  })

  test("a different routed key is a snapshot difference, never silently considered the selected official quota", () => {
    const result = goQuotaProvenance(quota("go-auth", "zen-A"), {
      routedAccountID: "zen-B",
      routedAccountSource: "pool",
      routedAccountLabel: "Other key",
    })
    expect(result?.alignment).toBe("different-snapshot")
    expect(result?.account.id).toBe("zen-A")
    expect(result?.displayLabel).toBe("Usage credential")
    expect(result?.routedLabel).toBe("Other key")
  })

  test("Console organization and vault fallbacks cannot assert an active route without independent evidence", () => {
    for (const source of ["console", "active-vault", "opencode-auth"] as const) {
      expect(goQuotaProvenance(quota(source, "account-A"), undefined)?.alignment).toBe("unverified")
    }
    expect(
      goQuotaProvenance(quota("console", "console-A"), {
        routedAccountID: "zen-A",
        routedAccountSource: "provider",
      })?.alignment,
    ).toBe("different-snapshot")
  })

  test("a matching key cannot independently prove the selected Console organization", () => {
    const scoped = quota("go-auth", "zen-A", true, "scope-opaque")
    expect(
      goQuotaProvenance(scoped, {
        routedAccountID: "zen-A",
        routedAccountSource: "provider",
      })?.alignment,
    ).toBe("scope-unverified")
    expect(
      goQuotaProvenance(
        { ...scoped, ok: false },
        {
          routedAccountID: "zen-A",
          routedAccountSource: "provider",
        },
      )?.stale,
    ).toBe(true)
  })

  test("an old persisted successful quota snapshot is marked cached before an account refresh completes", () => {
    const old = quota("go-auth", "zen-A")
    const route = { routedAccountID: "zen-A", routedAccountSource: "provider" as const }
    expect(goQuotaProvenance(old, route, 100)?.stale).toBe(false)
    expect(goQuotaProvenance(old, route, 300_101)?.stale).toBe(true)
    expect(goQuotaProvenance({ ...old, ok: false }, route, 100)?.stale).toBe(true)
  })

  test("failed/stale and absent quota results do not turn advisory data into current execution authority", () => {
    const stale = goQuotaProvenance(quota("shared-pool", "zen-A", false), {
      routedAccountID: "zen-A",
      routedAccountSource: "pool",
    })
    expect(stale?.alignment).toBe("aligned")
    expect(stale?.stale).toBe(true)
    expect(goQuotaProvenance(undefined, undefined)).toBeUndefined()
    expect(
      goQuotaProvenance(
        {
          ...quota("go-auth", "zen-A"),
          providerId: "opencode-zen",
        },
        undefined,
      ),
    ).toBeUndefined()
    expect(goQuotaProvenance({ ...quota("go-auth", "zen-A"), account: undefined }, undefined)).toBeUndefined()
  })

  test("global capacity counts one Go snapshot, preferring the multi-key aggregate without double counting", () => {
    const official = {
      ...quota("shared-pool", "zen-A"),
      usage: {
        windows: {
          "5h": {
            usedPercent: 25,
            remainingPercent: 75,
            resetAt: null,
            resetAfterSeconds: null,
            windowSeconds: 18_000,
            valueLabel: null,
          },
        },
      },
    }
    const window = official.usage.windows["5h"]
    const fork = [["5h", window]] as const
    expect(goWindowsForGlobalSummary(fork, official)).toBe(fork)
    expect(goWindowsForGlobalSummary([], official)).toEqual([["5h", window]])
    expect(goWindowsForGlobalSummary([], { ...official, ok: false })).toEqual([])
    expect(goWindowsForGlobalSummary([], { ...official, account: undefined })).toEqual([])
  })
})
