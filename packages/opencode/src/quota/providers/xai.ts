import { Effect } from "effect"
import type { Auth } from "@/auth"
import { HttpClient } from "effect/unstable/http"
import { buildResult, toUsageWindow } from "../format"
import type { Adapter } from "../registry"
import type { ProviderResult } from "../schema"
import { authKey } from "./key"
import { createQuotaCache } from "./http"

/**
 * xAI (Grok) billing-cycle quota. Ported from OpenChamber (MIT)
 * providers/xai.js: one POST as gRPC-Web+proto with an empty request body,
 * response parsed by scanning the protobuf wire for the usage-percent
 * fixed32 at field paths [1]/[1,1] and the reset epoch-seconds varint at
 * [1,5,1]. Failures fold into ok=false envelopes; fetch is injectable for
 * fixture tests.
 */

const ALIASES = ["xai"]
const NAME = "xAI"
const USAGE_URL = "https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig"
const TOKEN_URL = "https://auth.x.ai/oauth2/token"
const TOKEN_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828"
/** Matches the login plugin's skew so quota never races inference on an expiring token. */
const ACCESS_TOKEN_REFRESH_SKEW_MS = 120_000

export type XaiFetch = (input: string, init: RequestInit) => Promise<Response>

type WireOutcome =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "error"; readonly message: string; readonly status?: number }

/**
 * Quota credential: OAuth bearer when the login holds a usable access
 * token, an API key when the user pasted one instead, or nothing.
 */
type XaiCredential =
  | { readonly kind: "oauth"; readonly info: Extract<Auth.Info, { type: "oauth" }> }
  | { readonly kind: "api"; readonly info: Extract<Auth.Info, { type: "api" }> }

function xaiCredential(info: Auth.Info | undefined): XaiCredential | undefined {
  if (!info) return undefined
  if (info.type === "oauth" && info.access.trim() !== "") return { kind: "oauth", info }
  if (info.type === "api" && info.key.trim() !== "") return { kind: "api", info }
  return undefined
}

function accessTokenExpiryMs(access: string): number | undefined {
  const parts = access.split(".")
  if (parts.length < 2) return undefined
  try {
    let payload = parts[1]!.replace(/-/g, "+").replace(/_/g, "/")
    while (payload.length % 4 !== 0) payload += "="
    const claims = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as { exp?: unknown }
    if (typeof claims?.exp !== "number" || !Number.isFinite(claims.exp)) return undefined
    return claims.exp * 1000
  } catch {
    return undefined
  }
}

/** True when the stored OAuth access token can no longer be trusted for a quota read. */
export function xaiAccessTokenExpired(info: Extract<Auth.Info, { type: "oauth" }>, now = Date.now()): boolean {
  if (info.expires <= now + ACCESS_TOKEN_REFRESH_SKEW_MS) return true
  const jwtExp = accessTokenExpiryMs(info.access)
  if (jwtExp !== undefined && jwtExp <= now + ACCESS_TOKEN_REFRESH_SKEW_MS) return true
  return false
}

export const xai = (_http: HttpClient.HttpClient, auth: Auth.Interface, fetchImpl: XaiFetch = globalThis.fetch.bind(globalThis)): Adapter => {
  const cache = createQuotaCache<ProviderResult>("xai", { persistentKey: "xai" })
  // Coalesce concurrent refreshes the same way the login plugin does so two
  // Limits-tab polls never replay a rotating refresh_token against each other.
  let refreshPromise: Promise<{ access: string; refresh: string; expires: number } | undefined> | undefined

  const refreshOAuth = (
    info: Extract<Auth.Info, { type: "oauth" }>,
  ): Effect.Effect<{ access: string; refresh: string; expires: number } | undefined> =>
    Effect.promise(() => {
      if (!refreshPromise) {
        refreshPromise = (async () => {
          try {
            const response = await fetchImpl(TOKEN_URL, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
              body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: info.refresh,
                client_id: TOKEN_CLIENT_ID,
              }).toString(),
              signal: AbortSignal.timeout(15_000),
            })
            if (!response.ok) return undefined
            const tokens = (await response.json()) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown }
            if (typeof tokens.access_token !== "string" || tokens.access_token.length === 0) return undefined
            return {
              access: tokens.access_token,
              refresh: typeof tokens.refresh_token === "string" && tokens.refresh_token.length > 0 ? tokens.refresh_token : info.refresh,
              expires: Date.now() + (typeof tokens.expires_in === "number" ? tokens.expires_in : 3600) * 1000,
            }
          } catch {
            return undefined
          } finally {
            refreshPromise = undefined
          }
        })()
      }
      return refreshPromise
    })

  return {
    id: "xai",
    name: NAME,
    aliases: ALIASES,
    configured: () =>
      Effect.gen(function* () {
        for (const alias of ALIASES) {
          const credential = xaiCredential(yield* Effect.catch(auth.get(alias), () => Effect.succeed(undefined)))
          if (credential) return true
        }
        return false
      }),
    fetch: (): Effect.Effect<ProviderResult> =>
      Effect.gen(function* () {
        let entryId = ALIASES[0]!
        let accessToken: string | undefined
        let credentialKind: XaiCredential["kind"] | undefined
        for (const alias of ALIASES) {
          const credential = xaiCredential(yield* Effect.catch(auth.get(alias), () => Effect.succeed(undefined)))
          if (!credential) continue
          entryId = alias
          credentialKind = credential.kind
          if (credential.kind === "oauth") {
            if (xaiAccessTokenExpired(credential.info)) {
              const refreshed = yield* refreshOAuth(credential.info)
              if (!refreshed) {
                return buildResult({
                  providerId: "xai",
                  providerName: NAME,
                  ok: false,
                  configured: true,
                  error: "Session expired — please re-authenticate with xAI",
                })
              }
              yield* Effect.catch(
                auth.set(entryId, { ...credential.info, access: refreshed.access, refresh: refreshed.refresh, expires: refreshed.expires }),
                () => Effect.void,
              )
              accessToken = refreshed.access
            } else {
              accessToken = credential.info.access
            }
          } else {
            accessToken = credential.info.key
          }
          break
        }
        if (!accessToken || !credentialKind) {
          cache.reset()
          return buildResult({ providerId: "xai", providerName: NAME, ok: false, configured: false, error: "Not configured" })
        }
        const fresh = cache.fresh(accessToken)
        if (fresh) return withNextRefresh(fresh, cache)
        if (cache.isCoolingDown()) {
          const cachedResult = cache.cachedResult()
          if (cachedResult) return withNextRefresh(cachedResult, cache)
          return buildResult({
            providerId: "xai",
            providerName: NAME,
            ok: false,
            configured: true,
            error: "Rate limited — xAI is throttling usage checks",
            nextRefreshAt: cache.nextRefreshAt(),
          })
        }
        // Never rejects -> the gen's error channel stays `never`.
        const outcome = yield* Effect.promise(() => performFetch(accessToken, fetchImpl))
        if (outcome.kind === "error") {
          const errorResult = buildResult({ providerId: "xai", providerName: NAME, ok: false, configured: true, error: outcome.message })
          if (outcome.message === "Rate limited") {
            cache.coolDown(errorResult, undefined, accessToken)
            return withNextRefresh(errorResult, cache)
          }
          if (credentialKind === "api" && (outcome.status === 401 || outcome.status === 403)) {
            return buildResult({
              providerId: "xai",
              providerName: NAME,
              ok: false,
              configured: true,
              error: "API key is not a subscription credential — sign in with your SuperGrok subscription to see quota",
            })
          }
          cache.fail(errorResult, accessToken)
          return withNextRefresh(errorResult, cache)
        }
        if (outcome.bytes.length === 0) {
          const errorResult = buildResult({
            providerId: "xai",
            providerName: NAME,
            ok: false,
            configured: true,
            error: "xAI returned an empty quota response — retry shortly",
          })
          cache.fail(errorResult, accessToken)
          return withNextRefresh(errorResult, cache)
        }
        const decoded = decodeXaiGrpcWeb(outcome.bytes)
        if (!decoded) {
          const errorResult = buildResult({
            providerId: "xai",
            providerName: NAME,
            ok: false,
            configured: true,
            error: "xAI quota format changed — usage checks need an update (no data frame)",
          })
          cache.fail(errorResult, accessToken)
          return withNextRefresh(errorResult, cache)
        }
        if (decoded.percent === null) {
          const result = buildResult({
            providerId: "xai",
            providerName: NAME,
            ok: true,
            configured: true,
            usage: {
              windows: {
                billing_cycle: toUsageWindow({ usedPercent: null, resetAt: decoded.resetAt, valueLabel: "Subscription active" }),
              },
            },
            fetchedAt: Date.now(),
          })
          cache.store(result, accessToken)
          return withNextRefresh(result, cache)
        }
        const result = buildResult({
          providerId: "xai",
          providerName: NAME,
          ok: true,
          configured: true,
          usage: {
            windows: {
              billing_cycle: toUsageWindow({ usedPercent: decoded.percent, resetAt: decoded.resetAt }),
            },
          },
          fetchedAt: Date.now(),
        })
        cache.store(result, accessToken)
        return withNextRefresh(result, cache)
      }),
  }
}

function withNextRefresh(result: ProviderResult, cache: ReturnType<typeof createQuotaCache<ProviderResult>>) {
  return { ...result, nextRefreshAt: cache.nextRefreshAt() }
}

async function performFetch(token: string, fetchImpl: XaiFetch): Promise<WireOutcome> {
  try {
    const response = await fetchImpl(USAGE_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/grpc-web+proto",
        origin: "https://grok.com",
      },
      body: new Uint8Array([0, 0, 0, 0, 0]),
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 401 || response.status === 403) {
      return { kind: "error", message: "Session expired — please re-authenticate with xAI", status: response.status }
    }
    if (response.status === 429) {
      return { kind: "error", message: "Rate limited" }
    }
    if (!response.ok) {
      return { kind: "error", message: `API error: ${response.status}` }
    }
    const buffer = await response.arrayBuffer()
    const bytes = new Uint8Array(buffer)

    // Trailers frame (flag !== 0) carries grpc-status; non-zero is an error.
    const trailerStatus = readTrailerStatus(bytes)
    if (trailerStatus !== null && trailerStatus !== 0) {
      return { kind: "error", message: `gRPC error: ${trailerStatus}` }
    }
    return { kind: "ok", bytes }
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err) }
  }
}

// --- wire decoding -----------------------------------------------------------

type DecodedUsage = { percent: number | null; resetAt: number | null }

export function decodeXaiGrpcWeb(bytes: Uint8Array): DecodedUsage | undefined {
  const frames = parseFrames(bytes)
  let percent: number | null = null
  let resetAt: number | null = null
  for (const frame of frames) {
    if (frame.flag !== 0) continue
    const fields = scanProtobuf(frame.payload, 0, "", new Map<string, number[]>())
    percent = firstPercent(fields) ?? percent
    resetAt = firstResetAt(fields) ?? resetAt
  }
  if (percent === null && resetAt === null) return undefined
  return { percent, resetAt }
}

function readTrailerStatus(bytes: Uint8Array): number | null {
  for (const frame of parseFrames(bytes)) {
    if (frame.flag === 0) continue
    const text = new TextDecoder().decode(frame.payload)
    const match = /grpc-status:\s*(\d+)/.exec(text)
    if (match) return Number.parseInt(match[1]!, 10)
  }
  return null
}

type Frame = { flag: number; payload: Uint8Array }

function parseFrames(bytes: Uint8Array): Frame[] {
  const frames: Frame[] = []
  let offset = 0
  while (offset + 5 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 5)
    const flag = view.getUint8(0)
    const length = view.getUint32(1, false)
    offset += 5
    if (offset + length > bytes.length) break
    frames.push({ flag, payload: bytes.subarray(offset, offset + length) })
    offset += length
  }
  return frames
}

const USAGE_PERCENT_PATHS = ["1", "1.1"] as const
const RESET_AT_PATH = "1.5.1"

// Depth-bounded protobuf wire scan keyed by dotted field path; keeps varint
// and fixed32 leaves, recurses only into length-delimited submessages.
function scanProtobuf(bytes: Uint8Array, depth: number, prefix: string, out: Map<string, number[]>): Map<string, number[]> {
  if (depth > 4) return out
  let offset = 0
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset)
    if (!key) break
    offset = key.next
    const fieldNumber = key.value >>> 3
    const wireType = key.value & 0b111
    if (fieldNumber === 0) break
    const path = prefix ? `${prefix}.${fieldNumber}` : `${fieldNumber}`
    if (wireType === 0) {
      const varint = readVarint(bytes, offset)
      if (!varint) break
      offset = varint.next
      pushLeaf(out, path, varint.value)
    } else if (wireType === 1) {
      if (offset + 8 > bytes.length) break
      pushLeaf(out, path, new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true))
      offset += 8
    } else if (wireType === 2) {
      const len = readVarint(bytes, offset)
      if (!len) break
      offset = len.next
      if (offset + len.value > bytes.length) break
      scanProtobuf(bytes.subarray(offset, offset + len.value), depth + 1, path, out)
      offset += len.value
    } else if (wireType === 5) {
      if (offset + 4 > bytes.length) break
      pushLeaf(out, path, new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true))
      offset += 4
    } else {
      break
    }
  }
  return out
}

function pushLeaf(out: Map<string, number[]>, path: string, value: number) {
  const list = out.get(path)
  if (list) list.push(value)
  else out.set(path, [value])
}

function readVarint(bytes: Uint8Array, start: number): { value: number; next: number } | undefined {
  let value = 0
  let shift = 0
  let offset = start
  while (offset < bytes.length) {
    const byte = bytes[offset]!
    value += (byte & 0b0111_1111) * Math.pow(2, shift)
    offset += 1
    if ((byte & 0b1000_0000) === 0) return { value, next: offset }
    shift += 7
    if (shift > 35) return undefined
  }
  return undefined
}

function firstPercent(fields: Map<string, number[]>): number | null {
  for (const path of USAGE_PERCENT_PATHS) {
    const candidates = fields.get(path)
    if (!candidates) continue
    for (const raw of candidates) {
      const asFloat = new Float32Array(new Uint32Array([raw]).buffer)[0]
      if (Number.isFinite(asFloat) && asFloat > 0 && asFloat <= 100) return asFloat
      const scaled = raw / 100
      if (scaled > 0 && scaled <= 100) return scaled
    }
  }
  return null
}

function firstResetAt(fields: Map<string, number[]>): number | null {
  const candidates = fields.get(RESET_AT_PATH)
  if (!candidates) return null
  for (const seconds of candidates) {
    if (seconds > 1_000_000_000) return seconds * 1000
  }
  return null
}
