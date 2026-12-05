export * as UsageCache from "./usage-cache"

import { createHash } from "node:crypto"
import { Deferred, Effect, Exit } from "effect"

/**
 * Fork-owned, process-global usage caches for the OpenCode Go usage arc.
 *
 * Deliberately MODULE-SCOPED, not service/layer-scoped: `ForkCredentials.node`
 * and `Auth.node` are plain `LayerNode.make` (not `makeGlobalNode`), so any
 * cache created inside a layer closure could be instantiated per location and
 * two directories would each hit the official API — breaking the hard
 * >=5min-per-credential remote gate. Module state is process-global: the
 * desktop app spawns ONE server process shared by all windows, so one gate
 * here gates every window.
 *
 * Two layers (coordinator constraint, decisions/usage-rate-limit):
 * - L1 OFFICIAL GATE: per-credential official snapshot cache + single-flight,
 *   TTL >= 5 minutes. Exactly one remote fetch per credential per window,
 *   regardless of polls/SSE/switches/concurrency. Remote failure serves the
 *   last good snapshot (stale) — never blocks on the remote.
 * - L2 LOCAL AGGREGATION: generation-invalidated local computation cache
 *   (bumped by ForkCredentials.recordUsage and credential mutations), TTL
 *   15s. Local spend/calls refresh without any remote call.
 */

const GO_PROVIDER_ID = "opencode-go"

export const OFFICIAL_TTL_MS = 5 * 60 * 1000
export const OFFICIAL_TIMEOUT_MS = 5_000
export const LOCAL_TTL_MS = 15_000
export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000
// Canonical endpoint from the upstream Go API documentation. The legacy
// /zen/go/v1 path is still served but new clients use /inference/go/v1.
export const GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage"
export const CONSOLE_GO_STATUS_URL = "https://opencode.ai/console/api/go/status"

// Generation counter ----------------------------------------------------------
// Bumped by ForkCredentials.recordUsage (per assistant step) and by credential
// mutations, so L2 recomputes fresh local numbers without a remote call.
let generation = 0

export const bumpUsageCache = () => {
  generation++
}

export const usageCacheGeneration = () => generation

// L1 — official snapshot gate -------------------------------------------------

export type OfficialWindow = { percent: number; resetsAt: number; status?: string }
export type OfficialUsage = Partial<Record<"5h" | "week" | "month", OfficialWindow>>
export type OfficialStatus = "ok" | "stale" | "error"

export type OfficialSnapshot = {
  readonly snapshot: OfficialUsage | undefined
  readonly fetchedAt: number
  readonly ageMs: number
  readonly status: OfficialStatus
}

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface OfficialUsageCache {
  /** Workspace is explicit; never derive it from a credential alias. */
  readonly get: (credentialID: string, key: string, workspaceID?: string) => Effect.Effect<OfficialSnapshot>
  /** A Console OAuth bearer is not a Go API key; it needs a verified selected organization. */
  readonly getConsole: (credentialID: string, accessToken: string, orgID: string) => Effect.Effect<OfficialSnapshot>
}

export function createOfficialUsageCache(options: {
  readonly now?: () => number
  readonly fetch?: FetchFn
  readonly ttlMs?: number
  readonly timeoutMs?: number
} = {}): OfficialUsageCache {
  const now = options.now ?? Date.now
  const fetchImpl = options.fetch ?? globalThis.fetch
  const ttlMs = options.ttlMs ?? OFFICIAL_TTL_MS
  const timeoutMs = options.timeoutMs ?? OFFICIAL_TIMEOUT_MS

  type Entry = {
    snapshot: OfficialUsage | undefined
    fetchedAt: number
    status: OfficialStatus
    /** Settled or pending promise for the current gate window. */
    inFlight: Promise<void> | undefined
    inFlightAt: number
    /** Prevents a superseded slow flight from overwriting a newer window. */
    flightVersion: number
  }
  const entries = new Map<string, Entry>()

  // The remote gate is keyed by the physical bearer secret and the selected
  // workspace, not by a caller's
  // storage alias. The same Go key can simultaneously exist as an auth.json
  // provider credential, an env-backed Zen-pool account, and a vault UUID. If
  // those aliases received independent buckets they could each hit the official
  // endpoint inside one 5-minute window for the same workspace. Distinct
  // workspaces MUST NOT share cached allowances or stale fallback snapshots.
  // Hash the tuple to avoid retaining bearer secrets in the bucket map.
  type Source = "api-key" | "console"
  const gateIdentity = (source: Source, key: string, workspaceID?: string) =>
    createHash("sha256").update(JSON.stringify([source, key, workspaceID ?? null])).digest("hex")
  const validWorkspace = (workspaceID: string) =>
    workspaceID.length > 0 && workspaceID.length <= 256 &&
    workspaceID.trim() === workspaceID && !/[\x00-\x1f\x7f]/.test(workspaceID)

  const runFetch = (source: Source, key: string, workspaceID?: string): Promise<OfficialUsage | undefined> =>
    fetchImpl(source === "console" ? CONSOLE_GO_STATUS_URL : GO_USAGE_URL, {
      headers: {
        authorization: `Bearer ${key}`,
        ...(workspaceID === undefined
          ? {}
          : source === "console"
            ? { "x-org-id": workspaceID }
            : { "x-opencode-org-id": workspaceID }),
      },
      // A Console bearer must never follow a redirect to another authority.
      ...(source === "console" ? { redirect: "error" as const } : {}),
      // A hung official endpoint must not stall the usage request indefinitely.
      signal: AbortSignal.timeout(timeoutMs),
    })
      .then((response) => (response.ok ? response.json() : undefined))
      .then(source === "console" ? decodeConsoleGoUsage : decodeOfficialUsage)
      .catch(() => undefined)

  const read = Effect.fn("OfficialUsageCache.read")(function* (
    source: Source,
    _credentialID: string,
    key: string,
    workspaceID?: string,
  ) {
    // An explicitly selected but invalid workspace cannot safely fall back
    // to an unscoped request: that would expose the wrong organization's
    // allowance. Preserve the adapter's unavailable result instead.
    if ((source === "console" && (workspaceID === undefined ||
      !key || key.trim() !== key || /[\x00-\x1f\x7f]/.test(key))) ||
      (workspaceID !== undefined && !validWorkspace(workspaceID))) {
      return { snapshot: undefined, fetchedAt: 0, ageMs: 0, status: "error" as const }
    }
    const identity = gateIdentity(source, key, workspaceID)
    let entry = entries.get(identity)
    if (!entry) {
      entry = {
        snapshot: undefined,
        fetchedAt: 0,
        status: "error",
        inFlight: undefined,
        inFlightAt: 0,
        flightVersion: 0,
      }
      entries.set(identity, entry)
    }
    const at = now()
    // Single-flight: every alias of this physical key shares the same in-flight
    // promise inside the TTL window, so storage/provider/pool projections cannot
    // multiply official usage reads.
    if (!entry.inFlight || at - entry.inFlightAt >= ttlMs) {
      const startedAt = at
      const version = ++entry.flightVersion
      entry.inFlightAt = startedAt
      entry.inFlight = runFetch(source, key, workspaceID).then((result) => {
        // Production timeout is far shorter than the gate TTL, but keep the
        // cache correct even under injected clocks/custom TTLs: an older slow
        // request must never overwrite a newer gate window.
        if (entry!.flightVersion !== version) return
        if (result) {
          entry!.snapshot = result
          // Snapshot time is the remote fetch START, not the time a later cache
          // reader happened to await the already-settled promise. Capacity uses
          // this as its local-depletion lower bound.
          entry!.fetchedAt = startedAt
          entry!.status = "ok"
        } else if (entry!.snapshot) {
          entry!.status = "stale"
        } else {
          entry!.status = "error"
        }
      })
    }
    const flight = entry.inFlight
    yield* Effect.promise(() => flight!)
    const servedAt = now()
    return {
      snapshot: entry.snapshot,
      fetchedAt: entry.fetchedAt,
      ageMs: Math.max(0, servedAt - entry.fetchedAt),
      status: entry.status,
    }
  })

  return {
    get: (credentialID: string, key: string, workspaceID?: string) =>
      read("api-key", credentialID, key, workspaceID),
    getConsole: (credentialID: string, accessToken: string, orgID: string) =>
      read("console", credentialID, accessToken, orgID),
  }
}

// The one process-global gate the /fork/usage handler uses. Tests build their
// own instances via createOfficialUsageCache with injected clock/fetch.
export const officialUsageCache = createOfficialUsageCache()

// L2 — local aggregation cache -------------------------------------------------

export interface LocalUsageCache {
  readonly get: <T>(compute: () => Effect.Effect<T>) => Effect.Effect<T>
}

export function createLocalUsageCache(options: { readonly now?: () => number; readonly ttlMs?: number } = {}): LocalUsageCache {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? LOCAL_TTL_MS
  let cached: { generation: number; at: number; value: unknown } | undefined
  let inFlight: { deferred: Deferred.Deferred<unknown> } | undefined

  return {
    get: Effect.fn("LocalUsageCache.get")(function* (compute) {
      const gen = usageCacheGeneration()
      const at = now()
      if (cached && cached.generation === gen && at - cached.at < ttlMs) return cached.value as never
      // A multi-minute SQLite history query must have exactly one process-global
      // producer, even when 100 windows query usage at once. Credential/message
      // generation invalidation must not fork a second scan while the previous
      // scan is still running. A request abort must not cancel other readers.
      const current = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (inFlight) return inFlight
          const flight = { deferred: yield* Deferred.make<unknown>() }
          inFlight = flight
          yield* Effect.suspend(compute).pipe(
            Effect.exit,
            Effect.flatMap((exit) =>
              Effect.gen(function* () {
                if (Exit.isSuccess(exit) && usageCacheGeneration() === gen) {
                  cached = { generation: gen, at: now(), value: exit.value }
                }
                if (inFlight === flight) inFlight = undefined
                yield* Deferred.done(flight.deferred, exit)
              })),
            Effect.forkDetach,
          )
          return flight
        }),
      )
      return (yield* Deferred.await(current.deferred)) as never
    }),
  }
}

// Process-global L2 cache shared by every request (the DB is global, so one
// cached local computation serves all windows; generation keeps it fresh).
export const localUsageCache = createLocalUsageCache()

// Pure window math shared by the handler and the grouped-SQL equivalence tests --

export type ForkWindowLabel = "5h" | "week" | "month"

export interface LocalWindow {
  readonly label: ForkWindowLabel
  readonly spentUSD: number
  readonly limitUSD: number
  /**
   * The official provider's own used-percentage for this window, preserved
   * verbatim at merge time.
   *
   * `spentUSD / limitUSD` re-derives the same fraction through a local dollar
   * budget whose denominator is not model- and not window-specific. Consumers
   * that need the real window fraction must read this field; it is absent for
   * local-only windows, where there is no official percentage to report.
   */
  readonly estimatedPercent?: number
  readonly resetsAt: number
  readonly clearsAt: number
  readonly lastUsedAt?: number
  readonly callsInWindow: number
  readonly source: "api" | "local"
  readonly status?: string
  readonly officialPercent?: number
}

export interface WindowBounds {
  readonly label: ForkWindowLabel
  readonly startMs: number
  readonly endMs: number
  readonly limitUSD: number
  readonly resetsAt: number
}

export interface UsageBucket {
  readonly spentUSD: number
  readonly callsInWindow: number
  readonly minCreatedMs: number | null
  readonly maxCreatedMs: number | null
}

const EMPTY_BUCKETS: readonly UsageBucket[] = []

// One credential's local windows from its grouped-SQL buckets (aligned to
// bounds order). Mirrors the pre-optimization JS aggregation exactly.
export function buildLocalWindows(bounds: readonly WindowBounds[], buckets: readonly UsageBucket[]): LocalWindow[] {
  return bounds.map((bound, index) => {
    const bucket = buckets[index]
    if (!bucket) return emptyWindow(bound)
    const lastUsedAt = bucket.maxCreatedMs
    const resetAt =
      bound.label === "5h"
        ? (bucket.minCreatedMs ?? bound.endMs) + FIVE_HOURS_MS
        : bound.resetsAt
    return {
      label: bound.label,
      spentUSD: bucket.spentUSD,
      limitUSD: bound.limitUSD,
      resetsAt: resetAt,
      clearsAt: bound.label === "5h" && lastUsedAt !== null ? lastUsedAt + FIVE_HOURS_MS : resetAt,
      lastUsedAt: lastUsedAt !== null ? lastUsedAt : undefined,
      callsInWindow: bucket.callsInWindow,
      source: "local" as const,
    }
  })
}

// Aggregate local windows: sums every credential bucket plus unattributed rows
// (the NULL-bucket from the LEFT JOIN), matching the old sumFor(() => true).
export function buildAggregateWindows(
  bounds: readonly WindowBounds[],
  byCredential: ReadonlyMap<string, readonly UsageBucket[]>,
  unattributed: readonly UsageBucket[],
): LocalWindow[] {
  return bounds.map((bound, index) => {
    const buckets = [...byCredential.values(), unattributed]
      .map((list) => list[index])
      .filter((bucket): bucket is UsageBucket => !!bucket)
    const lastUsedAt = Math.max(...buckets.map((bucket) => bucket.maxCreatedMs ?? -Infinity))
    const resetAt =
      bound.label === "5h"
        ? Math.min(...buckets.map((bucket) => bucket.minCreatedMs ?? bound.endMs), bound.endMs) + FIVE_HOURS_MS
        : bound.resetsAt
    return {
      label: bound.label,
      spentUSD: buckets.reduce((total, bucket) => total + bucket.spentUSD, 0),
      limitUSD: bound.limitUSD,
      resetsAt: resetAt,
      clearsAt: bound.label === "5h" && Number.isFinite(lastUsedAt) ? lastUsedAt + FIVE_HOURS_MS : resetAt,
      lastUsedAt: Number.isFinite(lastUsedAt) ? lastUsedAt : undefined,
      callsInWindow: buckets.reduce((total, bucket) => total + bucket.callsInWindow, 0),
      source: "local" as const,
    }
  })
}

function emptyWindow(bound: WindowBounds): LocalWindow {
  return {
    label: bound.label,
    spentUSD: 0,
    limitUSD: bound.limitUSD,
    resetsAt: bound.resetsAt,
    clearsAt: bound.resetsAt,
    callsInWindow: 0,
    source: "local" as const,
  }
}

function decodeOfficialUsage(input: unknown): OfficialUsage | undefined {
  if (!isRecord(input) || !isRecord(input.usage)) return undefined
  const decoded: OfficialUsage = {
    "5h": decodeOfficialWindow(input.usage.rolling),
    week: decodeOfficialWindow(input.usage.weekly),
    month: decodeOfficialWindow(input.usage.monthly),
  }
  // HTTP 200 is not evidence of an authoritative quota snapshot. A successful
  // but empty/malformed body must leave the last good read intact (stale)
  // instead of replacing it with a truthy map containing no valid windows.
  if (!decoded["5h"] && !decoded.week && !decoded.month) return undefined
  return decoded
}

function decodeOfficialWindow(input: unknown): OfficialWindow | undefined {
  if (!isRecord(input)) return undefined
  if (typeof input.percent !== "number" || typeof input.resetsAt !== "string") return undefined
  if (!Number.isFinite(input.percent) || input.percent < 0 || input.percent > 100) return undefined
  // Older compatible responses omit status. An explicit unknown state is
  // not permission to treat the corresponding meter as healthy.
  if (input.status !== undefined && input.status !== "ok" && input.status !== "rate-limited") return undefined
  const resetsAt = Date.parse(input.resetsAt)
  if (!Number.isFinite(resetsAt) || resetsAt <= 0) return undefined
  return {
    // The documented upstream Go percentage is in [0, 100]. Reject
    // out-of-contract values above rather than pretending to have fresh data.
    percent: Math.max(0, Math.min(100, input.percent)),
    resetsAt,
    status: typeof input.status === "string" ? input.status : undefined,
  }
}

const CONSOLE_GO_PRODUCTS = new Set(["go", "go-plus", "go-teams"])

function microCents(input: unknown): bigint | undefined {
  // Monetary meters are *integer microcents*. Do not round unsafe JSON
  // numbers and then show a fabricated percentage; decimal strings can
  // preserve their full precision without floating-point conversion.
  if (typeof input === "number")
    return Number.isSafeInteger(input) && input >= 0 ? BigInt(input) : undefined
  if (typeof input === "string" && /^\d{1,32}$/.test(input)) return BigInt(input)
  return undefined
}

function decodeConsoleGoWindow(input: unknown): OfficialWindow | undefined {
  if (!isRecord(input) || typeof input.resetsAt !== "string") return undefined
  const limit = microCents(input.limitMicroCents)
  const used = microCents(input.usedMicroCents)
  if (limit === undefined || limit <= 0n || used === undefined) return undefined
  const resetsAt = Date.parse(input.resetsAt)
  if (!Number.isFinite(resetsAt)) return undefined
  // Integer arithmetic preserves exact microcents, even when Console sends
  // a quoted amount above Number.MAX_SAFE_INTEGER. Four decimal percentage
  // places are enough for UI use without exposing invalid floating values.
  const scaled = (used * 1_000_000n) / limit
  return {
    percent: Number(scaled > 1_000_000n ? 1_000_000n : scaled) / 10_000,
    resetsAt,
  }
}

function decodeConsoleGoUsage(input: unknown): OfficialUsage | undefined {
  if (!isRecord(input) || typeof input.product !== "string" || !CONSOLE_GO_PRODUCTS.has(input.product)) return undefined
  if (!isRecord(input.access) || !isRecord(input.access.meters)) return undefined
  const meters = input.access.meters
  const decoded: OfficialUsage = {
    "5h": decodeConsoleGoWindow(meters.fiveHour),
    week: decodeConsoleGoWindow(meters.week),
    month: decodeConsoleGoWindow(meters.month),
  }
  // An unrecognized product, missing entitlement, or an all-invalid meter
  // response must not overwrite the last valid selected-org allowance.
  if (!decoded["5h"] && !decoded.week && !decoded.month) return undefined
  return decoded
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null
}

export { GO_PROVIDER_ID }
