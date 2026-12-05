import { Effect, Exit } from "effect"
import { createHash } from "node:crypto"
import { DEFAULT_SERVER } from "@opencode-ai/core/plugin/provider/opencode-console"
import type { Auth } from "@/auth"
import type { ForkCredentials } from "@/fork/credentials"
import { officialUsageCache, OFFICIAL_TTL_MS, type OfficialSnapshot, type OfficialUsageCache } from "@/fork/usage-cache"
import { zenQuotaAccounts } from "@/plugin/zen"
import { stableZenIdentity } from "@/plugin/zen-accounts"
import { buildResult, toUsageWindow } from "../format"
import { NEXT_REFRESH_NOW } from "./http"
import type { Adapter } from "../registry"
import type { QuotaAccount } from "../schema"
import { authKey } from "./key"

/**
 * OpenCode Go account quota. Ported from OpenChamber (MIT)
 * packages/web/server/lib/quota/providers/opencode-go.js, adapted to read
 * through the fork's process-global official usage gate
 * (>=5 min per credential, single-flight, stale-last-good) so the quota
 * surface can never add a second caller of the usage endpoint.
 *
 * Key resolution mirrors request routing: a directly connected opencode-go
 * credential wins for a bare Go request; otherwise the shared pool default
 * is used. Vault-only pools fall back to credentials.active() before the
 * generic opencode auth alias.
 */

const ALIASES = ["opencode-go", "opencode"]
const NAME = "OpenCode Go"

// Only one-way identities cross the quota API boundary. A Console account
// can switch organizations without changing its account ID; keep the org
// selection distinct without publishing the org ID or access token.
const opaqueID = (kind: string, value: string) =>
  `${kind}-${createHash("sha256").update(value).digest("hex").slice(0, 12)}`
const scopeID = (workspaceID: string | undefined) =>
  workspaceID === undefined ? {} : { scopeID: opaqueID("scope", workspaceID) }

/** A selected, membership-verified Console account, not an auth.json alias.
 * The Go adapter only consumes this explicit authority; obtaining/refreshing
 * tokens and verifying the selected organization remain owned by Account.
 */
export interface ConsoleGoAccountSource {
  readonly configured: () => Effect.Effect<boolean, unknown>
  readonly current: () => Effect.Effect<
    | {
        readonly accountID: string
        readonly orgID: string
        readonly accessToken: string
        readonly server: string
      }
    | undefined,
    unknown
  >
}

export const opencodeGo = (
  auth: Auth.Interface,
  credentials: ForkCredentials.Interface,
  usageCache: OfficialUsageCache = officialUsageCache,
  console?: ConsoleGoAccountSource,
): Adapter => ({
  id: "opencode-go",
  name: NAME,
  aliases: ALIASES,
  configured: () =>
    Effect.gen(function* () {
      if (zenQuotaAccounts().length > 0) return true
      const active = yield* credentials.active()
      if (active) return true
      if ((yield* authKey(auth, ALIASES, { excludeOAuth: true })) !== undefined) return true
      if (!console) return false
      const availability = yield* Effect.exit(console.configured())
      return Exit.isSuccess(availability) && availability.value
    }),
  fetch: () =>
    Effect.gen(function* () {
      const directGo = yield* authKey(auth, ["opencode-go"], { excludeOAuth: true })
      if (directGo) {
        return snapshotToResult(
          yield* usageCache.get(stableZenIdentity(directGo.key), directGo.key, directGo.workspaceID),
          { id: stableZenIdentity(directGo.key), source: "go-auth", label: "Direct Go key", ...scopeID(directGo.workspaceID) },
        )
      }
      const poolAccounts = zenQuotaAccounts()
      const poolDefault = poolAccounts.find((account) => account.isDefault) ?? poolAccounts[0]
      if (poolDefault) {
        return snapshotToResult(
          yield* usageCache.get(poolDefault.accountId, poolDefault.apiKey),
          { id: poolDefault.accountId, source: "shared-pool", label: poolDefault.label },
        )
      }
      const active = yield* credentials.active()
      if (active) return snapshotToResult(
        yield* usageCache.get(stableZenIdentity(active.key), active.key),
        { id: stableZenIdentity(active.key), source: "active-vault", label: active.label },
      )
      // Console OAuth tokens must never be submitted to /zen/go/v1/usage.
      // Preserve fork Go-key/vault precedence, then read the exact selected
      // Console account and org through its own verified source.
      if (console) {
        const available = yield* Effect.exit(console.configured())
        if (Exit.isFailure(available)) {
          return buildResult({
            providerId: "opencode-go", providerName: NAME, ok: false, configured: true,
            error: "Could not verify the selected OpenCode Console account",
          })
        }
        if (available.value) {
          const selected = yield* Effect.exit(console.current())
          if (Exit.isFailure(selected) || !selected.value) {
            return buildResult({
              providerId: "opencode-go", providerName: NAME, ok: false, configured: true,
              error: "A verified active Console organization is required for Go usage",
            })
          }
          if (selected.value.server !== DEFAULT_SERVER) {
            return buildResult({
              providerId: "opencode-go", providerName: NAME, ok: false, configured: true,
              error: "This OpenCode Console server cannot provide official Go usage",
            })
          }
          const { accountID, accessToken, orgID } = selected.value
          return snapshotToResult(
            yield* usageCache.getConsole(accountID, accessToken, orgID),
            { id: opaqueID("console", accountID), source: "console", label: "Selected Console organization", ...scopeID(orgID) },
          )
        }
      }
      const resolved = yield* authKey(auth, ["opencode"], { excludeOAuth: true })
      if (!resolved) {
        return buildResult({ providerId: "opencode-go", providerName: NAME, ok: false, configured: false, error: "Not configured" })
      }
      return snapshotToResult(
        yield* usageCache.get(stableZenIdentity(resolved.key), resolved.key, resolved.workspaceID),
        { id: stableZenIdentity(resolved.key), source: "opencode-auth", label: "OpenCode API key", ...scopeID(resolved.workspaceID) },
      )
    }),
})

function snapshotToResult(snapshot: OfficialSnapshot, account: QuotaAccount): ReturnType<typeof buildResult> {
  const usage = snapshot.snapshot
  // The gate holds one remote read per OFFICIAL_TTL_MS, so a refresh before
  // that expires just re-serves this same snapshot.
  const nextRefreshAt = snapshot.fetchedAt > 0 ? snapshot.fetchedAt + OFFICIAL_TTL_MS : NEXT_REFRESH_NOW
  if (!usage) {
    return buildResult({
      providerId: "opencode-go",
      providerName: NAME,
      ok: false,
      configured: true,
      account,
      error: "Usage data unavailable",
      fetchedAt: snapshot.fetchedAt || undefined,
      nextRefreshAt,
    })
  }
  const windows: Record<string, ReturnType<typeof toUsageWindow>> = {}
  if (usage["5h"]) windows["5h"] = toUsageWindow({ usedPercent: usage["5h"].percent, resetAt: usage["5h"].resetsAt })
  if (usage.week) windows.weekly = toUsageWindow({ usedPercent: usage.week.percent, resetAt: usage.week.resetsAt })
  if (usage.month) windows.monthly = toUsageWindow({ usedPercent: usage.month.percent, resetAt: usage.month.resetsAt })
  // fetchedAt reflects when the official endpoint was actually read, so a
  // stale-last-good snapshot displays its true age.
  return buildResult({
    providerId: "opencode-go",
    providerName: NAME,
    ok: true,
    configured: true,
    account,
    usage: { windows },
    fetchedAt: snapshot.fetchedAt || undefined,
    nextRefreshAt,
  })
}
