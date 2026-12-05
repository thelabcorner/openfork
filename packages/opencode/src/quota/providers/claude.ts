import { Effect, Option } from "effect"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Auth } from "@/auth"
import { HttpClient } from "effect/unstable/http"
import { buildResult, toTimestamp, toUsageWindow } from "../format"
import type { Adapter } from "../registry"
import { fetchJson, hasMeasurement, layerErrorOntoLastGood, outcomeError } from "./http"
import {
  fingerprintQuotaCredential,
  loadPersistentQuotaEntry,
  persistentQuotaEntryMatchesCredential,
  savePersistentQuotaEntry,
  type PersistentQuotaEntry,
} from "../persistent-cache"

/**
 * Claude (Anthropic) account quota. Ported from OpenChamber (MIT).
 */
const ALIASES = ["claude", "claude-code", "claude-api", "anthropic"]
/** Auth aliases whose OAuth access token may be a real usage credential. */
const OAUTH_ALIASES = ["claude", "claude-code", "anthropic"]
const SIGN_IN_MARKERS = new Set(["claude", "claude-cli"])
const NAME = "Claude"
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
const USAGE_CACHE_TTL_MS = 300_000
const CLAUDE_429_DEFAULT_MS = 300_000
const CLAUDE_429_MAX_MS = 3_600_000

/**
 * External-readonly credential resolution: a legacy auth.json OAuth access
 * token first, then Claude Code's own env token or credential file. The native
 * provider's sign-in marker and API keys are never usage credentials.
 * NEVER refreshes or writes - refreshing would sign Claude Code out.
 */
export function parseClaudeCredentials(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const oauth = parsed.claudeAiOauth as Record<string, unknown> | undefined
    if (oauth && typeof oauth.accessToken === "string" && oauth.accessToken.length > 0) return oauth.accessToken
    if (typeof parsed.accessToken === "string" && parsed.accessToken.length > 0) return parsed.accessToken
    const tokens = parsed.tokens as Record<string, unknown> | undefined
    if (tokens && typeof tokens.access_token === "string" && tokens.access_token.length > 0) return tokens.access_token
    return undefined
  } catch {
    return undefined
  }
}

function claudeCredentialsPaths(): string[] {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim()
  const home = homedir()
  const homes = [home, process.env.USERPROFILE, process.env.HOME].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
  const configured = configDir
    ? configDir.toLowerCase().endsWith(".json")
      ? configDir
      : join(configDir, ".credentials.json")
    : undefined
  return [
    configured,
    ...homes.map((value) => join(value, ".claude", ".credentials.json")),
  ].filter((path, index, paths): path is string => path !== undefined && paths.indexOf(path) === index)
}

async function readExternalAccessToken(): Promise<string | undefined> {
  const envToken = process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
  if (envToken) return envToken
  for (const credPath of claudeCredentialsPaths()) {
    try {
      const text = await readFile(credPath, "utf8")
      const token = parseClaudeCredentials(text)
      if (token) return token
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * The native provider stores a CLI sign-in marker in legacy Auth, not a usable
 * OAuth token. Ignore API keys and markers; the CLI credential file remains the
 * authoritative source for subscription usage.
 */
function usableOAuthAccess(info: Auth.Info | undefined): string | undefined {
  if (!info || info.type !== "oauth") return undefined
  const access = info.access?.trim()
  if (!access || SIGN_IN_MARKERS.has(access)) return undefined
  return access
}

const authOAuthAccess = (auth: Auth.Interface) =>
  Effect.gen(function* () {
    for (const alias of OAUTH_ALIASES) {
      const info = Option.getOrUndefined(yield* Effect.option(auth.get(alias)))
      const access = usableOAuthAccess(info)
      if (access) return { id: alias, key: access }
    }
    return undefined
  })

export const claude = (http: HttpClient.HttpClient, auth: Auth.Interface): Adapter => {
  let cached: { accessToken: string; fetchedAt: number; result: ReturnType<typeof buildResult> } | undefined
  let lastGood: ReturnType<typeof buildResult> | undefined
  let lastGoodAccessToken: string | undefined
  let cooldownUntil = 0
  let persisted: PersistentQuotaEntry<ReturnType<typeof buildResult>> | undefined
  try {
    persisted = loadPersistentQuotaEntry<ReturnType<typeof buildResult>>("claude")
  } catch {}
  const persist = (attemptedAt: number, result: ReturnType<typeof buildResult>, cdUntil: number, accessToken: string) => {
    try {
      savePersistentQuotaEntry("claude", attemptedAt, result, cdUntil, {
        credentialKey: fingerprintQuotaCredential(accessToken),
        ...(hasMeasurement(result) ? { measuredAt: result.fetchedAt } : {}),
      })
    } catch {}
  }

  return {
    id: "claude",
    name: NAME,
    aliases: ALIASES,
    configured: () =>
      Effect.gen(function* () {
        // Claude Code is a machine account, not an openfork.json provider.
        // Presence of its local OAuth credential is sufficient to show the card.
        if ((yield* authOAuthAccess(auth)) !== undefined) return true
        return (yield* Effect.promise(readExternalAccessToken)) !== undefined
      }),
    fetch: () =>
      Effect.gen(function* () {
        const accessToken =
          (yield* authOAuthAccess(auth))?.key ?? (yield* Effect.promise(readExternalAccessToken))
        if (!accessToken) {
          cached = undefined
          lastGood = undefined
          lastGoodAccessToken = undefined
          persisted = undefined
          cooldownUntil = 0
          return buildResult({ providerId: "claude", providerName: NAME, ok: false, configured: false, error: "Not configured" })
        }

        if (persisted) {
          const entry = persisted
          persisted = undefined
          if (persistentQuotaEntryMatchesCredential(entry, accessToken)) {
            cached = { accessToken, fetchedAt: entry.fetchedAt, result: entry.result }
            if (hasMeasurement(entry.result)) {
              lastGood = entry.result
              lastGoodAccessToken = accessToken
            }
            cooldownUntil = entry.cooldownUntil
          }
        }
        if (lastGoodAccessToken && lastGoodAccessToken !== accessToken) {
          lastGood = undefined
          lastGoodAccessToken = undefined
        }
        const now = Date.now()
        if (cached && cached.accessToken !== accessToken) {
          cached = undefined
          cooldownUntil = 0
        }
        if (cached && cached.accessToken === accessToken && now - cached.fetchedAt < USAGE_CACHE_TTL_MS)
          return { ...cached.result, nextRefreshAt: nextRefreshAtOf(cached.fetchedAt, cooldownUntil) }
        // A persisted 429 backoff must never pin the card red forever: a
        // restart reloads cooldownUntil from disk, so a stale backoff (older
        // than its own window) is discarded and the check retried instead of
        // re-serving the cached throttling error indefinitely. The max 429
        // backoff is CLAUDE_429_MAX_MS, so anything older is definitionally
        // stale.
        if (now < cooldownUntil) {
          if (cached?.result && !claudeBackoffStale(cached.fetchedAt, now)) {
            return { ...cached.result, nextRefreshAt: nextRefreshAtOf(cached.fetchedAt, cooldownUntil) }
          }
          cached = undefined
          cooldownUntil = 0
        }

        const outcome = yield* fetchJson(http, USAGE_URL, accessToken, { "anthropic-beta": "oauth-2025-04-20" })
        if (outcome.ok) {
          const parsed = parseUsage(outcome.body)
          const result = parsed.ok ? parsed : layerErrorOntoLastGood(parsed, lastGood)
          cached = { accessToken, fetchedAt: Date.now(), result }
          if (parsed.ok && hasMeasurement(parsed)) {
            lastGood = parsed
            lastGoodAccessToken = accessToken
          }
          cooldownUntil = 0
          persist(cached.fetchedAt, result, cooldownUntil, accessToken)
          return { ...result, nextRefreshAt: nextRefreshAtOf(cached.fetchedAt, cooldownUntil) }
        }
        if (outcome.error === "status" && outcome.status === 429) {
          const retryMs = outcome.retryAfterMs
          const capped =
            retryMs !== undefined ? Math.min(Math.max(retryMs, 1000), CLAUDE_429_MAX_MS) : CLAUDE_429_DEFAULT_MS
          cooldownUntil = Date.now() + capped
          // Keep the genuine-429 marker and backoff expiry on the same envelope
          // as the last-good measurement so the card reads as "retrying with
          // cached limits", not as an error-only blank state.
          const retryAt = new Date(cooldownUntil)
          const errorResult = layerErrorOntoLastGood(buildResult({
            providerId: "claude",
            providerName: NAME,
            ok: false,
            configured: true,
            error: `Rate limited (429) — Anthropic is throttling usage checks, retrying at ${retryAt.toLocaleTimeString()}`,
            nextRefreshAt: cooldownUntil,
          }), lastGood)
          cached = { accessToken, fetchedAt: Date.now(), result: errorResult }
          persist(cached.fetchedAt, errorResult, cooldownUntil, accessToken)
          return errorResult
        }
        const error = buildResult({
          providerId: "claude",
          providerName: NAME,
          ok: false,
          configured: true,
          error: outcomeError(outcome),
        })
        const result = layerErrorOntoLastGood(error, lastGood)
        cached = { accessToken, fetchedAt: Date.now(), result }
        persist(cached.fetchedAt, result, 0, accessToken)
        return { ...result, nextRefreshAt: nextRefreshAtOf(cached.fetchedAt, 0) }
      }),
  }
}

/**
 * True when a cached 429 backoff is older than any backoff this adapter can
 * issue, so it must be a stale persisted entry (e.g. reloaded from disk after
 * a restart long after the window passed) rather than a live throttle.
 */
export function claudeBackoffStale(fetchedAt: number, now = Date.now()): boolean {
  return now - fetchedAt >= CLAUDE_429_MAX_MS
}

/**
 * Claude hand-rolls its cache instead of using `createQuotaCache`, so it
 * computes the same "earliest useful re-read" value: the end of the TTL, or
 * the end of a 429 backoff when one is active (a 429 can push this out to
 * CLAUDE_429_MAX_MS, which the refresh button must respect).
 */
function nextRefreshAtOf(fetchedAt: number, cooldownUntil: number) {
  return Math.max(fetchedAt + USAGE_CACHE_TTL_MS, cooldownUntil)
}

function parseUsage(payload: unknown): ReturnType<typeof buildResult> {
  if (typeof payload !== "object" || payload === null) {
    return buildResult({ providerId: "claude", providerName: NAME, ok: false, configured: true, error: "No quota data in response" })
  }
  const p = payload as Record<string, unknown>
  const windows: Record<string, ReturnType<typeof toUsageWindow>> = {}

  const limits = Array.isArray(p.limits) ? p.limits : undefined
  if (limits) {
    for (const entry of limits) {
      if (typeof entry !== "object" || entry === null) continue
      const e = entry as Record<string, unknown>
      const kind = typeof e.kind === "string" ? e.kind : ""
      const percent = typeof e.percent === "number" ? e.percent : null
      const resetsAt = toTimestamp(e.reset_at ?? e.resets_at ?? e.reset_time ?? e.resetsAt ?? e.resetAt)
      if (kind === "session") {
        windows["5h"] = toUsageWindow({ usedPercent: percent, resetAt: resetsAt })
      } else if (kind === "weekly_all") {
        windows.weekly = toUsageWindow({ usedPercent: percent, resetAt: resetsAt })
      } else if (kind === "weekly_scoped" && typeof e.model === "string") {
        windows[`weekly:${String(e.model)}`] = toUsageWindow({ usedPercent: percent, resetAt: resetsAt })
      }
    }
  }

  // Legacy fallback fields when limits[] is not present.
  if (windows["5h"] === undefined && p.five_hour) {
    const fh = p.five_hour as Record<string, unknown>
    windows["5h"] = toUsageWindow({ usedPercent: typeof fh.percent === "number" ? fh.percent : null, resetAt: toTimestamp(fh.resets_at) })
  }
  if (windows.weekly === undefined && p.seven_day) {
    const sd = p.seven_day as Record<string, unknown>
    windows.weekly = toUsageWindow({ usedPercent: typeof sd.percent === "number" ? sd.percent : null, resetAt: toTimestamp(sd.resets_at) })
  }

  // Extra usage / spend cap (only when spend.enabled === true).
  const extraUsage = p.extra_usage as Record<string, unknown> | undefined
  if (extraUsage && extraUsage.enabled === true) {
    const euPercent = typeof extraUsage.percent === "number" ? extraUsage.percent : null
    const euLimit = typeof extraUsage.limit === "number" ? extraUsage.limit : undefined
    windows.extra_usage = toUsageWindow({ usedPercent: euPercent, valueLabel: euLimit !== undefined ? `$${euLimit.toFixed(2)}` : undefined })
  }

  if (Object.keys(windows).length === 0) {
    return buildResult({ providerId: "claude", providerName: NAME, ok: false, configured: true, error: "No quota data in response" })
  }
  return buildResult({ providerId: "claude", providerName: NAME, ok: true, configured: true, usage: { windows }, fetchedAt: Date.now() })
}

/**
 * Advisory CLI-backed status for diagnostics/support report.
 * Redacted and bounded: never returns tokens, full paths, or raw creds.
 * Used by migration/observability without gating inference.
 */
export function claudeQuotaStatusSummary(result: ReturnType<typeof buildResult>): string {
  if (!result) return "claude: unavailable"
  const parts: string[] = []
  parts.push(`claude: ${result.ok ? "ok" : "error"}`)
  if (result.configured) parts.push("configured")
  if (result.error) parts.push(`error=${result.error.slice(0, 80)}`)
  if (result.usage) {
    const w = Object.keys(result.usage.windows || {})
    parts.push(`windows=${w.length}`)
  }
  if (result.fetchedAt) parts.push(`cached=${Date.now() - result.fetchedAt < 300_000 ? "fresh" : "stale"}`)
  return parts.join(" ")
}
