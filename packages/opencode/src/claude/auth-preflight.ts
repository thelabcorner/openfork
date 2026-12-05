// Read-only, bounded subscription admission at the physical Claude turn boundary.
//
// An old "ready" badge is not authority to execute under a newly selected CLI
// account. The CLI owns its login. OpenFork reads only public auth-status
// metadata; it never reads, persists or supplies the CLI's credentials.
//
// Only the native subscription lane calls this. API-key/cloud users continue
// through their own provider routes.
import { fetchCliAuthStatus, type AuthStatusResult } from "./auth"
import { buildChildEnv } from "./env"
import { parseVersionOutput, resolveCliPath } from "./availability"
import { type ChildEnv } from "./env"
import { bindClaudeSubscriptionAccount } from "./models"
import { nodeProcessPort, type ClaudeProcessPort } from "./process"

// Successful login admission is never cached across physical model turns.
// A second turn must see an account switch even if it happened milliseconds
// after the first. Coalesce only simultaneous requests for the same probe.
export const SUBSCRIPTION_PREFLIGHT_TTL_MS = 0
const FAILURE_TTL_MS = 3_000
const CACHE_LIMIT = 32
const VERSION_TTL_MS = 10 * 60_000
const MINIMUM_VERBATIM_CLI_VERSION = [2, 1, 248] as const
type CliVersionStatus = "supported" | "outdated" | "unavailable"
const versionCache = new Map<string, { at: number; status: CliVersionStatus }>()

/** Older Claude Code binaries can interpret user text as /slash commands even
 * with verbatimPrompts enabled; current native OpenCode also requires 2.1.248. */
export function isClaudeVerbatimCliCompatible(version: string | undefined): boolean {
  if (!version) return false
  const parts = version.split(/[-+]/, 1)[0]?.split(".").map(Number) ?? []
  if (parts.length < 3 || parts.some((part) => !Number.isSafeInteger(part) || part < 0)) return false
  for (let i = 0; i < 3; i++) {
    if (parts[i]! > MINIMUM_VERBATIM_CLI_VERSION[i]!) return true
    if (parts[i]! < MINIMUM_VERBATIM_CLI_VERSION[i]!) return false
  }
  return true
}

export type SubscriptionAdmission =
  | { readonly allowed: true; readonly accountFingerprint?: string }
  | { readonly allowed: false; readonly reason: "missing-cli" | "unsupported-cli" | "cli-version-unavailable" | "auth-status-unavailable" | "not-subscribed" }

type CacheEntry = { readonly at: number; readonly result: SubscriptionAdmission }
const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<SubscriptionAdmission>>()

export interface SubscriptionPreflightOptions {
  readonly env?: ChildEnv
  readonly process?: ClaudeProcessPort
  readonly resolve?: (env: ChildEnv) => string | undefined
  readonly now?: number
  readonly timeoutMs?: number
}

function cacheKey(env: ChildEnv, binary: string): string {
  // Include the effective login location and executable so a different
  // account/config root never inherits another root's admission receipt.
  return [binary, env.CLAUDE_CONFIG_DIR ?? "", env.USERPROFILE ?? "", env.HOME ?? ""].join("\u0000")
}

/**
 * A failed auth-status probe is NOT an affirmative subscription login.
 * A known API-key or cloud-routed login is rejected, never silently converted
 * into a subscription request. Coalesce concurrent probes without storing
 * credentials or letting a detached probe continue indefinitely.
 */
export async function checkClaudeSubscriptionTurn(
  options: SubscriptionPreflightOptions = {},
): Promise<SubscriptionAdmission> {
  const env = options.env ?? process.env
  const binary = (options.resolve ?? resolveCliPath)(env)
  if (!binary) return { allowed: false, reason: "missing-cli" }
  const key = cacheKey(env, binary)
  const now = options.now ?? Date.now()
  const cached = cache.get(key)
  if (cached && now - cached.at >= 0 &&
      now - cached.at < (cached.result.allowed ? SUBSCRIPTION_PREFLIGHT_TTL_MS : FAILURE_TTL_MS)) {
    return cached.result
  }
  const running = inflight.get(key)
  if (running) return running

  const task = (async (): Promise<SubscriptionAdmission> => {
    const processPort = options.process ?? nodeProcessPort
    const versionKey = binary
    const existingVersion = versionCache.get(versionKey)
    let versionStatus: CliVersionStatus | undefined =
      existingVersion && now - existingVersion.at >= 0 &&
      now - existingVersion.at < (existingVersion.status === "unavailable" ? FAILURE_TTL_MS : VERSION_TTL_MS)
        ? existingVersion.status
        : undefined
    if (versionStatus === undefined) {
      try {
        const result = await processPort.exec(binary, ["--version"], {
          env: buildChildEnv(env),
          timeoutMs: Math.min(options.timeoutMs ?? 6_000, 4_000),
        })
        const reported = result.code === 0 && !result.error ? parseVersionOutput(result.stdout) : undefined
        versionStatus = reported
          ? isClaudeVerbatimCliCompatible(reported) ? "supported" : "outdated"
          : "unavailable"
      } catch {
        versionStatus = "unavailable"
      }
      if (versionCache.size >= CACHE_LIMIT && !versionCache.has(versionKey)) {
        const oldest = versionCache.keys().next().value
        if (oldest !== undefined) versionCache.delete(oldest)
      }
      versionCache.set(versionKey, { at: now, status: versionStatus })
    }
    if (versionStatus !== "supported") {
      const result = {
        allowed: false,
        reason: versionStatus === "outdated" ? "unsupported-cli" : "cli-version-unavailable",
      } as const
      cache.set(key, { at: now, result })
      return result
    }
    let status: AuthStatusResult | undefined
    try {
      status = await fetchCliAuthStatus(binary, {
        process: processPort,
        env,
        timeoutMs: options.timeoutMs ?? 6_000,
      })
    } catch {
      // A process fault is not evidence that this identity is subscribed.
    }
    let result: SubscriptionAdmission
    if (!status) {
      result = { allowed: false, reason: "auth-status-unavailable" }
    } else {
      bindClaudeSubscriptionAccount({
        loggedIn: status.loggedIn,
        ...(status.accountFingerprint ? { fingerprint: status.accountFingerprint } : {}),
      })
      result = status.loggedIn
        ? { allowed: true, ...(status.accountFingerprint ? { accountFingerprint: status.accountFingerprint } : {}) }
        : { allowed: false, reason: "not-subscribed" }
    }
    if (cache.size >= CACHE_LIMIT && !cache.has(key)) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    // Never cache positive admission: an in-place `claude auth login` can
    // change the CLI account while CLAUDE_CONFIG_DIR and executable stay the
    // same. The current turn's binding must use freshly observed identity.
    if (!result.allowed) cache.set(key, { at: options.now ?? Date.now(), result })
    else cache.delete(key)
    return result
  })().finally(() => {
    if (inflight.get(key) === task) inflight.delete(key)
  })
  inflight.set(key, task)
  return task
}

export function resetClaudeSubscriptionPreflightForTest(): void {
  cache.clear()
  inflight.clear()
  versionCache.clear()
}
