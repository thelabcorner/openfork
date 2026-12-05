import type { ForkUsageResult } from "@/utils/fork-client"
import type { ProviderResult, UsageWindow } from "@/utils/limits-format"

type Routing = Pick<ForkUsageResult, "routedAccountID" | "routedAccountLabel" | "routedAccountSource">

export type GoQuotaAlignment = "aligned" | "same-key" | "scope-unverified" | "different-snapshot" | "unverified"

export function isGoQuotaSnapshotStale(quota: ProviderResult | undefined, now = Date.now()) {
  return !!quota && (!quota.ok || quota.fetchedAt <= 0 || now - quota.fetchedAt > 5 * 60 * 1000)
}

/** A Go quota read and the fork usage aggregate are independently cached.
 *
 * An opaque account ID can prove a shared key identity, but NOT that two
 * reads occurred at the same time or covered the same Console organization.
 * Do not infer the active inference route from an advisory quota response.
 */
export function goQuotaProvenance(quota: ProviderResult | undefined, routing: Routing | undefined, now = Date.now()) {
  const account = quota?.account
  if (quota?.providerId !== "opencode-go" || !account) return undefined

  const expectedRoute =
    account.source === "go-auth" ? "provider" : account.source === "shared-pool" ? "pool" : undefined
  const routedID = routing?.routedAccountID

  const alignment: GoQuotaAlignment = !routedID
    ? "unverified"
    : routedID !== account.id
      ? "different-snapshot"
      : expectedRoute === routing?.routedAccountSource
        ? account.scopeID
          ? "scope-unverified"
          : "aligned"
        : "same-key"

  const keyMatches = !!routedID && routedID === account.id
  return {
    account,
    alignment,
    // Only show the routing-projection nickname as the selected account
    // when its opaque key identity agrees with the quota source.
    displayLabel: keyMatches ? routing?.routedAccountLabel || account.label : account.label,
    routedLabel: routing?.routedAccountLabel,
    // A stale/error envelope may carry a last-good account from a previous
    // selection. Keep that visible as historical evidence, not as current
    // routing truth.
    stale: isGoQuotaSnapshotStale(quota, now),
  } as const
}

/** The global summary counts one Go source only: multi-key fork aggregate
 * first, then the official selected account if no aggregate is available.
 * Do not sum the two read paths: they commonly cover the same underlying key.
 */
export function goWindowsForGlobalSummary(
  fork: readonly (readonly [string, UsageWindow])[],
  quota: ProviderResult | undefined,
): readonly (readonly [string, UsageWindow])[] {
  if (fork.length > 0) return fork
  if (!quota?.ok || !quota.account || !quota.usage) return []
  return Object.entries(quota.usage.windows)
}
